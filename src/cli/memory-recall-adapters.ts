import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

import { isOpenAIEnabled } from '../core/embeddings/embedding-config.js';
import { getEmbeddingSidecar } from '../core/embeddings/embedding-sidecar.js';
import { EmbeddingsService } from '../core/embeddings/embeddings.service.js';
import { ProjectService } from '../core/projects/index.js';
import { resolveMemoryScope, type MemoryScope, type MemoryScopeLookups } from '../core/projects/memory-scope.js';
import { PROCEDURE_CATEGORY } from '../core/session/note-vocabulary.js';
import { NoteRecallService } from '../mcp/handlers/note-recall.service.js';
import { Neo4jService } from '../storage/neo4j/neo4j.service.js';

import type { MemoryRecallDependencies, RecalledProjectNotes } from './memory-recall.js';
import type { MemoryUnusedDependencies } from './memory-unused.js';

const EMBEDDING_PROBE_TIMEOUT_MS = 1500;

const EMBEDDING_WAIT_POLL_MS = 500;

const scopeLookups = (neo4j: Neo4jService): MemoryScopeLookups => {
  const projects = new ProjectService(neo4j);
  return { findProject: (path) => projects.findProject(path), listProjects: () => projects.list() };
};

/** A label for the projects a recall covered: "agent-os, workflow" in a repo, "the projects under ~/develop" above them. */
const scopeLabel = (scope: MemoryScope, where: string): string =>
  scope.home ? scope.projects.map((project) => project.name).join(', ') : `the projects under ${where}`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts the local embedding server in a detached process and returns at once, so a hook never waits for the model
 * to load. A second start while one is loading finds the port taken and exits.
 */
export const startEmbeddingServerInBackground = (): void => {
  if (isOpenAIEnabled()) return;
  try {
    spawn(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)), 'embeddings', 'start'], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } catch {
    // Memory must never fail a session; the next recall reports the server as cold.
  }
};

/** True once the embedding server answers, starting it when it is down; false when it is not up by the deadline. */
const embeddingServerReady = async (waitMs: number): Promise<boolean> => {
  if (isOpenAIEnabled()) return true;
  const sidecar = getEmbeddingSidecar();
  if (await sidecar.checkHealth(EMBEDDING_PROBE_TIMEOUT_MS).catch(() => false)) return true;
  startEmbeddingServerInBackground();
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(EMBEDDING_WAIT_POLL_MS);
    if (await sidecar.checkHealth(EMBEDDING_PROBE_TIMEOUT_MS).catch(() => false)) return true;
  }
  return false;
};

/**
 * Recalls from the live graph across the session's memory scope. A stopped embedding server is started and waited
 * for up to waitForEmbeddingsMs; the caller's own timeout still bounds the whole recall.
 */
export const recallNotesFromGraph: MemoryRecallDependencies['recallNotes'] = async ({
  project,
  query,
  limit,
  skipProcedureNotesAtHome,
  waitForEmbeddingsMs,
}) => {
  if (!(await embeddingServerReady(waitForEmbeddingsMs ?? 0))) throw new Error('The embedding server is not running');
  const neo4j = new Neo4jService();
  try {
    const scope = await resolveMemoryScope(project, scopeLookups(neo4j));
    if (scope.projects.length === 0) return { project: { projectId: '', name: '' }, notes: [], projectNames: {} };
    const embedding = await new EmbeddingsService().embedText(query);
    const notes = await new NoteRecallService(neo4j).recallNotes({
      projects: scope.projects,
      limit,
      query: { text: query, embedding },
      ...(skipProcedureNotesAtHome && scope.home ? { excludeCategory: PROCEDURE_CATEGORY } : {}),
    });
    return {
      project: { projectId: scope.home?.projectId ?? '', name: scopeLabel(scope, project) },
      notes,
      projectNames: Object.fromEntries(scope.projects.map((p) => [p.projectId, p.name])),
    };
  } finally {
    await neo4j.close();
  }
};

/**
 * The procedure notes for the project a session runs in, and for the collections, newest first. Needs no
 * embeddings. None at a workspace root, where the task's repo is not known yet.
 */
export const procedureNotesFromGraph = async (where: string, limit: number): Promise<RecalledProjectNotes> => {
  const neo4j = new Neo4jService();
  try {
    const scope = await resolveMemoryScope(where, scopeLookups(neo4j));
    if (!scope.home) return { project: { projectId: '', name: '' }, notes: [], projectNames: {} };
    const notes = await new NoteRecallService(neo4j).recallProcedureNotes({ projects: scope.projects, limit });
    return {
      project: { projectId: scope.home.projectId, name: scope.home.name },
      notes,
      projectNames: Object.fromEntries(scope.projects.map((p) => [p.projectId, p.name])),
    };
  } finally {
    await neo4j.close();
  }
};

export const isEmbeddingServerWarm = async (): Promise<boolean | null> => {
  if (isOpenAIEnabled()) return null;
  try {
    return await getEmbeddingSidecar().checkHealth(EMBEDDING_PROBE_TIMEOUT_MS);
  } catch {
    return false;
  }
};

/** Stamps the injected notes as recalled. NoteRecallService.markRecalled never throws. */
export const markNotesRecalledInGraph: NonNullable<MemoryRecallDependencies['markRecalled']> = async (noteIds) => {
  const neo4j = new Neo4jService();
  try {
    await new NoteRecallService(neo4j).markRecalled(noteIds);
  } finally {
    await neo4j.close();
  }
};

const LIST_DURABLE_NOTES_QUERY = `
  MATCH (n:SessionNote)
  WHERE n.supersededBy IS NULL AND n.expiresAt IS NULL
    AND ($projectId IS NULL OR n.projectId = $projectId)
  OPTIONAL MATCH (p:Project {projectId: n.projectId})
  RETURN n.id AS id,
         coalesce(p.name, n.projectId) AS projectName,
         n.topic AS topic,
         n.lastRecalledAt AS lastRecalledAt,
         reduce(latest = 0, t IN [n.createdAt, n.lastValidated, n.lastRecalledAt] |
           CASE WHEN t IS NOT NULL AND t > latest THEN t ELSE latest END) AS lastUsedAt,
         n.embedding IS NOT NULL AS hasEmbedding
`;

/** Live durable notes from the graph, in one project when one is named. */
export const listDurableNotesFromGraph: MemoryUnusedDependencies['listDurableNotes'] = async (project) => {
  const neo4j = new Neo4jService();
  try {
    const projectId = project ? (await new ProjectService(neo4j).findProject(project)).projectId : null;
    const rows: any[] = await neo4j.run(LIST_DURABLE_NOTES_QUERY, { projectId });
    return rows.map((row) => ({
      id: row.id,
      projectName: row.projectName,
      topic: row.topic,
      lastRecalledAt: row.lastRecalledAt != null ? Number(row.lastRecalledAt) : null,
      lastUsedAt: Number(row.lastUsedAt),
      hasEmbedding: row.hasEmbedding === true,
    }));
  } finally {
    await neo4j.close();
  }
};

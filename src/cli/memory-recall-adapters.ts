import { isOpenAIEnabled } from '../core/embeddings/embedding-config.js';
import { getEmbeddingSidecar } from '../core/embeddings/embedding-sidecar.js';
import { EmbeddingsService } from '../core/embeddings/embeddings.service.js';
import { ProjectService } from '../core/projects/index.js';
import { NoteRecallService } from '../mcp/handlers/note-recall.service.js';
import { Neo4jService } from '../storage/neo4j/neo4j.service.js';

import type { MemoryRecallDependencies } from './memory-recall.js';
import type { MemoryUnusedDependencies } from './memory-unused.js';

const EMBEDDING_PROBE_TIMEOUT_MS = 1500;

/** Recalls from the live graph. A local embedding server that is not running is not started: a hook cannot wait for a model to load. */
export const recallNotesFromGraph: MemoryRecallDependencies['recallNotes'] = async ({ project, query, limit }) => {
  if (!isOpenAIEnabled() && !(await getEmbeddingSidecar().checkHealth(EMBEDDING_PROBE_TIMEOUT_MS))) {
    throw new Error('The embedding server is not running');
  }
  const neo4j = new Neo4jService();
  try {
    const resolved = await new ProjectService(neo4j).findProject(project);
    const embedding = await new EmbeddingsService().embedText(query);
    const notes = await new NoteRecallService(neo4j).recallNotes({
      projects: [resolved],
      limit,
      query: { text: query, embedding },
    });
    return { project: resolved, notes };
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

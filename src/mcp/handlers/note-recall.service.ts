/**
 * Note recall for a task or a query: the notes session_recall returns, with each note's anchors checked.
 * The session_recall tool and the `memory recall` command both call this, so they cannot drift apart.
 */

import { getNoteRecallFloor } from '../../core/embeddings/embedding-config.js';
import { Project } from '../../core/projects/index.js';
import { changedPathsOf, fingerprintAnchorPaths, missingPathsOf } from '../../core/session/anchor-paths.js';
import { PROCEDURE_CATEGORY } from '../../core/session/note-vocabulary.js';
import { debugLog } from '../../core/utils/file-utils.js';
import { toNumberOrNull } from '../../core/utils/shared-utils.js';
import { Neo4jService } from '../../storage/neo4j/neo4j.service.js';

import { ABOUT_NODES_COLUMN, NOTE_COLUMNS, NOTE_FILTERS, searchSessionNotes } from './note-search.js';
import { NOTE_ABOUT_NODES_CLAUSE } from './session-note-query-clauses.js';

/** Records that notes were shown to an agent. Only the recall paths write this; nothing reads it during recall. */
export const MARK_NOTES_RECALLED_QUERY = `
  UNWIND $noteIds AS noteId
  MATCH (n:SessionNote {id: noteId})
  SET n.lastRecalledAt = timestamp()
`;

/**
 * Filter-based (non-semantic) search for session notes.
 *
 * Used when no `query` is provided. Orders by lastValidated DESC then
 * createdAt DESC so freshly-revalidated old notes don't sink below
 * shallow new ones. Same supersededBy filter as the vector path.
 */
export const FILTER_SEARCH_NOTES_QUERY = `
  MATCH (n:SessionNote)
  WHERE n.projectId IN $projectIds
    AND ${NOTE_FILTERS}
  WITH n
  ORDER BY coalesce(n.lastValidated, n.createdAt) DESC,
           n.createdAt DESC
  LIMIT toInteger($limit)
  ${NOTE_ABOUT_NODES_CLAUSE}

  RETURN ${NOTE_COLUMNS},
    null AS relevance,
    ${ABOUT_NODES_COLUMN}
  ORDER BY coalesce(n.lastValidated, n.createdAt) DESC,
           n.createdAt DESC
`;

export interface NoteRecallRequest {
  projects: Project[];
  limit: number;
  /** With a query, notes are found by meaning and keyword; without one, the most recently validated come back. */
  query?: { text: string; embedding: number[] };
  /** Floor on the (1 + cosine) / 2 scale; the embedding model's calibrated floor when omitted. */
  minSimilarity?: number;
  category?: string;
  /** Leave out notes of this category. */
  excludeCategory?: string;
  severity?: string;
  sessionId?: string;
  agentId?: string;
  includeSuperseded?: boolean;
}

export interface AboutNode {
  id: string;
  name: string | null;
  filePath: string | null;
  projectId: string | null;
}

export interface RecalledNote {
  id: string;
  projectId: string;
  topic: string;
  content: string;
  category: string;
  severity: string | null;
  relevance: number | null;
  rerankScore: number | null;
  matchedBy: string[];
  agentId: string | null;
  sessionId: string | null;
  createdAt: number | null;
  expiresAt: number | null;
  lastValidated: number | null;
  supersededBy: string | null;
  aboutNodes: AboutNode[];
  staleAboutNodeIds: string[];
  aboutPaths: string[];
  missingAboutPaths: string[];
  changedAboutPaths: string[];
}

const roundScore = (score: unknown): number | null => (score != null ? Math.round(Number(score) * 1000) / 1000 : null);

export class NoteRecallService {
  constructor(private readonly neo4jService: Neo4jService) {}

  async recallNotes(request: NoteRecallRequest): Promise<RecalledNote[]> {
    const projectIds = request.projects.map((project) => project.projectId);
    const filters = {
      category: request.category ?? null,
      excludeCategory: request.excludeCategory ?? null,
      severity: request.severity ?? null,
      sessionId: request.sessionId ?? null,
      agentId: request.agentId ?? null,
      sinceMs: null,
      includeSuperseded: request.includeSuperseded ?? false,
    };
    const limit = Math.floor(request.limit);

    const rows: any[] = request.query
      ? await searchSessionNotes(this.neo4jService, {
          projectIds,
          codebaseProjectIds: request.projects
            .filter((project) => project.kind === 'codebase')
            .map((project) => project.projectId),
          query: request.query.text,
          queryEmbedding: request.query.embedding,
          limit,
          minSimilarity: request.minSimilarity ?? getNoteRecallFloor(),
          minSimilarityRequested: request.minSimilarity !== undefined,
          filters,
        })
      : await this.neo4jService.run(FILTER_SEARCH_NOTES_QUERY, { projectIds, limit, ...filters });

    return Promise.all(rows.map((row) => this.toRecalledNote(row)));
  }

  /**
   * A project's procedure notes, which every agent in it needs whatever the task: the closest to the query when one
   * is given, with no similarity floor so they always come back, otherwise the most recently validated.
   */
  async recallProcedureNotes(input: {
    projects: Project[];
    limit: number;
    query?: { text: string; embedding: number[] };
  }): Promise<RecalledNote[]> {
    return this.recallNotes({
      projects: input.projects,
      limit: input.limit,
      category: PROCEDURE_CATEGORY,
      ...(input.query ? { query: input.query, minSimilarity: 0 } : {}),
    });
  }

  /**
   * Stamps lastRecalledAt on notes a caller actually showed an agent, so notes nobody uses can be found and retired.
   * Never throws: recording use must not fail a recall.
   */
  async markRecalled(noteIds: readonly string[]): Promise<void> {
    if (noteIds.length === 0) return;
    try {
      await this.neo4jService.run(MARK_NOTES_RECALLED_QUERY, { noteIds: [...new Set(noteIds)] });
    } catch (error) {
      await debugLog('Recording note recall failed', { error: String(error) });
    }
  }

  private async toRecalledNote(row: any): Promise<RecalledNote> {
    const aboutNodes: AboutNode[] = (row.aboutNodes ?? []).filter((node: any) => node?.id != null);

    // IDs persisted on the note that no longer resolve to a current code node.
    const aboutNodeIds: string[] = Array.isArray(row.aboutNodeIds) ? row.aboutNodeIds : [];
    const foundIds = new Set<string>(aboutNodes.map((node) => node.id));

    // Only the notes being returned are read from disk.
    const aboutPaths: string[] = row.aboutPaths;
    const fingerprints = await fingerprintAnchorPaths(aboutPaths);

    return {
      id: row.id,
      projectId: row.projectId,
      topic: row.topic,
      content: row.content,
      category: row.category,
      severity: row.severity,
      relevance: roundScore(row.relevance),
      rerankScore: roundScore(row.rerankScore),
      matchedBy: row.matchedBy ?? [],
      agentId: row.agentId,
      sessionId: row.sessionId,
      createdAt: toNumberOrNull(row.createdAt),
      expiresAt: toNumberOrNull(row.expiresAt),
      lastValidated: toNumberOrNull(row.lastValidated),
      supersededBy: row.supersededBy ?? null,
      aboutNodes,
      staleAboutNodeIds: aboutNodeIds.filter((id) => !foundIds.has(id)),
      aboutPaths,
      missingAboutPaths: missingPathsOf(fingerprints),
      changedAboutPaths: changedPathsOf(fingerprints, row.aboutPathHashes),
    };
  }
}

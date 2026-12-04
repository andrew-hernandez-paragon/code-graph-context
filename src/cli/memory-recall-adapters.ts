import { isOpenAIEnabled } from '../core/embeddings/embedding-config.js';
import { getEmbeddingSidecar } from '../core/embeddings/embedding-sidecar.js';
import { EmbeddingsService } from '../core/embeddings/embeddings.service.js';
import { ProjectService } from '../core/projects/index.js';
import { NoteRecallService } from '../mcp/handlers/note-recall.service.js';
import { Neo4jService } from '../storage/neo4j/neo4j.service.js';

import type { MemoryRecallDependencies } from './memory-recall.js';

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

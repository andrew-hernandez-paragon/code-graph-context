/**
 * `code-graph-context memory recall`: print the notes that match a task, ready to inject into an agent's context.
 *
 * A hook calls this at the start of a task, so it never fails the caller: a missing project, a Neo4j or
 * embedding server that is down, and a timeout all print nothing (`{"notes":[]}` with --json) and exit 0.
 */

import type { Project } from '../core/projects/index.js';
import type { RecalledNote } from '../mcp/handlers/note-recall.service.js';

export const DEFAULT_RECALL_LIMIT = 5;
export const DEFAULT_RECALL_TIMEOUT_MS = 5000;

/**
 * The service returns the top notes by reranker score with no floor, so an unrelated task still gets notes.
 * Injected notes cost context on every task, so notes the reranker scores under this are dropped. Chosen by
 * eye from scores of about 0.1 to 0.4 for matching notes and 0 to 0.004 for unrelated ones; not benchmarked.
 */
export const DEFAULT_MIN_RERANK_SCORE = 0.01;

const FACT_MAX_CHARS = 320;

export interface MemoryRecallOptions {
  project: string;
  query: string;
  limit: number;
  json: boolean;
  timeoutMs: number;
  minRerankScore: number;
}

export interface RecalledProjectNotes {
  /** The session's project, or a label naming every project the recall covered. */
  project: Pick<Project, 'projectId' | 'name'>;
  notes: RecalledNote[];
  /** Project names by id, for every project the recall covered; each note is labelled when there are several. */
  projectNames?: Record<string, string>;
}

export interface RecallNotesInput {
  /** A folder, or a project id or name. */
  project: string;
  query: string;
  limit: number;
  /** Leave out procedure notes when the folder is a project, because the session-start hook injected them. */
  skipProcedureNotesAtHome?: boolean;
  /** How long to wait for a stopped embedding server to start; 0 gives up at once. */
  waitForEmbeddingsMs?: number;
}

export interface MemoryRecallDependencies {
  recallNotes: (input: RecallNotesInput) => Promise<RecalledProjectNotes>;
  /** Records which notes were injected, so unused notes can be found later. Optional: recall works without it. */
  markRecalled?: (noteIds: string[]) => Promise<void>;
  writeStdout: (text: string) => void;
}

const asFact = (content: string): string => {
  const text = content.replace(/\s+/g, ' ').trim();
  if (text.length <= FACT_MAX_CHARS) return text;
  const cut = text.slice(0, FACT_MAX_CHARS);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 1))}...`;
};

const anchorPathsOf = (note: RecalledNote): string[] => [
  ...new Set([...note.aboutPaths, ...note.aboutNodes.flatMap((node) => (node.filePath ? [node.filePath] : []))]),
];

const anchorsChanged = (note: RecalledNote): boolean =>
  note.staleAboutNodeIds.length > 0 || note.missingAboutPaths.length > 0 || note.changedAboutPaths.length > 0;

/** The project a note belongs to, shown when a recall covered several projects. */
const projectLineOf = (note: RecalledNote, projectNames: Record<string, string> | undefined): string[] =>
  projectNames && Object.keys(projectNames).length > 1
    ? [`  project: ${projectNames[note.projectId] ?? note.projectId}`]
    : [];

export const formatNoteLines = (notes: RecalledNote[], projectNames?: Record<string, string>): string[] =>
  notes.flatMap((note) => {
    const anchors = anchorPathsOf(note);
    return [
      '',
      `- ${note.topic}`,
      `  ${asFact(note.content)}`,
      ...projectLineOf(note, projectNames),
      ...(anchors.length > 0 ? [`  anchors: ${anchors.join(', ')}`] : []),
      ...(anchorsChanged(note)
        ? ['  anchors changed since the note was saved: check the code before relying on it']
        : []),
      `  id: ${note.id}`,
    ];
  });

export const formatRecalledNotes = ({ project, notes, projectNames }: RecalledProjectNotes): string => {
  if (notes.length === 0) return '';
  const lines = [
    `Prior notes for this task (${notes.length}, from memory in ${project.name}). Trust the code over a note that disagrees with it.`,
    ...formatNoteLines(notes, projectNames),
  ];
  return `${lines.join('\n')}\n`;
};

const formatRecalledNotesJson = ({ project, notes }: RecalledProjectNotes): string =>
  `${JSON.stringify({
    project: { projectId: project.projectId, name: project.name },
    notes: notes.map((note) => ({
      id: note.id,
      topic: note.topic,
      content: note.content,
      category: note.category,
      aboutPaths: anchorPathsOf(note),
      anchorsChanged: anchorsChanged(note),
      relevance: note.relevance,
      rerankScore: note.rerankScore,
    })),
  })}\n`;

const withTimeout = <T>(work: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`memory recall timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
};

const NO_NOTES: RecalledProjectNotes = { project: { projectId: '', name: '' }, notes: [] };

/** The notes for a query, or none when anything goes wrong or takes longer than timeoutMs. */
export const recallNotesOrNone = async (
  input: RecallNotesInput & { timeoutMs: number; minRerankScore: number },
  dependencies: Pick<MemoryRecallDependencies, 'recallNotes' | 'markRecalled'>,
): Promise<RecalledProjectNotes> => {
  if (input.query.trim().length === 0) return NO_NOTES;
  try {
    const recalled = await withTimeout(
      dependencies.recallNotes({
        project: input.project,
        query: input.query,
        limit: input.limit,
        skipProcedureNotesAtHome: input.skipProcedureNotesAtHome,
        waitForEmbeddingsMs: input.waitForEmbeddingsMs,
      }),
      input.timeoutMs,
    );
    const notes = recalled.notes.filter(
      (note) => note.rerankScore === null || note.rerankScore >= input.minRerankScore,
    );
    if (dependencies.markRecalled && notes.length > 0) {
      await withTimeout(dependencies.markRecalled(notes.map((note) => note.id)), input.timeoutMs).catch(
        () => undefined,
      );
    }
    return { ...recalled, notes };
  } catch {
    return NO_NOTES;
  }
};

/** Always resolves to 0: an agent session must never wait on, or fail because of, memory. */
export const runMemoryRecall = async (
  options: MemoryRecallOptions,
  dependencies: MemoryRecallDependencies,
): Promise<number> => {
  const recalled = await recallNotesOrNone({ ...options, waitForEmbeddingsMs: options.timeoutMs }, dependencies);
  const output = options.json ? formatRecalledNotesJson(recalled) : formatRecalledNotes(recalled);
  if (output) dependencies.writeStdout(output);
  return 0;
};

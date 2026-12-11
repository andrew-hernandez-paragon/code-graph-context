/**
 * `code-graph-context memory hook <event>`: the entry points agent harnesses call from their hook files.
 * Each reads the hook's JSON from stdin and returns the JSON that harness expects on stdout, or nothing.
 *
 *   claude-prompt-submit   Claude Code UserPromptSubmit: on the first prompt of a session, notes for the prompt
 *   claude-stop            Claude Code Stop: the end question, when the task did work and saved nothing
 *   cursor-session-start   Cursor sessionStart: a pointer to memory (Cursor gives no prompt text here)
 *   cursor-stop            Cursor stop: the end question, under the same rule
 *
 * Fails open: bad input, a missing transcript or any error returns '' and the harness carries on.
 */

import { MEMORY_END_QUESTION, MEMORY_START_POINTER } from '../mcp/constants.js';

import {
  DEFAULT_MIN_RERANK_SCORE,
  DEFAULT_RECALL_LIMIT,
  formatRecalledNotes,
  recallNotesOrNone,
  type MemoryRecallDependencies,
} from './memory-recall.js';
import {
  endQuestionSpacingFor,
  shouldAskEndQuestion,
  summarizeLastTask,
  type EndQuestionSpacing,
  type TranscriptFormat,
} from './task-transcript.js';

export const MEMORY_HOOK_EVENTS = [
  'claude-prompt-submit',
  'claude-stop',
  'cursor-session-start',
  'cursor-stop',
] as const;

export type MemoryHookEvent = (typeof MEMORY_HOOK_EVENTS)[number];

/** Long pasted prompts are cut: the opening of a task says what it is about. */
const PROMPT_QUERY_MAX_CHARS = 2000;

export interface MemoryHookDependencies extends Pick<MemoryRecallDependencies, 'recallNotes' | 'markRecalled'> {
  recallTimeoutMs: number;
  /** True for the first call with a session id, false for every later one. */
  claimFirstRecall: (sessionId: string) => Promise<boolean>;
  readTranscriptLinesNewestFirst: (transcriptPath: string) => AsyncIterable<string>;
  /** Whether the local embedding server answers; null when embeddings do not use one. */
  isEmbeddingServerWarm: () => Promise<boolean | null>;
  /** The program running this agent handles its memory and asked the hooks to stay quiet. */
  quiet: boolean;
  /** How often the end question may come back for a harness; defaults to the built-in spacing. */
  endQuestionSpacing?: (format: TranscriptFormat) => EndQuestionSpacing;
}

interface HookInput {
  session_id?: string;
  cwd?: string;
  prompt?: string;
  transcript_path?: string | null;
  stop_hook_active?: boolean;
  loop_count?: number;
  status?: string;
  /** Only Cursor sends it; Cursor also runs the hooks configured for Claude Code. */
  cursor_version?: string;
}

const EMBEDDING_SERVER_COLD =
  'Embedding server: cold, the first recall or search that needs embeddings can take about 120 s while it starts.';
const EMBEDDING_SERVER_WARM = 'Embedding server: warm.';

const asJsonLine = (value: unknown): string => `${JSON.stringify(value)}\n`;

const endQuestionAsked = async (
  format: TranscriptFormat,
  transcriptPath: string | null | undefined,
  dependencies: MemoryHookDependencies,
): Promise<boolean> =>
  typeof transcriptPath === 'string' &&
  shouldAskEndQuestion(
    await summarizeLastTask(format, dependencies.readTranscriptLinesNewestFirst(transcriptPath)),
    (dependencies.endQuestionSpacing ?? ((harness) => endQuestionSpacingFor(harness, {})))(format),
  );

const recallForPrompt = async (input: HookInput, dependencies: MemoryHookDependencies): Promise<string> => {
  if (!input.session_id || !input.cwd || !input.prompt?.trim()) return '';
  if (!(await dependencies.claimFirstRecall(input.session_id))) return '';
  const recalled = await recallNotesOrNone(
    {
      project: input.cwd,
      query: input.prompt.slice(0, PROMPT_QUERY_MAX_CHARS),
      limit: DEFAULT_RECALL_LIMIT,
      minRerankScore: DEFAULT_MIN_RERANK_SCORE,
      timeoutMs: dependencies.recallTimeoutMs,
    },
    dependencies,
  );
  const block = formatRecalledNotes(recalled);
  return block
    ? asJsonLine({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: block } })
    : '';
};

export const runMemoryHook = async (
  event: MemoryHookEvent,
  stdin: string,
  dependencies: MemoryHookDependencies,
): Promise<string> => {
  if (dependencies.quiet) return '';
  try {
    const input: HookInput = stdin.trim() ? JSON.parse(stdin) : {};
    if ((input.cursor_version !== undefined) !== event.startsWith('cursor-')) return '';
    switch (event) {
      case 'claude-prompt-submit':
        return await recallForPrompt(input, dependencies);
      case 'claude-stop':
        return !input.stop_hook_active && (await endQuestionAsked('claude', input.transcript_path, dependencies))
          ? asJsonLine({ decision: 'block', reason: MEMORY_END_QUESTION })
          : '';
      case 'cursor-session-start': {
        const warm = await dependencies.isEmbeddingServerWarm();
        const status = warm === null ? [] : [warm ? EMBEDDING_SERVER_WARM : EMBEDDING_SERVER_COLD];
        return asJsonLine({ additional_context: [MEMORY_START_POINTER, ...status].join('\n') });
      }
      case 'cursor-stop':
        return input.status === 'completed' &&
          !input.loop_count &&
          (await endQuestionAsked('cursor', input.transcript_path, dependencies))
          ? asJsonLine({ followup_message: MEMORY_END_QUESTION })
          : '';
    }
  } catch {
    return '';
  }
};

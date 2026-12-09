/**
 * Reads the end of an agent transcript to tell whether the task that just ended did enough work to be
 * worth the end-of-task question. A task is everything after the last human prompt.
 *
 * Claude Code transcripts (~/.claude/projects/<project>/<session>.jsonl) hold one JSON object per line:
 * `{"type":"user","message":{"role":"user","content":"<prompt>"}}` for a prompt, the same with a list of
 * `tool_result` blocks for a tool's answer, and `{"type":"assistant","message":{"content":[{"type":"tool_use",
 * "name":...,"input":...}]}}` for the agent. A blocked Stop hook is recorded as a user row that starts with
 * "Stop hook feedback:".
 *
 * Cursor transcripts (~/.cursor/projects/<project>/agent-transcripts/<id>/<id>.jsonl) hold
 * `{"role":"user"|"assistant","message":{"content":[{"type":"text"|"tool_use",...}]}}` with no tool results.
 */

import { MEMORY_END_QUESTION } from '../mcp/constants.js';

export type TranscriptFormat = 'claude' | 'cursor';

/** Work with this many tool calls since the last ask or save, or any file edit, is substantive. */
export const SUBSTANTIVE_TOOL_CALLS = 10;

/**
 * How often the question may come back. `time` spaces asks by a gap, for transcripts whose rows carry
 * timestamps; `turns` spaces them by user prompts, for transcripts that carry none.
 */
export type EndQuestionSpacing =
  | { readonly kind: 'time'; readonly ms: number }
  | { readonly kind: 'turns'; readonly count: number };

/**
 * The spacing each harness gets when nothing overrides it. Claude Code rows carry timestamps, so an hour
 * is measured. Cursor rows carry none, so every 15 user prompts is counted instead.
 */
const DEFAULT_SPACING: Record<TranscriptFormat, EndQuestionSpacing> = {
  claude: { kind: 'time', ms: 60 * 60 * 1000 },
  cursor: { kind: 'turns', count: 15 },
};

export const END_QUESTION_TURNS_ENV = 'CODE_GRAPH_CONTEXT_END_QUESTION_TURNS';
export const END_QUESTION_COOLDOWN_MINUTES_ENV = 'CODE_GRAPH_CONTEXT_END_QUESTION_COOLDOWN_MINUTES';

const positiveNumber = (value: string | undefined): number | null => {
  const parsed = value === undefined || value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

/**
 * The spacing for one harness. Setting `CODE_GRAPH_CONTEXT_END_QUESTION_TURNS` puts every harness on user
 * prompts; setting `CODE_GRAPH_CONTEXT_END_QUESTION_COOLDOWN_MINUTES` puts every harness on a time gap.
 * A value that is not a positive number is ignored.
 */
export const endQuestionSpacingFor = (
  format: TranscriptFormat,
  env: Readonly<Record<string, string | undefined>>,
): EndQuestionSpacing => {
  const turns = positiveNumber(env[END_QUESTION_TURNS_ENV]);
  if (turns !== null) return { kind: 'turns', count: Math.ceil(turns) };
  const minutes = positiveNumber(env[END_QUESTION_COOLDOWN_MINUTES_ENV]);
  if (minutes !== null) return { kind: 'time', ms: minutes * 60 * 1000 };
  return DEFAULT_SPACING[format];
};

const FILE_EDIT_TOOLS: Record<TranscriptFormat, ReadonlySet<string>> = {
  claude: new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']),
  cursor: new Set(['Write', 'StrReplace', 'ApplyPatch', 'Delete', 'EditNotebook']),
};

const SESSION_SAVE_TOOL = 'session_save';
/** Correcting a note also deals with memory, so it counts like a save. */
const SESSION_UPDATE_TOOL = 'session_update';
const MEMORY_TOOLS: ReadonlySet<string> = new Set([SESSION_SAVE_TOOL, SESSION_UPDATE_TOOL]);

export interface TaskActivity {
  toolCalls: number;
  fileEdits: number;
  /** The scan stopped at a note save or update: the counts are the work after it. */
  savedMemory: boolean;
  /** The question was asked and nothing was done since. */
  askedEndQuestion: boolean;
  /** When memory was last dealt with (the question asked or a note saved), if the transcript records it. */
  lastAskedAt: number | null;
  /** User prompts since memory was last dealt with, counting the newest one. */
  promptsSinceLastAsk: number;
  /** The scan stopped at an earlier ask, so this chat has been asked before. */
  askedBefore: boolean;
}

interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}

type TranscriptRow =
  | { kind: 'prompt' }
  | { kind: 'hookFeedback'; text: string; at: number | null }
  | { kind: 'toolUses'; toolUses: ToolUse[]; at: number | null }
  | { kind: 'other' };

const OTHER: TranscriptRow = { kind: 'other' };

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null;

const contentOf = (row: JsonRecord): unknown => (isRecord(row.message) ? row.message.content : undefined);

const toolUsesOf = (content: unknown): ToolUse[] =>
  Array.isArray(content)
    ? content.flatMap((block) =>
        isRecord(block) && block.type === 'tool_use' && typeof block.name === 'string'
          ? [{ name: block.name, input: isRecord(block.input) ? block.input : {} }]
          : [],
      )
    : [];

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (isRecord(block) && typeof block.text === 'string' ? block.text : '')).join('\n')
      : '';

const NOT_A_PROMPT_PREFIXES = ['<command-', '<local-command', '[Request interrupted'];
const HOOK_FEEDBACK_PREFIX = 'Stop hook feedback:';

const timeOf = (row: JsonRecord): number | null => {
  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
  return Number.isNaN(at) ? null : at;
};

const classifyClaudeRow = (row: JsonRecord): TranscriptRow => {
  if (row.isSidechain === true) return OTHER;
  const content = contentOf(row);
  if (row.type === 'assistant') return { kind: 'toolUses', toolUses: toolUsesOf(content), at: timeOf(row) };
  if (row.type !== 'user' || row.isMeta === true) return OTHER;
  if (Array.isArray(content) && content.some((block) => isRecord(block) && block.type === 'tool_result')) return OTHER;
  const text = textOf(content);
  if (text.startsWith(HOOK_FEEDBACK_PREFIX)) return { kind: 'hookFeedback', text, at: timeOf(row) };
  return NOT_A_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix)) ? OTHER : { kind: 'prompt' };
};

const classifyCursorRow = (row: JsonRecord): TranscriptRow => {
  const content = contentOf(row);
  if (row.role === 'assistant') return { kind: 'toolUses', toolUses: toolUsesOf(content), at: null };
  if (row.role !== 'user') return OTHER;
  const text = textOf(content);
  return text.includes(MEMORY_END_QUESTION) ? { kind: 'hookFeedback', text, at: timeOf(row) } : { kind: 'prompt' };
};

const classifyRow = (format: TranscriptFormat, line: string): TranscriptRow => {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return OTHER;
  }
  if (!isRecord(row)) return OTHER;
  return format === 'claude' ? classifyClaudeRow(row) : classifyCursorRow(row);
};

const savesMemory = (toolUse: ToolUse): boolean =>
  [...MEMORY_TOOLS].some((tool) => toolUse.name.endsWith(tool) || toolUse.input.toolName === tool);

/**
 * Counts the work since the agent last dealt with memory: since the end
 * question was last asked or a note was saved, across however many prompts
 * that spans, so a chatty session is asked once per stretch of work and not
 * after every turn. `linesNewestFirst` yields the transcript's lines from the end.
 */
export const summarizeLastTask = async (
  format: TranscriptFormat,
  linesNewestFirst: AsyncIterable<string>,
): Promise<TaskActivity> => {
  const activity: TaskActivity = {
    toolCalls: 0,
    fileEdits: 0,
    savedMemory: false,
    askedEndQuestion: false,
    lastAskedAt: null,
    promptsSinceLastAsk: 0,
    askedBefore: false,
  };
  for await (const line of linesNewestFirst) {
    const row = classifyRow(format, line);
    if (row.kind === 'hookFeedback' && row.text.includes(MEMORY_END_QUESTION)) {
      activity.askedEndQuestion = activity.toolCalls === 0;
      activity.askedBefore = true;
      activity.lastAskedAt = row.at;
      break;
    }
    if (row.kind === 'prompt') {
      activity.promptsSinceLastAsk += 1;
      continue;
    }
    if (row.kind !== 'toolUses') continue;
    if (row.toolUses.some(savesMemory)) {
      activity.savedMemory = true;
      activity.lastAskedAt = row.at;
      break;
    }
    for (const toolUse of row.toolUses) {
      activity.toolCalls += 1;
      if (FILE_EDIT_TOOLS[format].has(toolUse.name)) activity.fileEdits += 1;
    }
  }
  return activity;
};

/**
 * Ask when the work since memory was last dealt with (the last ask or save)
 * changed a file or used several tools, reading and investigating counting as
 * much as editing, and the spacing since the last ask allows it. A chat that
 * never dealt with memory is asked at its first substantive stop, as with time.
 */
export const shouldAskEndQuestion = (
  activity: TaskActivity,
  spacing: EndQuestionSpacing,
  now: number = Date.now(),
): boolean => {
  const dealtWithBefore = activity.askedBefore || activity.savedMemory;
  const spaced =
    spacing.kind === 'turns'
      ? !dealtWithBefore || activity.promptsSinceLastAsk >= spacing.count
      : activity.lastAskedAt === null || now - activity.lastAskedAt >= spacing.ms;
  return (
    (activity.fileEdits > 0 || activity.toolCalls >= SUBSTANTIVE_TOOL_CALLS) && !activity.askedEndQuestion && spaced
  );
};

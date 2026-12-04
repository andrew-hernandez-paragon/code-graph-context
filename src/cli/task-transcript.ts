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

/** A task with this many tool calls, or any file edit, is substantive. */
export const SUBSTANTIVE_TOOL_CALLS = 5;

const FILE_EDIT_TOOLS: Record<TranscriptFormat, ReadonlySet<string>> = {
  claude: new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']),
  cursor: new Set(['Write', 'StrReplace', 'ApplyPatch', 'Delete', 'EditNotebook']),
};

const SESSION_SAVE_TOOL = 'session_save';

export interface TaskActivity {
  toolCalls: number;
  fileEdits: number;
  savedMemory: boolean;
  askedEndQuestion: boolean;
}

interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}

type TranscriptRow =
  | { kind: 'prompt' }
  | { kind: 'hookFeedback'; text: string }
  | { kind: 'toolUses'; toolUses: ToolUse[] }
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

const classifyClaudeRow = (row: JsonRecord): TranscriptRow => {
  if (row.isSidechain === true) return OTHER;
  const content = contentOf(row);
  if (row.type === 'assistant') return { kind: 'toolUses', toolUses: toolUsesOf(content) };
  if (row.type !== 'user' || row.isMeta === true) return OTHER;
  if (Array.isArray(content) && content.some((block) => isRecord(block) && block.type === 'tool_result')) return OTHER;
  const text = textOf(content);
  if (text.startsWith(HOOK_FEEDBACK_PREFIX)) return { kind: 'hookFeedback', text };
  return NOT_A_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix)) ? OTHER : { kind: 'prompt' };
};

const classifyCursorRow = (row: JsonRecord): TranscriptRow => {
  const content = contentOf(row);
  if (row.role === 'assistant') return { kind: 'toolUses', toolUses: toolUsesOf(content) };
  if (row.role !== 'user') return OTHER;
  const text = textOf(content);
  return text.includes(MEMORY_END_QUESTION) ? { kind: 'hookFeedback', text } : { kind: 'prompt' };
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
  toolUse.name.endsWith(SESSION_SAVE_TOOL) || toolUse.input.toolName === SESSION_SAVE_TOOL;

/** Counts the last task's work. `linesNewestFirst` yields the transcript's lines from the end. */
export const summarizeLastTask = async (
  format: TranscriptFormat,
  linesNewestFirst: AsyncIterable<string>,
): Promise<TaskActivity> => {
  const activity: TaskActivity = { toolCalls: 0, fileEdits: 0, savedMemory: false, askedEndQuestion: false };
  for await (const line of linesNewestFirst) {
    const row = classifyRow(format, line);
    if (row.kind === 'prompt') break;
    if (row.kind === 'hookFeedback') {
      activity.askedEndQuestion ||= row.text.includes(MEMORY_END_QUESTION);
    } else if (row.kind === 'toolUses') {
      for (const toolUse of row.toolUses) {
        activity.toolCalls += 1;
        if (FILE_EDIT_TOOLS[format].has(toolUse.name)) activity.fileEdits += 1;
        if (savesMemory(toolUse)) activity.savedMemory = true;
      }
    }
  }
  return activity;
};

/** Ask when the task changed a file or used several tools, saved nothing, and has not been asked already. */
export const shouldAskEndQuestion = (activity: TaskActivity): boolean =>
  (activity.fileEdits > 0 || activity.toolCalls >= SUBSTANTIVE_TOOL_CALLS) &&
  !activity.savedMemory &&
  !activity.askedEndQuestion;

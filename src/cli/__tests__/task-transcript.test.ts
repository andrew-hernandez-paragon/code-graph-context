import { describe, expect, it } from 'vitest';

import { MEMORY_END_QUESTION } from '../../mcp/constants.js';
import { shouldAskEndQuestion, summarizeLastTask, type TranscriptFormat } from '../task-transcript.js';

async function* newestFirst(rows: unknown[]): AsyncGenerator<string> {
  for (const row of [...rows].reverse()) yield typeof row === 'string' ? row : JSON.stringify(row);
}

const summarize = (format: TranscriptFormat, rows: unknown[]) => summarizeLastTask(format, newestFirst(rows));

// Row shapes below are copied from Claude Code and Cursor transcripts written on 2026-12-04.
const claudePrompt = (text: string) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: text } });
const claudeToolUse = (name: string, input: Record<string, unknown> = {}) => ({
  type: 'assistant',
  isSidechain: false,
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input }] },
});
const claudeToolResult = {
  type: 'user',
  isSidechain: false,
  message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'ok' }] },
};
const claudeAnswer = {
  type: 'assistant',
  isSidechain: false,
  message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
};
const claudeAttachment = { type: 'attachment', attachment: { type: 'hook_success', hookName: 'PostToolUse:Write' } };

const cursorPrompt = (text: string) => ({
  role: 'user',
  message: {
    content: [
      {
        type: 'text',
        text: `<timestamp>Friday, Dec 4, 2026, 11:48 AM (UTC-8)</timestamp>\n<user_query>\n${text}\n</user_query>`,
      },
    ],
  },
});
const cursorToolUse = (name: string, input: Record<string, unknown> = {}) => ({
  role: 'assistant',
  message: { content: [{ type: 'tool_use', name, input }] },
});
const cursorAnswer = { role: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };

describe('summarizing the last Claude Code task', () => {
  it('counts the tool calls and file edits after the last prompt only', async () => {
    const activity = await summarize('claude', [
      claudePrompt('earlier task'),
      claudeToolUse('Write'),
      claudeToolUse('Edit'),
      claudePrompt('create a.txt with hi'),
      claudeToolUse('Read'),
      claudeToolResult,
      claudeToolUse('Write', { file_path: '/repo/a.txt', content: 'hi' }),
      claudeToolResult,
      claudeAttachment,
      claudeAnswer,
    ]);

    expect(activity).toEqual({ toolCalls: 2, fileEdits: 1, savedMemory: false, askedEndQuestion: false });
  });

  it('sees a session_save call through the MCP tool name', async () => {
    const activity = await summarize('claude', [
      claudePrompt('trace the retry path'),
      claudeToolUse('mcp__code-graph-context__session_save', { topic: 'x' }),
    ]);

    expect(activity.savedMemory).toBe(true);
  });

  it('does not take a tool result, a command, an interruption or a hook feedback row for a prompt', async () => {
    const activity = await summarize('claude', [
      claudePrompt('refactor the watcher'),
      claudeToolUse('Read'),
      claudeToolResult,
      claudePrompt('<command-name>/model</command-name>'),
      claudePrompt('[Request interrupted by user]'),
      claudeToolUse('Edit'),
      claudePrompt(`Stop hook feedback:\n${MEMORY_END_QUESTION}`),
      claudeToolUse('Read'),
    ]);

    expect(activity).toEqual({ toolCalls: 3, fileEdits: 1, savedMemory: false, askedEndQuestion: true });
  });

  it('skips subagent rows and meta rows', async () => {
    const activity = await summarize('claude', [
      claudePrompt('review the change'),
      { ...claudeToolUse('Edit'), isSidechain: true },
      {
        type: 'user',
        isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>x</local-command-caveat>' },
      },
      claudeToolUse('Read'),
    ]);

    expect(activity).toEqual({ toolCalls: 1, fileEdits: 0, savedMemory: false, askedEndQuestion: false });
  });

  it('ignores a line that is not JSON', async () => {
    const activity = await summarize('claude', [
      claudePrompt('go'),
      claudeToolUse('Edit'),
      '{"type":"assistant","mess',
    ]);

    expect(activity.fileEdits).toBe(1);
  });
});

describe('summarizing the last Cursor task', () => {
  it('counts the tool calls and file edits after the last user query', async () => {
    const activity = await summarize('cursor', [
      cursorPrompt('earlier'),
      cursorToolUse('Shell'),
      cursorPrompt('Create a file a.txt containing hi'),
      cursorToolUse('Write', { path: '/ws/a.txt', contents: 'hi' }),
      cursorAnswer,
    ]);

    expect(activity).toEqual({ toolCalls: 1, fileEdits: 1, savedMemory: false, askedEndQuestion: false });
  });

  it('sees a session_save call through CallMcpTool and through a prefixed tool name', async () => {
    const viaServer = await summarize('cursor', [
      cursorPrompt('x'),
      cursorToolUse('CallMcpTool', { server: 'code-graph-context', toolName: 'session_save', arguments: {} }),
    ]);
    const viaName = await summarize('cursor', [cursorPrompt('x'), cursorToolUse('code-graph-context-session_save')]);

    expect([viaServer.savedMemory, viaName.savedMemory]).toEqual([true, true]);
  });

  it('knows the end question was already sent', async () => {
    const activity = await summarize('cursor', [
      cursorPrompt('fix it'),
      cursorToolUse('StrReplace'),
      cursorAnswer,
      { role: 'user', message: { content: [{ type: 'text', text: MEMORY_END_QUESTION }] } },
    ]);

    expect(activity.askedEndQuestion).toBe(true);
  });
});

describe('deciding whether to ask the end question', () => {
  const base = { toolCalls: 0, fileEdits: 0, savedMemory: false, askedEndQuestion: false };

  it.each([
    ['a chat with no tool calls', base, false],
    ['four reads', { ...base, toolCalls: 4 }, false],
    ['five tool calls', { ...base, toolCalls: 5 }, true],
    ['one file edit', { ...base, toolCalls: 1, fileEdits: 1 }, true],
    ['an edit that already saved a note', { ...base, toolCalls: 6, fileEdits: 2, savedMemory: true }, false],
    ['a task that was already asked', { ...base, toolCalls: 6, fileEdits: 2, askedEndQuestion: true }, false],
  ])('%s', (_name, activity, expected) => {
    expect(shouldAskEndQuestion(activity)).toBe(expected);
  });
});

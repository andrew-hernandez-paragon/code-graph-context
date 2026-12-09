import { describe, expect, it } from 'vitest';

import { MEMORY_END_QUESTION } from '../../mcp/constants.js';
import {
  endQuestionSpacingFor,
  shouldAskEndQuestion,
  summarizeLastTask,
  type EndQuestionSpacing,
  type TranscriptFormat,
} from '../task-transcript.js';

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
const cursorEndQuestion = { role: 'user', message: { content: [{ type: 'text', text: MEMORY_END_QUESTION }] } };

const claudeAsk = (timestamp?: string) => ({
  ...claudePrompt(`Stop hook feedback:\n${MEMORY_END_QUESTION}`),
  ...(timestamp ? { timestamp } : {}),
});

describe('summarizing the work since memory was last dealt with (Claude Code)', () => {
  it('counts every turn since the session began when the question was never asked', async () => {
    const activity = await summarize('claude', [
      claudePrompt('trace the retry path'),
      claudeToolUse('Read'),
      claudeToolResult,
      claudePrompt('and the timeout'),
      claudeToolUse('Grep'),
      claudeToolUse('Write', { file_path: '/repo/a.txt', content: 'hi' }),
      claudeToolResult,
      claudeAttachment,
      claudeAnswer,
    ]);

    expect(activity).toEqual({
      toolCalls: 3,
      fileEdits: 1,
      savedMemory: false,
      askedEndQuestion: false,
      lastAskedAt: null,
      promptsSinceLastAsk: 2,
      askedBefore: false,
    });
  });

  it('counts across prompts only back to the last time the question was asked', async () => {
    const activity = await summarize('claude', [
      claudePrompt('earlier work'),
      claudeToolUse('Edit'),
      claudeAsk('2026-12-05T10:00:00.000Z'),
      claudePrompt('profile the reader'),
      claudeToolUse('Bash'),
      claudePrompt('why is p99 high'),
      claudeToolUse('Read'),
    ]);

    expect(activity).toEqual({
      toolCalls: 2,
      fileEdits: 0,
      savedMemory: false,
      askedEndQuestion: false,
      lastAskedAt: Date.parse('2026-12-05T10:00:00.000Z'),
      promptsSinceLastAsk: 2,
      askedBefore: true,
    });
  });

  it('knows the question was just asked when nothing was done since', async () => {
    const activity = await summarize('claude', [claudePrompt('x'), claudeToolUse('Edit'), claudeAsk(), claudeAnswer]);

    expect(activity.askedEndQuestion).toBe(true);
  });

  it('counts only the work after the last note save, seen through the MCP tool name', async () => {
    const activity = await summarize('claude', [
      claudePrompt('trace the retry path'),
      claudeToolUse('Edit'),
      {
        ...claudeToolUse('mcp__code-graph-context__session_save', { topic: 'x' }),
        timestamp: '2026-12-05T11:00:00.000Z',
      },
      claudeToolUse('Read'),
    ]);

    expect(activity).toEqual({
      toolCalls: 1,
      fileEdits: 0,
      savedMemory: true,
      askedEndQuestion: false,
      lastAskedAt: Date.parse('2026-12-05T11:00:00.000Z'),
      promptsSinceLastAsk: 0,
      askedBefore: false,
    });
  });

  it('skips subagent rows, meta rows, tool results, commands and other prompts', async () => {
    const activity = await summarize('claude', [
      claudePrompt('review the change'),
      { ...claudeToolUse('Edit'), isSidechain: true },
      {
        type: 'user',
        isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>x</local-command-caveat>' },
      },
      claudePrompt('<command-name>/model</command-name>'),
      claudeToolUse('Read'),
      claudeToolResult,
    ]);

    expect(activity).toEqual({
      toolCalls: 1,
      fileEdits: 0,
      savedMemory: false,
      askedEndQuestion: false,
      lastAskedAt: null,
      promptsSinceLastAsk: 1,
      askedBefore: false,
    });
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

describe('summarizing the work since memory was last dealt with (Cursor)', () => {
  it('counts across user queries back to the last end question', async () => {
    const activity = await summarize('cursor', [
      cursorPrompt('earlier'),
      cursorToolUse('Write'),
      cursorEndQuestion,
      cursorPrompt('Create a file a.txt containing hi'),
      cursorToolUse('Shell'),
      cursorPrompt('now b.txt'),
      cursorToolUse('Write', { path: '/ws/a.txt', contents: 'hi' }),
      cursorAnswer,
    ]);

    expect(activity).toEqual({
      toolCalls: 2,
      fileEdits: 1,
      savedMemory: false,
      askedEndQuestion: false,
      lastAskedAt: null,
      promptsSinceLastAsk: 2,
      askedBefore: true,
    });
  });

  it('stops at a session_save call through CallMcpTool and through a prefixed tool name', async () => {
    const viaServer = await summarize('cursor', [
      cursorPrompt('x'),
      cursorToolUse('CallMcpTool', { server: 'code-graph-context', toolName: 'session_save', arguments: {} }),
    ]);
    const viaName = await summarize('cursor', [cursorPrompt('x'), cursorToolUse('code-graph-context-session_save')]);

    expect([viaServer.savedMemory, viaName.savedMemory]).toEqual([true, true]);
  });

  it('stops at a session_update call, which also deals with memory', async () => {
    const activity = await summarize('cursor', [
      cursorPrompt('earlier'),
      cursorToolUse('StrReplace'),
      cursorToolUse('CallDynamicTool', { namespace: 'code-graph-context', toolName: 'session_update', arguments: {} }),
      cursorPrompt('next'),
      cursorToolUse('Read'),
    ]);

    expect(activity.savedMemory).toBe(true);
    expect(activity.fileEdits).toBe(0);
    expect(activity.promptsSinceLastAsk).toBe(1);
  });

  it('knows the end question was just sent', async () => {
    const activity = await summarize('cursor', [
      cursorPrompt('fix it'),
      cursorToolUse('StrReplace'),
      cursorAnswer,
      cursorEndQuestion,
    ]);

    expect(activity.askedEndQuestion).toBe(true);
  });
});

describe('deciding whether to ask the end question', () => {
  const base = {
    toolCalls: 0,
    fileEdits: 0,
    savedMemory: false,
    askedEndQuestion: false,
    lastAskedAt: null,
    promptsSinceLastAsk: 0,
    askedBefore: false,
  };
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  const minutesAgo = (m: number) => now - m * 60 * 1000;
  const hour: EndQuestionSpacing = { kind: 'time', ms: 60 * 60 * 1000 };
  const fifteenTurns: EndQuestionSpacing = { kind: 'turns', count: 15 };

  it.each([
    ['a chat with no tool calls', base, hour, false],
    ['nine reads', { ...base, toolCalls: 9 }, hour, false],
    ['ten reads with no edit, an investigation', { ...base, toolCalls: 10 }, hour, true],
    ['one file edit', { ...base, toolCalls: 1, fileEdits: 1 }, hour, true],
    ['work after an earlier save', { ...base, toolCalls: 12, savedMemory: true }, hour, true],
    ['nothing done since the question', { ...base, askedEndQuestion: true }, hour, false],
    ['asked 40 minutes ago', { ...base, toolCalls: 30, fileEdits: 3, lastAskedAt: minutesAgo(40) }, hour, false],
    ['asked 70 minutes ago', { ...base, toolCalls: 30, fileEdits: 3, lastAskedAt: minutesAgo(70) }, hour, true],
    [
      'an edit in a chat never asked, at its first stop (turns)',
      { ...base, fileEdits: 1, toolCalls: 1, promptsSinceLastAsk: 1 },
      fifteenTurns,
      true,
    ],
    [
      'an edit, three prompts since the last ask (turns)',
      { ...base, fileEdits: 1, toolCalls: 1, promptsSinceLastAsk: 3, askedBefore: true },
      fifteenTurns,
      false,
    ],
    [
      'an edit, fifteen prompts since the last ask (turns)',
      { ...base, fileEdits: 1, toolCalls: 1, promptsSinceLastAsk: 15, askedBefore: true },
      fifteenTurns,
      true,
    ],
    [
      'an edit, three prompts since the last save (turns)',
      { ...base, fileEdits: 1, toolCalls: 1, promptsSinceLastAsk: 3, savedMemory: true },
      fifteenTurns,
      false,
    ],
    ['fifteen prompts but no work (turns)', { ...base, toolCalls: 2, promptsSinceLastAsk: 15 }, fifteenTurns, false],
    [
      'ten reads and fifteen prompts, asked just now, not timed (turns)',
      { ...base, toolCalls: 10, lastAskedAt: now, promptsSinceLastAsk: 15, askedBefore: true },
      fifteenTurns,
      true,
    ],
  ])('%s', (_name, activity, spacing, expected) => {
    expect(shouldAskEndQuestion(activity, spacing, now)).toBe(expected);
  });
});

describe('choosing the spacing of the end question', () => {
  it('spaces Claude Code asks by an hour and Cursor asks by fifteen prompts when nothing is set', () => {
    expect(endQuestionSpacingFor('claude', {})).toEqual({ kind: 'time', ms: 60 * 60 * 1000 });
    expect(endQuestionSpacingFor('cursor', {})).toEqual({ kind: 'turns', count: 15 });
  });

  it('puts every harness on prompts when the turns variable is set', () => {
    const env = { CODE_GRAPH_CONTEXT_END_QUESTION_TURNS: '5' };
    expect(endQuestionSpacingFor('claude', { CODE_GRAPH_CONTEXT_END_QUESTION_TURNS: '0.5' })).toEqual({
      kind: 'turns',
      count: 1,
    });
    expect(endQuestionSpacingFor('claude', env)).toEqual({ kind: 'turns', count: 5 });
    expect(endQuestionSpacingFor('cursor', env)).toEqual({ kind: 'turns', count: 5 });
  });

  it('puts every harness on a gap when the cooldown variable is set', () => {
    const env = { CODE_GRAPH_CONTEXT_END_QUESTION_COOLDOWN_MINUTES: '20' };
    expect(endQuestionSpacingFor('claude', env)).toEqual({ kind: 'time', ms: 20 * 60 * 1000 });
    expect(endQuestionSpacingFor('cursor', env)).toEqual({ kind: 'time', ms: 20 * 60 * 1000 });
  });

  it('ignores values that are not positive numbers and keeps the default', () => {
    const env = {
      CODE_GRAPH_CONTEXT_END_QUESTION_TURNS: 'many',
      CODE_GRAPH_CONTEXT_END_QUESTION_COOLDOWN_MINUTES: '-3',
    };
    expect(endQuestionSpacingFor('cursor', env)).toEqual({ kind: 'turns', count: 15 });
    expect(endQuestionSpacingFor('claude', env)).toEqual({ kind: 'time', ms: 60 * 60 * 1000 });
  });
});

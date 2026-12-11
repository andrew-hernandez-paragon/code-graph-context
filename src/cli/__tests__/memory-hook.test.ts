import { describe, expect, it, vi } from 'vitest';

import { MEMORY_END_QUESTION, MEMORY_START_POINTER } from '../../mcp/constants.js';
import type { RecalledNote } from '../../mcp/handlers/note-recall.service.js';
import { runMemoryHook, type MemoryHookDependencies } from '../memory-hook.js';

// The four inputs are the stdin Claude Code and Cursor sent to hooks on 2026-12-04 (paths shortened).
const CLAUDE_PROMPT_SUBMIT = JSON.stringify({
  session_id: '5a5f38fb-c975-4b44-b2aa-be00646b01e9',
  transcript_path: '/home/dev/.claude/projects/-work-repo/5a5f38fb-c975-4b44-b2aa-be00646b01e9.jsonl',
  cwd: '/work/repo',
  prompt_id: 'ca9ed179-77aa-4d3a-8717-711548d31003',
  permission_mode: 'default',
  hook_event_name: 'UserPromptSubmit',
  prompt: 'slow query on a project-partitioned table',
});

const CLAUDE_STOP = JSON.stringify({
  session_id: 'f88505d3-8ab0-47cc-9946-d364d85813f9',
  transcript_path: '/home/dev/.claude/projects/-work-repo/f88505d3.jsonl',
  cwd: '/work/repo',
  prompt_id: '7c612e73-9517-471c-8a8a-c441ca82b31e',
  permission_mode: 'acceptEdits',
  effort: { level: 'medium' },
  hook_event_name: 'Stop',
  stop_hook_active: false,
  last_assistant_message: 'Done.',
  background_tasks: [],
  session_crons: [],
});

const CURSOR_SESSION_START = JSON.stringify({
  conversation_id: 'agent-575eb825-5245-44e6-baf0-de9a0b58b90d',
  generation_id: 'agent-575eb825-5245-44e6-baf0-de9a0b58b90d',
  model: 'claude-haiku-5-5',
  model_id: 'claude-haiku-5-5',
  model_params: [{ id: 'thinking', value: 'false' }],
  is_background_agent: false,
  session_id: 'agent-575eb825-5245-44e6-baf0-de9a0b58b90d',
  hook_event_name: 'sessionStart',
  cursor_version: '1.0.0',
  workspace_roots: ['/work/repo'],
  user_email: null,
  transcript_path: null,
});

const CURSOR_STOP = JSON.stringify({
  conversation_id: 'agent-575eb825-5245-44e6-baf0-de9a0b58b90d',
  generation_id: 'agent-575eb825-5245-44e6-baf0-de9a0b58b90d',
  model: 'claude-haiku-5-5',
  model_id: 'claude-haiku-5-5',
  model_params: [{ id: 'thinking', value: 'false' }],
  status: 'completed',
  loop_count: 0,
  session_id: 'agent-575eb825-5245-44e6-baf0-de9a0b58b90d',
  hook_event_name: 'stop',
  cursor_version: '1.0.0',
  workspace_roots: ['/work/repo'],
  user_email: null,
  transcript_path: '/home/dev/.cursor/projects/work-repo/agent-transcripts/agent-575eb825/agent-575eb825.jsonl',
});

const withInput = (input: string, changes: Record<string, unknown>): string =>
  JSON.stringify({ ...JSON.parse(input), ...changes });

const note: RecalledNote = {
  id: 'note_1',
  projectId: 'proj_a',
  topic: 'chunks must never get a DEFAULT partition',
  content: 'Once a row lands in the DEFAULT partition, ATTACH PARTITION fails forever.',
  category: 'insight',
  severity: null,
  relevance: 0.86,
  rerankScore: 0.14,
  matchedBy: ['vector'],
  agentId: null,
  sessionId: null,
  createdAt: 1,
  expiresAt: null,
  lastValidated: 1,
  supersededBy: null,
  aboutNodes: [],
  staleAboutNodeIds: [],
  aboutPaths: ['/work/repo/ensure-project-partition.ts'],
  missingAboutPaths: [],
  changedAboutPaths: [],
};

const claudeWorkTranscript = [
  { type: 'user', message: { role: 'user', content: 'create a.txt' } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Write', input: {} }] } },
].map((row) => JSON.stringify(row));

const cursorWorkTranscript = [
  { role: 'user', message: { content: [{ type: 'text', text: '<user_query>\ncreate a.txt\n</user_query>' }] } },
  { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: {} }] } },
].map((row) => JSON.stringify(row));

const harness = (overrides: Partial<MemoryHookDependencies> & { transcript?: string[] } = {}) => {
  const claimed = new Set<string>();
  const recallNotes = vi.fn(async () => ({ project: { projectId: 'proj_a', name: 'agent-os' }, notes: [note] }));
  const readTranscriptLinesNewestFirst = vi.fn(async function* () {
    for (const line of [...(overrides.transcript ?? [])].reverse()) yield line;
  });
  const dependencies: MemoryHookDependencies = {
    recallNotes,
    recallTimeoutMs: 200,
    claimFirstRecall: async (sessionId) => !claimed.has(sessionId) && !!claimed.add(sessionId),
    readTranscriptLinesNewestFirst,
    isEmbeddingServerWarm: async () => true,
    startEmbeddingServer: vi.fn(),
    procedureNotes: async () => ({ project: { projectId: 'proj_a', name: 'agent-os' }, notes: [] }),
    quiet: false,
    ...overrides,
  };
  return { dependencies, recallNotes, readTranscriptLinesNewestFirst };
};

describe('memory hook claude-prompt-submit', () => {
  it('answers the first prompt of a session with the recalled notes as additional context', async () => {
    const { dependencies, recallNotes } = harness();

    const output = await runMemoryHook('claude-prompt-submit', CLAUDE_PROMPT_SUBMIT, dependencies);

    expect(recallNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        project: '/work/repo',
        query: 'slow query on a project-partitioned table',
        limit: 5,
      }),
    );
    expect(JSON.parse(output)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: [
          'Prior notes for this task (1, from memory in agent-os). Trust the code over a note that disagrees with it.',
          '',
          '- chunks must never get a DEFAULT partition',
          '  Once a row lands in the DEFAULT partition, ATTACH PARTITION fails forever.',
          '  anchors: /work/repo/ensure-project-partition.ts',
          '  id: note_1',
          '',
        ].join('\n'),
      },
    });
  });

  it('prints nothing for a later prompt in the same session', async () => {
    const { dependencies, recallNotes } = harness();

    await runMemoryHook('claude-prompt-submit', CLAUDE_PROMPT_SUBMIT, dependencies);
    const second = await runMemoryHook('claude-prompt-submit', CLAUDE_PROMPT_SUBMIT, dependencies);

    expect(second).toBe('');
    expect(recallNotes).toHaveBeenCalledTimes(1);
  });

  it('prints nothing when no note matches, and when the recall fails', async () => {
    const none = harness({ recallNotes: async () => ({ project: { projectId: 'p', name: 'n' }, notes: [] }) });
    const down = harness({
      recallNotes: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:7687');
      },
    });

    expect(await runMemoryHook('claude-prompt-submit', CLAUDE_PROMPT_SUBMIT, none.dependencies)).toBe('');
    expect(await runMemoryHook('claude-prompt-submit', CLAUDE_PROMPT_SUBMIT, down.dependencies)).toBe('');
  });

  it('prints nothing for an input from Cursor', async () => {
    const { dependencies, recallNotes } = harness();

    const output = await runMemoryHook(
      'claude-prompt-submit',
      withInput(CLAUDE_PROMPT_SUBMIT, { cursor_version: '1.0.0' }),
      dependencies,
    );

    expect(output).toBe('');
    expect(recallNotes).not.toHaveBeenCalled();
  });
});

describe('memory hook claude-stop', () => {
  it('blocks the stop with the end question when the task edited a file and saved nothing', async () => {
    const { dependencies } = harness({ transcript: claudeWorkTranscript });

    const output = await runMemoryHook('claude-stop', CLAUDE_STOP, dependencies);

    expect(JSON.parse(output)).toEqual({ decision: 'block', reason: MEMORY_END_QUESTION });
  });

  it('prints nothing when the stop hook is already active', async () => {
    const { dependencies, readTranscriptLinesNewestFirst } = harness({ transcript: claudeWorkTranscript });

    const output = await runMemoryHook('claude-stop', withInput(CLAUDE_STOP, { stop_hook_active: true }), dependencies);

    expect(output).toBe('');
    expect(readTranscriptLinesNewestFirst).not.toHaveBeenCalled();
  });

  it('prints nothing when the task did no work', async () => {
    const { dependencies } = harness({ transcript: [claudeWorkTranscript[0]] });

    expect(await runMemoryHook('claude-stop', CLAUDE_STOP, dependencies)).toBe('');
  });

  it('prints nothing when the task saved a note', async () => {
    const saved = JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'mcp__code-graph-context__session_save', input: {} }],
      },
    });
    const { dependencies } = harness({ transcript: [...claudeWorkTranscript, saved] });

    expect(await runMemoryHook('claude-stop', CLAUDE_STOP, dependencies)).toBe('');
  });

  it('prints nothing when the transcript cannot be read', async () => {
    const { dependencies } = harness({
      readTranscriptLinesNewestFirst: () => {
        throw new Error(
          "ENOENT: no such file or directory, open '/home/dev/.claude/projects/-work-repo/f88505d3.jsonl'",
        );
      },
    });

    expect(await runMemoryHook('claude-stop', CLAUDE_STOP, dependencies)).toBe('');
  });

  it('prints nothing for an input from Cursor', async () => {
    const { dependencies } = harness({ transcript: claudeWorkTranscript });

    expect(await runMemoryHook('claude-stop', withInput(CLAUDE_STOP, { cursor_version: '1.0.0' }), dependencies)).toBe(
      '',
    );
  });
});

describe('memory hook cursor-session-start', () => {
  it('injects the memory pointer and the embedding server state', async () => {
    const warm = harness();
    const cold = harness({ isEmbeddingServerWarm: async () => false });
    const none = harness({ isEmbeddingServerWarm: async () => null });

    expect(JSON.parse(await runMemoryHook('cursor-session-start', CURSOR_SESSION_START, warm.dependencies))).toEqual({
      additional_context: `${MEMORY_START_POINTER}\nEmbedding server: warm.`,
    });
    expect(JSON.parse(await runMemoryHook('cursor-session-start', CURSOR_SESSION_START, cold.dependencies))).toEqual({
      additional_context: `${MEMORY_START_POINTER}\nEmbedding server: starting in the background; recalls work again in about 10 s.`,
    });
    expect(cold.dependencies.startEmbeddingServer).toHaveBeenCalledTimes(1);
    expect(warm.dependencies.startEmbeddingServer).not.toHaveBeenCalled();
    expect(JSON.parse(await runMemoryHook('cursor-session-start', CURSOR_SESSION_START, none.dependencies))).toEqual({
      additional_context: MEMORY_START_POINTER,
    });
  });

  it('prints nothing for an input from Claude Code', async () => {
    const { dependencies } = harness();
    const claudeInput = JSON.stringify({
      session_id: 's',
      cwd: '/work/repo',
      hook_event_name: 'SessionStart',
      source: 'startup',
    });

    expect(await runMemoryHook('cursor-session-start', claudeInput, dependencies)).toBe('');
  });
});

describe('memory hook session start procedure notes', () => {
  const procedure: RecalledNote = { ...note, id: 'note_proc', category: 'procedure', topic: 'CI compiles with build' };
  const CLAUDE_SESSION_START = JSON.stringify({
    session_id: 's1',
    cwd: '/work/repo',
    hook_event_name: 'SessionStart',
    source: 'startup',
  });

  it('gives Claude Code the procedure notes, records them as recalled and starts a cold server', async () => {
    const markRecalled = vi.fn(async () => undefined);
    const { dependencies } = harness({
      isEmbeddingServerWarm: async () => false,
      markRecalled,
      procedureNotes: async (where) => ({
        project: { projectId: 'proj_a', name: where === '/work/repo' ? 'agent-os' : 'other' },
        notes: [procedure],
      }),
    });

    const answer = JSON.parse(await runMemoryHook('claude-session-start', CLAUDE_SESSION_START, dependencies));

    expect(answer.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(answer.hookSpecificOutput.additionalContext).toContain('How to build, check and run work in agent-os');
    expect(answer.hookSpecificOutput.additionalContext).toContain('id: note_proc');
    expect(markRecalled).toHaveBeenCalledWith(['note_proc']);
    expect(dependencies.startEmbeddingServer).toHaveBeenCalledTimes(1);
  });

  it('prints nothing at Claude session start when the project has no procedure notes', async () => {
    const { dependencies } = harness();

    expect(await runMemoryHook('claude-session-start', CLAUDE_SESSION_START, dependencies)).toBe('');
  });

  it('adds the procedure notes of the first Cursor workspace root after the pointer', async () => {
    const seen: string[] = [];
    const { dependencies } = harness({
      procedureNotes: async (where) => {
        seen.push(where);
        return { project: { projectId: 'proj_a', name: 'agent-os' }, notes: [procedure] };
      },
    });
    const input = withInput(CURSOR_SESSION_START, { workspace_roots: ['/work/repo'] });

    const answer = JSON.parse(await runMemoryHook('cursor-session-start', input, dependencies));

    expect(seen).toEqual(['/work/repo']);
    expect(answer.additional_context.startsWith(MEMORY_START_POINTER)).toBe(true);
    expect(answer.additional_context).toContain('id: note_proc');
  });

  it('asks the prompt recall to leave out procedure notes and to wait for a starting server', async () => {
    const { dependencies, recallNotes } = harness({ recallTimeoutMs: 8000 });

    await runMemoryHook('claude-prompt-submit', CLAUDE_PROMPT_SUBMIT, dependencies);

    expect(recallNotes).toHaveBeenCalledWith(
      expect.objectContaining({ skipProcedureNotesAtHome: true, waitForEmbeddingsMs: 6500 }),
    );
  });
});

describe('memory hook cursor-stop', () => {
  it('sends the end question as a follow-up when the task edited a file and saved nothing', async () => {
    const { dependencies } = harness({
      transcript: cursorWorkTranscript,
      endQuestionSpacing: () => ({ kind: 'turns', count: 1 }),
    });

    const output = await runMemoryHook('cursor-stop', CURSOR_STOP, dependencies);

    expect(JSON.parse(output)).toEqual({ followup_message: MEMORY_END_QUESTION });
  });

  it('asks at the first edited turn of a chat that was never asked, with the default spacing', async () => {
    const { dependencies } = harness({ transcript: cursorWorkTranscript });

    expect(JSON.parse(await runMemoryHook('cursor-stop', CURSOR_STOP, dependencies))).toEqual({
      followup_message: MEMORY_END_QUESTION,
    });
  });

  it('waits for fifteen user prompts after an ask by default, so the next edited turn sends nothing', async () => {
    const asked = JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: MEMORY_END_QUESTION }] } });
    const { dependencies } = harness({ transcript: [asked, ...cursorWorkTranscript] });

    expect(await runMemoryHook('cursor-stop', CURSOR_STOP, dependencies)).toBe('');
  });

  it('asks once the default fifteen prompts have passed since the last ask', async () => {
    const prompt = (n: number) =>
      JSON.stringify({
        role: 'user',
        message: { content: [{ type: 'text', text: `<user_query>\nprompt ${n}\n</user_query>` }] },
      });
    const asked = JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: MEMORY_END_QUESTION }] } });
    const transcript = [asked, ...Array.from({ length: 14 }, (_, index) => prompt(index)), ...cursorWorkTranscript];
    const { dependencies } = harness({ transcript });

    expect(JSON.parse(await runMemoryHook('cursor-stop', CURSOR_STOP, dependencies))).toEqual({
      followup_message: MEMORY_END_QUESTION,
    });
  });

  it('prints nothing on a follow-up loop, an aborted run, or a task without work', async () => {
    const { dependencies } = harness({ transcript: cursorWorkTranscript });
    const idle = harness({ transcript: [cursorWorkTranscript[0]] });

    expect(await runMemoryHook('cursor-stop', withInput(CURSOR_STOP, { loop_count: 1 }), dependencies)).toBe('');
    expect(await runMemoryHook('cursor-stop', withInput(CURSOR_STOP, { status: 'aborted' }), dependencies)).toBe('');
    expect(await runMemoryHook('cursor-stop', CURSOR_STOP, idle.dependencies)).toBe('');
  });

  it('prints nothing when there is no transcript path', async () => {
    const { dependencies } = harness({ transcript: cursorWorkTranscript });

    expect(await runMemoryHook('cursor-stop', withInput(CURSOR_STOP, { transcript_path: null }), dependencies)).toBe(
      '',
    );
  });

  it('prints nothing for an input from Claude Code', async () => {
    const { dependencies } = harness({ transcript: cursorWorkTranscript });

    expect(await runMemoryHook('cursor-stop', CLAUDE_STOP, dependencies)).toBe('');
  });
});

describe('memory hook input handling', () => {
  it('prints nothing for any event when the program running the agent handles its memory', async () => {
    const claude = harness({ quiet: true, transcript: claudeWorkTranscript });
    const cursor = harness({ quiet: true, transcript: cursorWorkTranscript });

    const outputs = [
      await runMemoryHook('claude-prompt-submit', CLAUDE_PROMPT_SUBMIT, claude.dependencies),
      await runMemoryHook('claude-stop', CLAUDE_STOP, claude.dependencies),
      await runMemoryHook('cursor-session-start', CURSOR_SESSION_START, cursor.dependencies),
      await runMemoryHook('cursor-stop', CURSOR_STOP, cursor.dependencies),
    ];

    expect(outputs).toEqual(['', '', '', '']);
    expect(claude.recallNotes).not.toHaveBeenCalled();
  });

  it.each(['', 'not json', '[]'])('prints nothing for the stdin %j', async (stdin) => {
    const { dependencies } = harness();

    for (const event of ['claude-prompt-submit', 'claude-stop', 'cursor-stop'] as const) {
      expect(await runMemoryHook(event, stdin, dependencies)).toBe('');
    }
  });
});

import { describe, expect, it, vi } from 'vitest';

import type { RecalledNote } from '../../mcp/handlers/note-recall.service.js';
import { runMemoryRecall, type MemoryRecallOptions, type RecalledProjectNotes } from '../memory-recall.js';

const note = (overrides: Partial<RecalledNote>): RecalledNote => ({
  id: 'note_1',
  projectId: 'proj_a',
  topic: 'chunks must never get a DEFAULT partition',
  content: 'Once a row lands in the DEFAULT partition, ATTACH PARTITION fails forever.',
  category: 'insight',
  severity: null,
  relevance: 0.86,
  rerankScore: 0.14,
  matchedBy: ['vector', 'keyword'],
  agentId: null,
  sessionId: null,
  createdAt: 1,
  expiresAt: null,
  lastValidated: 1,
  supersededBy: null,
  aboutNodes: [],
  staleAboutNodeIds: [],
  aboutPaths: ['/repo/ensure-project-partition.ts'],
  missingAboutPaths: [],
  changedAboutPaths: [],
  ...overrides,
});

const project = { projectId: 'proj_a', name: 'agent-os' };

const options: MemoryRecallOptions = {
  project: '/repo',
  query: 'slow query on a partitioned table',
  limit: 5,
  json: false,
  timeoutMs: 200,
  minRerankScore: 0.01,
};

const run = async (
  overrides: Partial<MemoryRecallOptions>,
  recallNotes: () => Promise<RecalledProjectNotes>,
): Promise<{ code: number; stdout: string }> => {
  let stdout = '';
  const code = await runMemoryRecall(
    { ...options, ...overrides },
    { recallNotes, writeStdout: (text) => (stdout += text) },
  );
  return { code, stdout };
};

describe('memory recall', () => {
  it('prints a heading, then each note with its fact, anchors and id', async () => {
    const { code, stdout } = await run({}, async () => ({
      project,
      notes: [
        note({}),
        note({
          id: 'note_2',
          topic: 'Index reader search rate flattens',
          content: 'A warm reader serves about 7 searches per second.\n\nMore in flight only adds waiting.',
          aboutPaths: ['/repo/docs/reader.md'],
          aboutNodes: [
            { id: 'n1', name: 'Controller', filePath: '/repo/chunk-retrieval.controller.ts', projectId: 'proj_a' },
          ],
          changedAboutPaths: ['/repo/docs/reader.md'],
        }),
      ],
    }));

    expect(code).toBe(0);
    expect(stdout).toBe(
      [
        'Prior notes for this task (2, from memory in agent-os). Trust the code over a note that disagrees with it.',
        '',
        '- chunks must never get a DEFAULT partition',
        '  Once a row lands in the DEFAULT partition, ATTACH PARTITION fails forever.',
        '  anchors: /repo/ensure-project-partition.ts',
        '  id: note_1',
        '',
        '- Index reader search rate flattens',
        '  A warm reader serves about 7 searches per second. More in flight only adds waiting.',
        '  anchors: /repo/docs/reader.md, /repo/chunk-retrieval.controller.ts',
        '  anchors changed since the note was saved: check the code before relying on it',
        '  id: note_2',
        '',
      ].join('\n'),
    );
  });

  it('cuts a long fact at a word and ends it with three dots', async () => {
    const { stdout } = await run({}, async () => ({ project, notes: [note({ content: 'word '.repeat(200) })] }));

    const fact = stdout.split('\n')[3].trim();
    expect(fact).toBe(`${'word '.repeat(63)}word...`);
  });

  it('prints nothing when no note matches', async () => {
    const { code, stdout } = await run({}, async () => ({ project, notes: [] }));

    expect({ code, stdout }).toEqual({ code: 0, stdout: '' });
  });

  it('drops notes the reranker scored below the floor and keeps unscored ones', async () => {
    const { stdout } = await run({}, async () => ({
      project,
      notes: [
        note({ id: 'note_low', rerankScore: 0.004 }),
        note({ id: 'note_high', rerankScore: 0.413 }),
        note({ id: 'note_unscored', rerankScore: null }),
      ],
    }));

    expect(stdout).toContain('id: note_high');
    expect(stdout).toContain('id: note_unscored');
    expect(stdout).not.toContain('id: note_low');
  });

  it('records as recalled only the notes it printed', async () => {
    const markRecalled = vi.fn(async () => undefined);
    await runMemoryRecall(options, {
      recallNotes: async () => ({
        project,
        notes: [note({ id: 'note_low', rerankScore: 0.004 }), note({ id: 'note_high', rerankScore: 0.413 })],
      }),
      markRecalled,
      writeStdout: () => undefined,
    });

    expect(markRecalled).toHaveBeenCalledWith(['note_high']);
  });

  it('still prints the notes when recording the recall fails', async () => {
    let stdout = '';
    await runMemoryRecall(options, {
      recallNotes: async () => ({ project, notes: [note({ id: 'note_high' })] }),
      markRecalled: async () => {
        throw new Error('Neo4j is down');
      },
      writeStdout: (text) => (stdout += text),
    });

    expect(stdout).toContain('id: note_high');
  });

  it('prints JSON with the anchors and scores, and an empty list when nothing matches', async () => {
    const found = await run({ json: true }, async () => ({ project, notes: [note({})] }));
    const none = await run({ json: true }, async () => ({ project, notes: [] }));

    expect(JSON.parse(found.stdout)).toEqual({
      project: { projectId: 'proj_a', name: 'agent-os' },
      notes: [
        {
          id: 'note_1',
          topic: 'chunks must never get a DEFAULT partition',
          content: 'Once a row lands in the DEFAULT partition, ATTACH PARTITION fails forever.',
          category: 'insight',
          aboutPaths: ['/repo/ensure-project-partition.ts'],
          anchorsChanged: false,
          relevance: 0.86,
          rerankScore: 0.14,
        },
      ],
    });
    expect(JSON.parse(none.stdout).notes).toEqual([]);
  });

  it('passes the project, query and limit to the recall', async () => {
    const recallNotes = vi.fn(async () => ({ project, notes: [] }));

    await run({ project: '/work/agent-os', query: 'partition planning', limit: 3 }, recallNotes);

    expect(recallNotes).toHaveBeenCalledWith(
      expect.objectContaining({ project: '/work/agent-os', query: 'partition planning', limit: 3 }),
    );
  });

  it('exits 0 and prints nothing when Neo4j or the embedding server is down', async () => {
    const { code, stdout } = await run({}, async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:7687');
    });

    expect({ code, stdout }).toEqual({ code: 0, stdout: '' });
  });

  it('exits 0 with an empty JSON list when the recall fails', async () => {
    const { code, stdout } = await run({ json: true }, async () => {
      throw new Error('The embedding server is not running');
    });

    expect(code).toBe(0);
    expect(JSON.parse(stdout).notes).toEqual([]);
  });

  it('gives up after the timeout', async () => {
    const { code, stdout } = await run({ timeoutMs: 20 }, () => new Promise(() => undefined));

    expect({ code, stdout }).toEqual({ code: 0, stdout: '' });
  });

  it('does not look anything up for a blank query', async () => {
    const recallNotes = vi.fn(async () => ({ project, notes: [note({})] }));

    const { stdout } = await run({ query: '   ' }, recallNotes);

    expect(stdout).toBe('');
    expect(recallNotes).not.toHaveBeenCalled();
  });
});

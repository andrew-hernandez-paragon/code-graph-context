import { describe, expect, it } from 'vitest';

import { formatUnusedNotes, selectUnusedNotes, type UnusedNote } from '../memory-unused.js';

const DAY = 24 * 3600 * 1000;
const NOW = 100 * DAY;

const note = (overrides: Partial<UnusedNote>): UnusedNote => ({
  id: 'note_1',
  projectName: 'agent-os',
  topic: 'chunks must never get a DEFAULT partition',
  lastUsedAt: NOW,
  lastRecalledAt: null,
  hasEmbedding: true,
  ...overrides,
});

describe('memory unused', () => {
  it('lists notes unused for the window and notes with no embedding, oldest first per project', () => {
    const picked = selectUnusedNotes(
      [
        note({ id: 'fresh', lastUsedAt: NOW - 3 * DAY }),
        note({ id: 'old', lastUsedAt: NOW - 40 * DAY }),
        note({ id: 'older', lastUsedAt: NOW - 60 * DAY }),
        note({ id: 'unembedded', lastUsedAt: NOW, hasEmbedding: false }),
      ],
      28,
      NOW,
    );

    expect(picked.map((n) => n.id)).toEqual(['older', 'old', 'unembedded']);
  });

  it('says so when nothing qualifies', () => {
    expect(formatUnusedNotes([], 28)).toContain('No durable note');
  });

  it('marks never-recalled notes and missing embeddings in the listing', () => {
    const text = formatUnusedNotes([note({ id: 'note_x', hasEmbedding: false })], 28);

    expect(text).toContain('recalled never [no embedding]');
    expect(text).toContain('note_x');
  });
});

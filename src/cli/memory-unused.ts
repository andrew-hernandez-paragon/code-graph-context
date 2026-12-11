/**
 * `code-graph-context memory unused`: the durable notes no recall has shown and nobody has revalidated for a while,
 * plus notes saved without an embedding, which search by meaning can never return. It lists grooming candidates
 * and changes nothing: retiring a note stays a person's or an agent's decision (session_update with supersededBy).
 */

export const DEFAULT_UNUSED_DAYS = 28;

const DAY_MS = 24 * 3600 * 1000;

export interface UnusedNote {
  id: string;
  projectName: string;
  topic: string;
  /** The latest of recall, revalidation and creation, in epoch ms. */
  lastUsedAt: number;
  lastRecalledAt: number | null;
  hasEmbedding: boolean;
}

export interface MemoryUnusedDependencies {
  /** Live durable notes (no expiry, not superseded), optionally in one project. */
  listDurableNotes: (project: string | null) => Promise<UnusedNote[]>;
  now: () => number;
  writeStdout: (text: string) => void;
}

export interface MemoryUnusedOptions {
  project: string | null;
  days: number;
  json: boolean;
}

export const selectUnusedNotes = (notes: UnusedNote[], days: number, now: number): UnusedNote[] =>
  notes
    .filter((note) => !note.hasEmbedding || note.lastUsedAt < now - days * DAY_MS)
    .sort((a, b) => a.projectName.localeCompare(b.projectName) || a.lastUsedAt - b.lastUsedAt);

const isoDay = (epochMs: number): string => new Date(epochMs).toISOString().slice(0, 10);

export const formatUnusedNotes = (notes: UnusedNote[], days: number): string => {
  if (notes.length === 0) return `No durable note has gone unused for ${days} days, and every note has an embedding.\n`;
  const lines = [
    `${notes.length} notes unused for ${days} days or missing an embedding. Recall tracking started in 5.11.0 (2026-12-10); "never" means no recall since then.`,
  ];
  let project = '';
  for (const note of notes) {
    if (note.projectName !== project) {
      project = note.projectName;
      lines.push('', project);
    }
    const recalled = note.lastRecalledAt != null ? isoDay(note.lastRecalledAt) : 'never';
    const flag = note.hasEmbedding ? '' : ' [no embedding]';
    lines.push(`  ${note.id}  last used ${isoDay(note.lastUsedAt)}, recalled ${recalled}${flag}  ${note.topic}`);
  }
  return `${lines.join('\n')}\n`;
};

export const runMemoryUnused = async (
  options: MemoryUnusedOptions,
  dependencies: MemoryUnusedDependencies,
): Promise<number> => {
  const notes = selectUnusedNotes(
    await dependencies.listDurableNotes(options.project),
    options.days,
    dependencies.now(),
  );
  dependencies.writeStdout(
    options.json ? `${JSON.stringify({ days: options.days, notes })}\n` : formatUnusedNotes(notes, options.days),
  );
  return 0;
};

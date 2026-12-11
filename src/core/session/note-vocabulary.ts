export const NOTE_CATEGORIES = ['architectural', 'bug', 'insight', 'decision', 'risk', 'todo', 'procedure'] as const;

/**
 * How to build, check, link, test or run a project: every agent working in it needs these whatever the task, so
 * harnesses inject them without a query instead of waiting for a recall to match them by meaning.
 */
export const PROCEDURE_CATEGORY = 'procedure' satisfies (typeof NOTE_CATEGORIES)[number];
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

export const NOTE_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type NoteSeverity = (typeof NOTE_SEVERITIES)[number];

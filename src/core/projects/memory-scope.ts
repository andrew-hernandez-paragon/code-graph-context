/**
 * Which projects a session's memory covers, decided from the folder the session runs in. Every hook event and the
 * memory commands use this one rule, so Claude Code, Cursor and the CLI recall from the same places.
 *
 *   Inside a registered project: that project, plus every collection (process and ownership facts span repos).
 *   A folder that holds registered projects (a workspace root such as ~/develop): the projects under it that have
 *     notes, plus every collection, so a session started above the repos still gets their notes.
 *   Anywhere else: nothing.
 */

import { isAbsolute, relative, resolve } from 'path';

import type { Project, ProjectSummary } from './project-types.js';

/** session_recall searches at most this many projects at once. */
export const MAX_SCOPE_PROJECTS = 10;

export interface MemoryScope {
  /** The project the session runs in; null at a workspace root or outside every project. */
  home: Project | null;
  /** Every project to recall from, home first, then the workspace's projects, then collections. */
  projects: Project[];
}

export const EMPTY_MEMORY_SCOPE: MemoryScope = { home: null, projects: [] };

export interface MemoryScopeLookups {
  /** The registered project enclosing the path, or a rejection when there is none. */
  findProject: (path: string) => Promise<Project>;
  listProjects: () => Promise<ProjectSummary[]>;
}

const isInside = (child: string, parent: string): boolean => {
  const path = relative(parent, child);
  return path !== '' && !path.startsWith('..') && !isAbsolute(path);
};

const withoutMemory = ({ memory: _memory, ...project }: ProjectSummary): Project => project;

/** `where` is a folder, or a project id or name, as the memory commands accept. */
export const resolveMemoryScope = async (where: string, lookups: MemoryScopeLookups): Promise<MemoryScope> => {
  const home = await lookups.findProject(where).catch(() => null);
  const folder = resolve(where);
  const all = await lookups.listProjects();
  const collections = all.filter((project) => project.kind === 'collection' && project.memory.liveNotes > 0);

  if (home) {
    const others = collections.filter((project) => project.projectId !== home.projectId);
    return { home, projects: [home, ...others.map(withoutMemory)].slice(0, MAX_SCOPE_PROJECTS) };
  }

  const workspace = all
    .filter((project) => project.path !== null && project.memory.liveNotes > 0 && isInside(project.path, folder))
    .sort((a, b) => b.memory.liveNotes - a.memory.liveNotes);
  if (workspace.length === 0) return EMPTY_MEMORY_SCOPE;
  const room = Math.max(MAX_SCOPE_PROJECTS - collections.length, 1);
  return {
    home: null,
    projects: [...workspace.slice(0, room), ...collections].map(withoutMemory).slice(0, MAX_SCOPE_PROJECTS),
  };
};

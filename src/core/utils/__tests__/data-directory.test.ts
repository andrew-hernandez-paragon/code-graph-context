import { describe, expect, it } from 'vitest';

import { resolveDataDirectory, resolveSchemaCachePath } from '../data-directory.js';

describe('resolveDataDirectory', () => {
  it('honours CGC_DATA_DIR', () => {
    expect(resolveDataDirectory({ CGC_DATA_DIR: '/data/cgc' })).toBe('/data/cgc');
  });

  it('defaults to ~/.local/share/code-graph-context', () => {
    expect(resolveDataDirectory({})).toMatch(/\/\.local\/share\/code-graph-context$/);
  });
});

describe('resolveSchemaCachePath', () => {
  it('keeps the schema cache in the data directory, never the working directory', () => {
    expect(resolveSchemaCachePath({ CGC_DATA_DIR: '/data/cgc' })).toBe('/data/cgc/neo4j-apoc-schema.json');
    expect(resolveSchemaCachePath({})).not.toContain(process.cwd());
  });
});

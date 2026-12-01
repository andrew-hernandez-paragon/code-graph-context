import { homedir } from 'os';
import { join } from 'path';

/** CGC_DATA_DIR overrides the directory that holds Neo4j data and the sidecar virtualenv. */
export const resolveDataDirectory = (env: NodeJS.ProcessEnv): string =>
  env.CGC_DATA_DIR ?? join(homedir(), '.local', 'share', 'code-graph-context');

/**
 * Where the MCP server caches the graph schema it discovers. It lives with the rest of the
 * server's data, never in the working directory: an agent's server starts in the agent's
 * checkout, and a file written there gets committed with the agent's work.
 */
export const resolveSchemaCachePath = (env: NodeJS.ProcessEnv): string =>
  join(resolveDataDirectory(env), 'neo4j-apoc-schema.json');

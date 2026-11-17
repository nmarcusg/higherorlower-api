import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Safe build identity for the running service.
 *
 * Only non-secret values are exposed. In particular this must never read or
 * serialize database URLs, Supabase keys, provider keys, tokens or an
 * environment dump.
 */
export interface BuildInfo {
  service: 'higher-or-lower-api';
  version: string;
  commit: string;
  commitShort: string | null;
  builtAt: string | null;
  node: string;
  environment: string;
}

const SERVICE = 'higher-or-lower-api' as const;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

let cachedVersion: string | undefined;

function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const raw = readFileSync(join(process.cwd(), 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    cachedVersion = typeof parsed.version === 'string' && parsed.version.length > 0
      ? parsed.version
      : 'unknown';
  } catch {
    // The version endpoint must stay available even if package.json is absent.
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}

function normalizeCommit(source: NodeJS.ProcessEnv): string {
  // Treat an empty BUILD_COMMIT (for example the placeholder in .env.example)
  // as unset so Render's automatic RENDER_GIT_COMMIT still wins.
  const raw = source.BUILD_COMMIT?.trim() || source.RENDER_GIT_COMMIT?.trim() || '';
  return COMMIT_PATTERN.test(raw) ? raw.toLowerCase() : 'unknown';
}

function normalizeBuiltAt(source: NodeJS.ProcessEnv): string | null {
  const raw = source.BUILD_TIME;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

/**
 * Build the public build-info object. `nodeEnv` is the already-validated
 * environment value from `loadEnv()`. `source` is injectable for tests.
 */
export function buildInfo(
  nodeEnv: string,
  source: NodeJS.ProcessEnv = process.env,
): BuildInfo {
  const commit = normalizeCommit(source);
  return {
    service: SERVICE,
    version: packageVersion(),
    commit,
    commitShort: commit === 'unknown' ? null : commit.slice(0, 7),
    builtAt: normalizeBuiltAt(source),
    node: process.version,
    environment: nodeEnv,
  };
}

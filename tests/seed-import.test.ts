import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('imports seed helpers without loading ENV_FILE or constructing PrismaClient', () => {
  const directory = mkdtempSync(join(tmpdir(), 'seed-import-'));
  const envFile = join(directory, 'sentinel.env');
  writeFileSync(envFile, 'SEED_IMPORT_SENTINEL=loaded\nDATABASE_URL=sentinel\n');
  const env: NodeJS.ProcessEnv = { ...process.env, ENV_FILE: envFile };
  delete env.DATABASE_URL;
  delete env.SEED_IMPORT_SENTINEL;
  const script = `
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function(request, ...args) {
      const result = originalLoad.call(this, request, ...args);
      if (request === '@prisma/client') {
        return { ...result, PrismaClient: class { constructor() { throw new Error('unexpected PrismaClient'); } } };
      }
      return result;
    };
    require(${JSON.stringify(resolve('prisma/seed.ts'))});
    process.stdout.write(JSON.stringify({ sentinelLoaded: process.env.SEED_IMPORT_SENTINEL !== undefined, databaseLoaded: process.env.DATABASE_URL !== undefined }));
  `;
  try {
    const output = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env, encoding: 'utf8',
    });
    expect(JSON.parse(output)).toEqual({ sentinelLoaded: false, databaseLoaded: false });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

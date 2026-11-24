#!/usr/bin/env node
/**
 * Workstation-local catalog maintenance. Only the category IDs in this file
 * can be refreshed; each is sent to the importer in its own --category call,
 * so --force cannot spill over to another system playset.
 */
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOUD_ENV_FILE = path.join(REPO_ROOT, '.env.cloud');
const PROVIDER_ENV_KEYS = ['TMDB_API_KEY', 'TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'YOUTUBE_API_KEY', 'METRIKA_API_TOKEN'];
const DAILY_CATEGORIES = [
  { id: 'game-rating', minItems: 90 },
  { id: 'game-player-count', minItems: 90 },
  { id: 'twitch-followers', minItems: 45 },
];
const WEEKLY_CATEGORIES = [
  { id: 'movie-rating', key: 'TMDB_API_KEY', maxItems: 200, minItems: 180 },
  { id: 'movie-release-date', key: 'TMDB_API_KEY', maxItems: 200, minItems: 180 },
  { id: 'movie-gross-revenue', key: 'TMDB_API_KEY', maxItems: 200, minItems: 180 },
  { id: 'game-release-date', keys: ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET'], maxItems: 200, minItems: 180 },
  { id: 'youtube-subscribers', key: 'YOUTUBE_API_KEY', maxItems: 200, minItems: 180 },
];
// A 200-item Metrika refresh makes twenty batched requests. Run it once after
// the free quota resets, rather than consuming the allowance every week.
const MONTHLY_CATEGORIES = [
  { id: 'music-monthly-listeners', key: 'METRIKA_API_TOKEN', maxItems: 200, minItems: 180 },
];
const DEFAULT_LOCK_FILE = path.join(os.tmpdir(), `higher-lower-catalog-maintenance-${process.getuid?.() ?? 'user'}.lock`);
const MAX_CATEGORY_RUNTIME_MS = 20 * 60 * 1000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function log(message) {
  process.stdout.write(`[catalog-maintenance] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[catalog-maintenance] ERROR: ${message}\n`);
  process.exit(1);
}

function optionValue(args, name) {
  const equals = args.find((arg) => arg.startsWith(`${name}=`));
  if (equals) return equals.slice(name.length + 1);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args, name) {
  return args.includes(name);
}

function help() {
  process.stdout.write([
    'Usage: node scripts/catalog-maintenance.mjs [--daily-only|--weekly-only|--monthly-only] [--plan-only] [--dry-run] [--from-env] [--date YYYY-MM-DD] [--provider-env PATH]',
    '  --plan-only   Show the chosen categories without database/provider access.',
    '  --dry-run     Run provider requests and importer validation without database writes.',
    '  --from-env    Read DATABASE_URL and provider credentials directly from process.env (for CI).',
    '  --date        Plan-only calendar override for checking daily/weekly scheduling.',
    '  --provider-env Optional private file outside this repository; provider keys only.',
    '',
  ].join('\n'));
}

function parseEnvFile(filePath, label, validateWithNodeLoader = false) {
  let contents;
  try {
    contents = readFileSync(filePath, 'utf8');
    // Use Node's dotenv loader to validate the authoritative cloud file. The
    // optional file is parsed only; it must never inject non-provider values.
    if (validateWithNodeLoader) process.loadEnvFile(filePath);
    return parseEnv(contents);
  } catch {
    fail(`Could not read or parse ${label}.`);
  }
}

function outsideRepository(filePath) {
  const relative = path.relative(REPO_ROOT, filePath);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function loadConfiguration(args, fromEnv) {
  if (fromEnv) {
    if (!process.env.DATABASE_URL?.trim()) fail('DATABASE_URL is required when using --from-env.');
    return;
  }
  if (!existsSync(CLOUD_ENV_FILE)) fail('Repository .env.cloud file is missing.');
  for (const key of PROVIDER_ENV_KEYS) delete process.env[key];
  const cloudEnv = parseEnvFile(CLOUD_ENV_FILE, '.env.cloud', true);
  // .env.cloud is the authoritative source for all existing settings, even if
  // the systemd service inherited an environment variable of the same name.
  for (const [key, value] of Object.entries(cloudEnv)) process.env[key] = value;

  const explicitPath = optionValue(args, '--provider-env') || process.env.CATALOG_PROVIDER_ENV_FILE;
  const providerEnvPath = explicitPath
    ? path.resolve(explicitPath)
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'higher-or-lower', 'providers.env');
  if (explicitPath && !outsideRepository(providerEnvPath)) {
    fail('Optional provider env file must be outside the repository.');
  }
  if (existsSync(providerEnvPath)) {
    let realPath;
    let info;
    try {
      realPath = realpathSync(providerEnvPath);
      info = statSync(realPath);
    } catch {
      fail('Optional provider env file cannot be inspected.');
    }
    if (!outsideRepository(realPath)) fail('Optional provider env file must resolve outside the repository.');
    if (!info.isFile()) fail('Optional provider env path is not a regular file.');
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      fail('Optional provider env file must be owned by the current user.');
    }
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      fail('Optional provider env file permissions must exclude group and other access (chmod 600).');
    }
    const privateEnv = parseEnvFile(realPath, 'optional provider env file');
    for (const key of PROVIDER_ENV_KEYS) {
      const cloudValue = process.env[key];
      if ((!cloudValue || !cloudValue.trim()) && privateEnv[key]?.trim()) {
        process.env[key] = privateEnv[key];
      }
    }
  } else if (explicitPath) {
    fail('Configured optional provider env file does not exist.');
  }

  if (!process.env.DATABASE_URL?.trim()) fail('DATABASE_URL is empty in .env.cloud.');
  process.env.ENV_FILE = CLOUD_ENV_FILE;
}

function credentialConfigured(category) {
  const keys = category.keys || [category.key];
  return keys.every((key) => Boolean(process.env[key]?.trim()));
}

function localDate(dateOverride) {
  if (!dateOverride) return new Date();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOverride)) fail('--date must use YYYY-MM-DD.');
  const [year, month, day] = dateOverride.split('-').map(Number);
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || calendarDate.getUTCFullYear() !== year ||
      calendarDate.getUTCMonth() !== month - 1 || calendarDate.getUTCDate() !== day) {
    fail('--date is not a valid calendar date.');
  }
  return new Date(year, month - 1, day, 12);
}

function buildPlan(date, mode) {
  const weeklyDay = mode === 'weekly' || (mode === 'automatic' && date.getDay() === 1);
  const monthlyDay = mode === 'monthly' || (mode === 'automatic' && date.getDate() === 1);
  const includeDaily = mode !== 'weekly' && mode !== 'monthly';
  const categories = includeDaily
    ? DAILY_CATEGORIES.map((category) => ({ ...category, force: true, cadence: 'daily' }))
    : [];
  const skipped = [];
  if (weeklyDay) {
    for (const category of WEEKLY_CATEGORIES) {
      if (credentialConfigured(category)) {
        categories.push({ ...category, force: true, cadence: 'weekly' });
      } else {
        skipped.push(category.id);
      }
    }
  }
  if (monthlyDay) {
    for (const category of MONTHLY_CATEGORIES) {
      if (credentialConfigured(category)) {
        categories.push({ ...category, force: true, cadence: 'monthly' });
      } else {
        skipped.push(category.id);
      }
    }
  }
  return { categories, skipped, weeklyDay, monthlyDay };
}

function localDateLabel(date) {
  const part = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

function acquireLock() {
  const lockPath = path.resolve(process.env.CATALOG_MAINTENANCE_LOCK_FILE || DEFAULT_LOCK_FILE);
  mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      let owner = '';
      try { owner = readFileSync(lockPath, 'utf8').trim(); } catch { /* report as occupied */ }
      if (/^\d+$/.test(owner)) {
        try {
          process.kill(Number(owner), 0);
          log('another maintenance run holds the lock; exiting without starting a second run.');
          process.exit(0);
        } catch (probeError) {
          if (probeError?.code !== 'ESRCH') {
            fail('Maintenance lock is occupied; inspect the lock file before retrying.');
          }
          fail('A stale maintenance lock exists; inspect it and remove it manually before retrying.');
        }
      }
      fail('Maintenance lock is occupied or unreadable; inspect it before retrying.');
    }
    fail('Could not create the maintenance lock.');
  }
  writeFileSync(fd, `${process.pid}\n`);
  return { fd, lockPath };
}

function releaseLock(lock) {
  if (!lock) return;
  try {
    const owner = readFileSync(lock.lockPath, 'utf8').trim();
    if (owner === String(process.pid)) unlinkSync(lock.lockPath);
  } catch {
    log('lock cleanup requires operator inspection.');
  }
  try { closeSync(lock.fd); } catch { /* already closed */ }
}

function redactOutput(text) {
  let result = text;
  const secretKeyPattern = /(API_KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL|DIRECT_URL|ANON_KEY|SERVICE_ROLE)/i;
  for (const [key, value] of Object.entries(process.env)) {
    if (secretKeyPattern.test(key) && value && value.length >= 4) {
      result = result.split(value).join('[redacted]');
    }
  }
  return result
    .replace(/(postgres(?:ql)?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/gi, '$1[redacted]');
}

function runCategory(category, dryRun, fromEnv) {
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!existsSync(tsxCli)) {
    log(`${category.id}: failed; local tsx dependency is missing.`);
    return false;
  }
  const args = [
    tsxCli,
    path.join(REPO_ROOT, 'src', 'catalog', 'cli.ts'),
    'refresh',
    '--category', category.id,
    '--min-items', String(category.minItems),
    ...(category.maxItems ? ['--max-items', String(category.maxItems)] : []),
    '--force',
    ...(dryRun ? ['--dry-run'] : []),
  ];
  const childEnv = fromEnv ? { ...process.env } : { ...process.env, ENV_FILE: CLOUD_ENV_FILE };
  let result;
  try {
    result = spawnSync(process.execPath, args, {
      cwd: REPO_ROOT,
      env: childEnv,
      encoding: 'utf8',
      timeout: MAX_CATEGORY_RUNTIME_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    });
  } catch {
    log(`${category.id}: failed to start refresh process.`);
    return false;
  }
  if (result.stdout) process.stdout.write(redactOutput(result.stdout));
  if (result.stderr) process.stderr.write(redactOutput(result.stderr));
  if (result.error?.code === 'ETIMEDOUT') {
    log(`${category.id}: failed; category runtime limit reached (${MAX_CATEGORY_RUNTIME_MS / 60000} minutes).`);
    return false;
  }
  if (result.error || result.status !== 0) {
    log(`${category.id}: failed (exit ${result.status ?? 'unavailable'}).`);
    return false;
  }
  return true;
}

function main() {
  const args = process.argv.slice(2);
  if (hasFlag(args, '--help') || hasFlag(args, '-h')) return help();
  const planOnly = hasFlag(args, '--plan-only');
  const dryRun = hasFlag(args, '--dry-run');
  const fromEnv = hasFlag(args, '--from-env');
  const dailyOnly = hasFlag(args, '--daily-only');
  const weeklyOnly = hasFlag(args, '--weekly-only');
  const monthlyOnly = hasFlag(args, '--monthly-only');
  if ([dailyOnly, weeklyOnly, monthlyOnly].filter(Boolean).length > 1) {
    fail('Choose only one of --daily-only, --weekly-only, or --monthly-only.');
  }
  const dateOverride = optionValue(args, '--date');
  if (dateOverride && !planOnly) fail('--date is permitted only with --plan-only.');
  if (planOnly && dryRun) fail('Choose either --plan-only or --dry-run.');
  const allowed = new Set(['--plan-only', '--dry-run', '--from-env', '--daily-only', '--weekly-only', '--monthly-only']);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--date' || arg === '--provider-env') {
      if (!args[index + 1]) fail(`${arg} requires a value.`);
      index += 1;
    } else if (arg.startsWith('--date=') || arg.startsWith('--provider-env=')) {
      // Supported inline forms are already consumed by optionValue().
    } else if (!allowed.has(arg)) {
      fail('Unknown option. Use --help for usage.');
    }
  }

  loadConfiguration(args, fromEnv);
  const date = localDate(dateOverride);
  const mode = monthlyOnly ? 'monthly' : weeklyOnly ? 'weekly' : dailyOnly ? 'daily' : 'automatic';
  const plan = buildPlan(date, mode);
  const cadence = mode === 'automatic'
    ? `${plan.weeklyDay ? 'daily+weekly' : 'daily'}${plan.monthlyDay ? '+monthly' : ''}`
    : mode;
  log(`date=${localDateLabel(date)} cadence=${cadence}`);
  if (planOnly) {
    log('plan-only: no database connection or provider request will be made.');
    for (const category of plan.categories) {
      const maximum = category.maxItems ? `, max ${category.maxItems}` : '';
      log(`planned ${category.cadence}: ${category.id} (min ${category.minItems}${maximum}, single-category --force)`);
    }
    for (const id of plan.skipped) log(`skipped: ${id} (provider credentials not configured)`);
    return;
  }

  const lock = acquireLock();
  let success = true;
  try {
    log(`starting ${plan.categories.length} category refresh(es)${dryRun ? ' in provider dry-run mode' : ''}.`);
    for (const category of plan.categories) {
      if (!runCategory(category, dryRun, fromEnv)) success = false;
    }
  } finally {
    releaseLock(lock);
  }
  log(success ? 'maintenance run completed.' : 'maintenance run completed with failures; existing data is retained for failed categories.');
  if (!success) process.exitCode = 1;
}

try {
  main();
} catch {
  fail('Unexpected maintenance runner error.');
}

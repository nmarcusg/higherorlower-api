import type { PrismaClient, ReportReason } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { hashPrivacyKey, normalizeDeviceId } from '../admin/privacy';
import { ipv6SafeKey } from '../middleware/rate-limit';

const URL_IN_TEXT_RE = /https?:\/\/|discord\.gg\/|t\.me\/|bit\.ly\//i;
const PROFANITY_RE =
  /\b(porn|hentai|nsfw|nude|nudes|xxx|fuck|shit|bitch|cunt|whore|slut|faggot|nigger|nigga|retard|kys|kill\s+yourself|nazi|hitler)\b/i;

export interface AutoFlagInput {
  title: string;
  description: string;
  items: ReadonlyArray<{ name: string; sourceLabel: string }>;
}

/** Deterministic keyword/spam hygiene signals attached on save or publish. */
export function computeAutoFlags(input: AutoFlagInput): string[] {
  const flags = new Set<string>();
  const combinedText = [
    input.title,
    input.description,
    ...input.items.flatMap((item) => [item.name, item.sourceLabel]),
  ].join(' ');

  if (PROFANITY_RE.test(combinedText)) {
    flags.add('PROFANITY_TEXT');
  }
  if (URL_IN_TEXT_RE.test(combinedText)) {
    flags.add('URL_IN_TEXT');
  }

  const normalizedNames = input.items
    .map((item) => item.name.trim().toLowerCase())
    .filter((name) => name.length > 0);
  if (
    normalizedNames.length >= 4 &&
    new Set(normalizedNames).size <= Math.floor(normalizedNames.length / 2)
  ) {
    flags.add('DUPLICATE_ITEMS');
  }

  return [...flags];
}

export interface CreateReportInput {
  playsetId: string;
  reason: ReportReason;
  details?: string;
  deviceId?: string;
  ip?: string;
}

export interface CreateReportResult {
  id: string;
  playsetId: string;
  reason: ReportReason;
  status: string;
  createdAt: string;
}

/**
 * Idempotent visitor or player report on a custom published playset.
 * Keys by salted `deviceId` (or IP fallback) so duplicate clicks update in place.
 */
export async function createPlaysetReport(
  prisma: PrismaClient,
  env: Env,
  input: CreateReportInput,
): Promise<CreateReportResult> {
  if (input.playsetId.startsWith('system-')) {
    throw ApiError.badRequest(
      'Official platform playsets cannot be reported as community content.',
      'CANNOT_REPORT_OFFICIAL',
    );
  }

  const playset = await prisma.playset.findFirst({
    where: {
      id: input.playsetId,
      status: 'PUBLISHED',
      visibility: { in: ['PUBLIC', 'UNLISTED'] },
      moderationState: { not: 'REMOVED' },
    },
    select: { id: true },
  });
  if (!playset) {
    throw ApiError.notFound('Playset not found.');
  }

  const deviceId = normalizeDeviceId(input.deviceId);
  const rawIdentity = deviceId ? `dev:${deviceId}` : `ip:${ipv6SafeKey(input.ip)}`;
  const reporterKey = hashPrivacyKey('report', rawIdentity, env.privacySalt);
  const details = input.details?.trim() || null;

  const row = await prisma.playsetReport.upsert({
    where: {
      playsetId_reporterKey: {
        playsetId: input.playsetId,
        reporterKey,
      },
    },
    create: {
      playsetId: input.playsetId,
      reporterKey,
      reason: input.reason,
      details,
      status: 'OPEN',
    },
    update: {
      reason: input.reason,
      ...(details !== null ? { details } : {}),
    },
  });

  return {
    id: row.id,
    playsetId: row.playsetId,
    reason: row.reason,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

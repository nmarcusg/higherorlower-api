import type { Prisma, PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { getSettings } from '../admin/flags';
import { safeEqual } from '../admin/privacy';

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const KOFI_CLAIM_RE = /\b(HL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6})\b/i;
const XENDIT_EXTERNAL_RE = /^hl-pro-(.+)-(\d{10,})$/;

async function promoteCreatorToPro(
  tx: Pick<PrismaClient, 'creatorProfile'> | Pick<Prisma.TransactionClient, 'creatorProfile'>,
  userId: string,
  now: Date,
): Promise<boolean> {
  const existing = await tx.creatorProfile.findUnique({
    where: { userId },
    select: { userId: true, maxPlaysets: true, maxItemsPerSet: true, proUnlockedAt: true },
  });
  if (!existing) return false;
  await tx.creatorProfile.update({
    where: { userId },
    data: {
      tier: 'PRO',
      maxPlaysets: Math.max(25, existing.maxPlaysets),
      maxItemsPerSet: Math.max(200, existing.maxItemsPerSet),
      proUnlockedAt: existing.proUnlockedAt ?? now,
    },
  });
  return true;
}

export async function createXenditInvoiceUpgrade(
  prisma: PrismaClient,
  env: Env,
  creatorId: string,
  options: { origin?: string; fetchImpl?: FetchLike } = {},
): Promise<{ invoiceUrl: string; providerRef: string; amountPhp: number }> {
  const settings = await getSettings(prisma, env);
  if (!settings.payments.xenditEnabled) {
    throw new ApiError(
      503,
      'FEATURE_DISABLED',
      'Xendit upgrades are currently disabled.',
    );
  }

  const profile = await prisma.creatorProfile.findUnique({
    where: { userId: creatorId },
  });
  if (!profile) {
    throw ApiError.notFound('Creator profile not found.');
  }
  if (profile.tier === 'PRO') {
    throw ApiError.conflict('Your account already has Creator Pro unlocked.', 'ALREADY_PRO');
  }

  const secretKey = env.payments?.xenditSecretKey;
  if (!secretKey) {
    throw new ApiError(
      503,
      'PAYMENT_PROVIDER_UNCONFIGURED',
      'Xendit is not configured on this server.',
    );
  }
  if (secretKey.startsWith('xnd_public_')) {
    throw new ApiError(
      503,
      'PAYMENT_PROVIDER_UNCONFIGURED',
      'XENDIT_SECRET_KEY is set to a Xendit public key. Use a Secret API key (Money-In → Invoices: Write) instead.',
    );
  }

  const amountPhp = settings.payments.pricePhp;
  const externalId = `hl-pro-${creatorId}-${Date.now()}`;
  const safeOrigin = options.origin?.replace(/\/+$/, '') || env.frontendOrigins[0] || '';
  const fetchFn: FetchLike =
    options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof fetchFn !== 'function') {
    throw ApiError.internal('HTTP fetch is unavailable.');
  }

  const authHeader = `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`;
  const res = await fetchFn('https://api.xendit.co/v2/invoices', {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      external_id: externalId,
      amount: amountPhp,
      currency: 'PHP',
      ...(profile.email ? { payer_email: profile.email } : {}),
      description: 'Higher or Lower — Creator Pro Lifetime Unlock (25 playsets · 200 items/set)',
      ...(safeOrigin ? { success_redirect_url: `${safeOrigin}/studio?upgrade=success` } : {}),
      ...(safeOrigin ? { failure_redirect_url: `${safeOrigin}/studio?upgrade=cancelled` } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    let errorCode = '';
    try {
      const errBody = (await res.json()) as { error_code?: unknown };
      if (typeof errBody?.error_code === 'string') {
        errorCode = errBody.error_code.trim();
      }
    } catch {
      // Ignore non-JSON error bodies from upstream.
    }
    if (res.status === 401 || errorCode === 'INVALID_API_KEY') {
      throw new ApiError(
        502,
        'PAYMENT_UPSTREAM_FAILED',
        'Xendit rejected the configured Secret API key. Verify XENDIT_SECRET_KEY on the server.',
      );
    }
    if (res.status === 403 || errorCode === 'REQUEST_FORBIDDEN_ERROR') {
      throw new ApiError(
        502,
        'PAYMENT_UPSTREAM_FAILED',
        'Xendit API key lacks permission to create invoices. Enable Money-In → Invoices: Write on the secret key.',
      );
    }
    throw new ApiError(
      502,
      'PAYMENT_UPSTREAM_FAILED',
      errorCode
        ? `Could not create Xendit checkout invoice (${errorCode}).`
        : 'Could not create Xendit checkout invoice.',
    );
  }

  const payload = (await res.json()) as { id?: unknown; invoice_url?: unknown };
  const invoiceId = typeof payload.id === 'string' && payload.id ? payload.id : externalId;
  const invoiceUrl = typeof payload.invoice_url === 'string' ? payload.invoice_url : '';
  if (!invoiceUrl) {
    throw new ApiError(502, 'PAYMENT_UPSTREAM_FAILED', 'Xendit did not return a checkout URL.');
  }

  await prisma.payment.upsert({
    where: { provider_providerRef: { provider: 'XENDIT', providerRef: invoiceId } },
    create: {
      userId: creatorId,
      provider: 'XENDIT',
      providerRef: invoiceId,
      status: 'PENDING',
      amountMinor: amountPhp * 100,
      currency: 'PHP',
      payerEmail: profile.email,
      rawMeta: { externalId },
    },
    update: {},
  });

  return { invoiceUrl, providerRef: invoiceId, amountPhp };
}

export async function createKofiIntent(
  prisma: PrismaClient,
  env: Env,
  creatorId: string,
): Promise<{ kofiUrl: string; claimCode: string; amountUsd: number }> {
  const settings = await getSettings(prisma, env);
  if (!settings.payments.kofiEnabled) {
    throw new ApiError(503, 'FEATURE_DISABLED', 'Ko-fi upgrades are currently disabled.');
  }

  const profile = await prisma.creatorProfile.findUnique({
    where: { userId: creatorId },
  });
  if (!profile) {
    throw ApiError.notFound('Creator profile not found.');
  }
  if (profile.tier === 'PRO') {
    throw ApiError.conflict('Your account already has Creator Pro unlocked.', 'ALREADY_PRO');
  }

  if (!settings.payments.kofiUrl) {
    throw new ApiError(
      503,
      'PAYMENT_PROVIDER_UNCONFIGURED',
      'Ko-fi page URL is not configured yet.',
    );
  }

  return {
    kofiUrl: settings.payments.kofiUrl,
    claimCode: profile.kofiClaimCode,
    amountUsd: settings.payments.priceUsd,
  };
}

export async function handleXenditWebhook(
  prisma: PrismaClient,
  env: Env,
  callbackToken: string | undefined,
  body: Record<string, unknown>,
): Promise<{ ok: true; status: string; promoted: boolean }> {
  const expectedToken = env.payments?.xenditWebhookToken;
  if (!expectedToken) {
    throw new ApiError(503, 'PAYMENT_WEBHOOK_UNCONFIGURED', 'Xendit webhook token is not configured.');
  }
  if (!callbackToken || !safeEqual(callbackToken, expectedToken)) {
    throw ApiError.unauthorized('Invalid webhook verification token.');
  }

  const providerRef =
    (typeof body.id === 'string' && body.id) ||
    (typeof body.external_id === 'string' && body.external_id) ||
    '';
  if (!providerRef) {
    throw ApiError.badRequest('Missing Xendit payment reference.');
  }

  const externalId = typeof body.external_id === 'string' ? body.external_id : '';
  const match = XENDIT_EXTERNAL_RE.exec(externalId);
  const parsedUserId = match?.[1] ?? null;

  const rawStatus = typeof body.status === 'string' ? body.status.toUpperCase() : '';
  const paid = rawStatus === 'PAID' || rawStatus === 'SETTLED';
  const failed = rawStatus === 'EXPIRED' || rawStatus === 'FAILED';
  const amount = typeof body.amount === 'number' && Number.isFinite(body.amount) ? Math.round(body.amount * 100) : 0;
  const currency = typeof body.currency === 'string' && body.currency ? body.currency.toUpperCase() : 'PHP';
  const payerEmail = typeof body.payer_email === 'string' ? body.payer_email : null;
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.payment.findUnique({
      where: { provider_providerRef: { provider: 'XENDIT', providerRef } },
    });

    const userId = existing?.userId ?? parsedUserId;
    const status = paid ? 'COMPLETED' : failed ? 'FAILED' : 'PENDING';

    await tx.payment.upsert({
      where: { provider_providerRef: { provider: 'XENDIT', providerRef } },
      create: {
        userId,
        provider: 'XENDIT',
        providerRef,
        status,
        amountMinor: amount,
        currency,
        payerEmail,
        rawMeta: { externalId, rawStatus },
        ...(paid ? { completedAt: now } : {}),
      },
      update: {
        ...(userId ? { userId } : {}),
        ...(existing?.status === 'COMPLETED' ? {} : { status }),
        ...(paid && !existing?.completedAt ? { completedAt: now } : {}),
        ...(payerEmail ? { payerEmail } : {}),
        rawMeta: { externalId, rawStatus },
      },
    });

    let promoted = false;
    if (paid && userId) {
      promoted = await promoteCreatorToPro(tx, userId, now);
    }
    return { status, promoted };
  });

  return { ok: true, ...result };
}

export async function handleKofiWebhook(
  prisma: PrismaClient,
  env: Env,
  rawBody: unknown,
): Promise<{ ok: true; status: string; promoted: boolean }> {
  const expectedToken = env.payments?.kofiVerificationToken;
  if (!expectedToken) {
    throw new ApiError(503, 'PAYMENT_WEBHOOK_UNCONFIGURED', 'Ko-fi webhook token is not configured.');
  }

  let payload: Record<string, unknown>;
  if (typeof rawBody === 'object' && rawBody !== null && 'data' in rawBody && typeof (rawBody as { data?: unknown }).data === 'string') {
    try {
      payload = JSON.parse((rawBody as { data: string }).data) as Record<string, unknown>;
    } catch {
      throw ApiError.badRequest('Malformed Ko-fi payload.');
    }
  } else if (typeof rawBody === 'object' && rawBody !== null) {
    payload = rawBody as Record<string, unknown>;
  } else {
    throw ApiError.badRequest('Malformed Ko-fi payload.');
  }

  const receivedToken = typeof payload.verification_token === 'string' ? payload.verification_token : '';
  if (!receivedToken || !safeEqual(receivedToken, expectedToken)) {
    throw ApiError.unauthorized('Invalid Ko-fi verification token.');
  }

  const providerRef =
    (typeof payload.kofi_transaction_id === 'string' && payload.kofi_transaction_id) ||
    (typeof payload.message_id === 'string' && payload.message_id) ||
    '';
  if (!providerRef) {
    throw ApiError.badRequest('Missing Ko-fi transaction identifier.');
  }

  const message = typeof payload.message === 'string' ? payload.message : '';
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
  const currency = typeof payload.currency === 'string' && payload.currency ? payload.currency.toUpperCase() : 'USD';
  const rawAmount = Number(payload.amount ?? 0);
  const amountMinor = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.round(rawAmount * 100) : 0;
  const claimMatch = KOFI_CLAIM_RE.exec(message);
  const claimCode = claimMatch ? claimMatch[1].toUpperCase() : null;
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.payment.findUnique({
      where: { provider_providerRef: { provider: 'KOFI', providerRef } },
    });

    if (existing?.status === 'COMPLETED' && existing.userId) {
      await promoteCreatorToPro(tx, existing.userId, now);
      return { status: 'COMPLETED', promoted: true };
    }

    let matchedUserId: string | null = existing?.userId ?? null;
    if (!matchedUserId && claimCode) {
      const byCode = await tx.creatorProfile.findUnique({
        where: { kofiClaimCode: claimCode },
        select: { userId: true },
      });
      matchedUserId = byCode?.userId ?? null;
    }
    if (!matchedUserId && email) {
      const matches = await tx.creatorProfile.findMany({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { userId: true },
        take: 2,
      });
      if (matches.length === 1) {
        matchedUserId = matches[0].userId;
      }
    }

    const status = matchedUserId ? 'COMPLETED' : 'UNMATCHED';
    await tx.payment.upsert({
      where: { provider_providerRef: { provider: 'KOFI', providerRef } },
      create: {
        userId: matchedUserId,
        provider: 'KOFI',
        providerRef,
        status,
        amountMinor,
        currency,
        payerEmail: email,
        rawMeta: {
          type: typeof payload.type === 'string' ? payload.type : null,
          claimCode,
          fromName: typeof payload.from_name === 'string' ? payload.from_name : null,
        },
        ...(matchedUserId ? { completedAt: now } : {}),
      },
      update: {
        ...(matchedUserId ? { userId: matchedUserId, status: 'COMPLETED', completedAt: now } : {}),
        ...(email ? { payerEmail: email } : {}),
      },
    });

    let promoted = false;
    if (matchedUserId) {
      promoted = await promoteCreatorToPro(tx, matchedUserId, now);
    }
    return { status, promoted };
  });

  return { ok: true, ...result };
}

import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import {
  createXenditInvoiceUpgrade,
  handleKofiWebhook,
  handleXenditWebhook,
} from '../src/payments/service';
import { linkUnmatchedPayment } from '../src/admin/payments';
import { invalidateSettingsCache } from '../src/admin/flags';
import type { Env } from '../src/env';

const paymentEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: '',
  frontendOrigins: ['https://higher-lower-mult.vercel.app'],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 100, sessionMax: 20, answerMax: 100, readMax: 100 },
  logLevel: 'fatal',
  supabase: {},
  payments: {
    xenditSecretKey: 'xnd_test_key',
    xenditWebhookToken: 'xendit-verify-secret',
    kofiVerificationToken: 'kofi-verify-secret',
    kofiPageUrl: 'https://ko-fi.com/higherlower',
    proPricePhp: 199,
    proPriceUsd: 4,
  },
  trustProxy: 0,
  providerKeys: {},
};

describe('Xendit + Ko-fi unified payments & webhooks', () => {
  it('blocks duplicate Xendit checkout if creator already has PRO (409 ALREADY_PRO)', async () => {
    invalidateSettingsCache();
    const prisma = {
      appSetting: {
        findMany: vi.fn().mockResolvedValue([{ key: 'payments.xendit.enabled', value: true }]),
      },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ userId: 'u1', tier: 'PRO', email: 'u1@example.com' }),
      },
    } as unknown as PrismaClient;

    await expect(createXenditInvoiceUpgrade(prisma, paymentEnv, 'u1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ALREADY_PRO',
    });
  });

  it('rejects a Xendit public key pasted into XENDIT_SECRET_KEY (503 PAYMENT_PROVIDER_UNCONFIGURED)', async () => {
    invalidateSettingsCache();
    const prisma = {
      appSetting: {
        findMany: vi.fn().mockResolvedValue([{ key: 'payments.xendit.enabled', value: true }]),
      },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ userId: 'u1', tier: 'FREE', email: 'u1@example.com' }),
      },
    } as unknown as PrismaClient;

    const envWithPublicKey: Env = {
      ...paymentEnv,
      payments: { ...paymentEnv.payments!, xenditSecretKey: 'xnd_public_development_example' },
    };

    await expect(createXenditInvoiceUpgrade(prisma, envWithPublicKey, 'u1')).rejects.toMatchObject({
      statusCode: 503,
      code: 'PAYMENT_PROVIDER_UNCONFIGURED',
      message: expect.stringContaining('public key'),
    });
  });

  it('maps Xendit 401 INVALID_API_KEY and 403 REQUEST_FORBIDDEN_ERROR to actionable 502 messages', async () => {
    invalidateSettingsCache();
    const prisma = {
      appSetting: {
        findMany: vi.fn().mockResolvedValue([{ key: 'payments.xendit.enabled', value: true }]),
      },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ userId: 'u1', tier: 'FREE', email: 'u1@example.com' }),
      },
    } as unknown as PrismaClient;

    await expect(
      createXenditInvoiceUpgrade(prisma, paymentEnv, 'u1', {
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          json: async () => ({ error_code: 'INVALID_API_KEY' }),
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'PAYMENT_UPSTREAM_FAILED',
      message: expect.stringContaining('Verify XENDIT_SECRET_KEY'),
    });

    await expect(
      createXenditInvoiceUpgrade(prisma, paymentEnv, 'u1', {
        fetchImpl: async () => ({
          ok: false,
          status: 403,
          json: async () => ({ error_code: 'REQUEST_FORBIDDEN_ERROR' }),
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'PAYMENT_UPSTREAM_FAILED',
      message: expect.stringContaining('Invoices: Write'),
    });
  });

  it('creates a Xendit checkout invoice on 200 and records a PENDING payment row', async () => {
    invalidateSettingsCache();
    const paymentUpsert = vi.fn().mockResolvedValue({});
    const prisma = {
      appSetting: {
        findMany: vi.fn().mockResolvedValue([
          { key: 'payments.xendit.enabled', value: true },
          { key: 'payments.price_php', value: 199 },
        ]),
      },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'u1',
          tier: 'FREE',
          email: 'creator@example.com',
        }),
      },
      payment: {
        upsert: paymentUpsert,
      },
    } as unknown as PrismaClient;

    const result = await createXenditInvoiceUpgrade(prisma, paymentEnv, 'u1', {
      origin: 'https://higher-lower-mult.vercel.app',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: 'inv-xnd-123',
          invoice_url: 'https://checkout-staging.xendit.co/web/inv-xnd-123',
        }),
      }),
    });

    expect(result).toEqual({
      invoiceUrl: 'https://checkout-staging.xendit.co/web/inv-xnd-123',
      providerRef: 'inv-xnd-123',
      amountPhp: 199,
    });
    expect(paymentUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider_providerRef: { provider: 'XENDIT', providerRef: 'inv-xnd-123' } },
        create: expect.objectContaining({
          userId: 'u1',
          provider: 'XENDIT',
          providerRef: 'inv-xnd-123',
          status: 'PENDING',
          amountMinor: 19900,
          currency: 'PHP',
        }),
      }),
    );
  });

  it('verifies Xendit webhook token and idempotently promotes creator to PRO', async () => {
    const profileUpdate = vi.fn().mockResolvedValue({});
    const paymentUpsert = vi.fn().mockResolvedValue({});
    const tx = {
      payment: { findUnique: vi.fn().mockResolvedValue(null), upsert: paymentUpsert },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'user-uuid-1234',
          maxPlaysets: 3,
          maxItemsPerSet: 50,
          proUnlockedAt: null,
        }),
        update: profileUpdate,
      },
    };
    const prisma = {
      $transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaClient;

    await expect(
      handleXenditWebhook(prisma, paymentEnv, 'wrong-token', { id: 'inv-1', status: 'PAID' }),
    ).rejects.toMatchObject({ statusCode: 401 });

    const res = await handleXenditWebhook(prisma, paymentEnv, 'xendit-verify-secret', {
      id: 'inv-1',
      external_id: 'hl-pro-user-uuid-1234-1732400000000',
      status: 'PAID',
      amount: 199,
      currency: 'PHP',
      payer_email: 'creator@example.com',
    });

    expect(res).toEqual({ ok: true, status: 'COMPLETED', promoted: true });
    expect(paymentUpsert).toHaveBeenCalledTimes(1);
    expect(profileUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-uuid-1234' },
        data: expect.objectContaining({ tier: 'PRO', maxPlaysets: 25, maxItemsPerSet: 200 }),
      }),
    );
  });

  it('matches Ko-fi webhooks by claim code, stores UNMATCHED on miss, and links from admin', async () => {
    const txMatched = {
      payment: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn().mockResolvedValue({}),
      },
      creatorProfile: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ userId: 'creator-kofi-1' })
          .mockResolvedValueOnce({
            userId: 'creator-kofi-1',
            maxPlaysets: 3,
            maxItemsPerSet: 50,
            proUnlockedAt: null,
          }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const prismaMatched = {
      $transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(txMatched)),
    } as unknown as PrismaClient;

    const kofiRes = await handleKofiWebhook(prismaMatched, paymentEnv, {
      data: JSON.stringify({
        verification_token: 'kofi-verify-secret',
        kofi_transaction_id: 'kofi-tx-1',
        type: 'Donation',
        amount: '4.00',
        currency: 'USD',
        email: 'donor@paypal.example',
        message: 'Unlocking Pro HL-A2B3C4 thanks!',
      }),
    });
    expect(kofiRes).toEqual({ ok: true, status: 'COMPLETED', promoted: true });

    const unmatchedUpsert = vi.fn().mockResolvedValue({});
    const txMiss = {
      payment: { findUnique: vi.fn().mockResolvedValue(null), upsert: unmatchedUpsert },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
    };
    const prismaMiss = {
      $transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(txMiss)),
    } as unknown as PrismaClient;

    const missRes = await handleKofiWebhook(prismaMiss, paymentEnv, {
      verification_token: 'kofi-verify-secret',
      kofi_transaction_id: 'kofi-tx-2',
      amount: '4.00',
      currency: 'USD',
      email: 'unknown-paypal@example.com',
      message: 'Forgot claim code',
    });
    expect(missRes).toEqual({ ok: true, status: 'UNMATCHED', promoted: false });
    expect(unmatchedUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ userId: null, status: 'UNMATCHED' }),
      }),
    );

    const adminAudit = vi.fn().mockResolvedValue({});
    const linkTx = {
      payment: { update: vi.fn().mockResolvedValue({}) },
      creatorProfile: { update: vi.fn().mockResolvedValue({}) },
      adminAuditLog: { create: adminAudit },
    };
    const prismaLink = {
      payment: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'pay-2',
          status: 'UNMATCHED',
          provider: 'KOFI',
          providerRef: 'kofi-tx-2',
          completedAt: null,
        }),
      },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'creator-2',
          maxPlaysets: 3,
          maxItemsPerSet: 50,
          proUnlockedAt: null,
        }),
      },
      $transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(linkTx)),
    } as unknown as PrismaClient;

    const linked = await linkUnmatchedPayment(prismaLink, {
      paymentId: 'pay-2',
      userId: 'creator-2',
      reason: 'Matched supporter Discord handle',
      actorUserId: 'admin-1',
      actorRole: 'ADMIN',
    });
    expect(linked).toEqual({ paymentId: 'pay-2', userId: 'creator-2', status: 'COMPLETED' });
    expect(adminAudit).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it } from 'vitest';
// JavaScript CLI helper has no TypeScript declaration.
// @ts-expect-error no declaration for this standalone CLI module
import { classifyCloudError } from '../scripts/cloud-diagnostics.mjs';

describe('cloud error diagnostics', () => {
  const marker = 'secret-marker-user-password-url';
  const cases = [
    [{ message: `FATAL: (ENOTFOUND) tenant/user ${marker} not found`, code: 'ENOTFOUND' }, 'POOLER_TENANT_NOT_FOUND', false],
    [{ message: `getaddrinfo ENOTFOUND ${marker}`, code: 'ENOTFOUND' }, 'DNS_FAILURE', true],
    [{ message: marker, cause: { code: 'P1000', message: `authentication failed ${marker}` } }, 'AUTH_FAILURE', false],
    [{ code: 'ETIMEDOUT', message: marker }, 'CONNECTIVITY_FAILURE', true],
    [{ message: `relation ${marker} does not exist` }, 'SCHEMA_MISSING', false],
    [{ message: marker }, 'UNKNOWN', false],
  ] as const;
  it.each(cases)('classifies and redacts %s', (error, code, retryable) => {
    const result = classifyCloudError(error);
    expect(result.code).toBe(code);
    expect(result.retryable).toBe(retryable);
    expect(JSON.stringify(result)).not.toContain(marker);
  });
});

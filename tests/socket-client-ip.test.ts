import { describe, expect, it } from 'vitest';
import { resolveSocketClientIp } from '../src/rooms/client-ip';

describe('socket client IP resolution', () => {
  const remote = '192.0.2.10';
  it('uses the direct peer and ignores spoofed headers by default', () => {
    expect(resolveSocketClientIp(remote, '203.0.113.8', 0)).toBe(remote);
    expect(resolveSocketClientIp(remote, undefined, 0)).toBe(remote);
  });
  it('reads trusted hops from the right, ignoring prepended addresses', () => {
    const chain = '203.0.113.99, 198.51.100.4, 192.0.2.20';
    expect(resolveSocketClientIp(remote, chain, 1)).toBe('192.0.2.20');
    expect(resolveSocketClientIp(remote, chain, 2)).toBe('198.51.100.4');
  });
  it('accepts IPv6 addresses', () => {
    expect(resolveSocketClientIp('2001:db8::1', '2001:db8::2, 2001:db8::3', 2)).toBe('2001:db8::2');
  });
  it('falls back to the peer for malformed or incomplete chains', () => {
    expect(resolveSocketClientIp(remote, 'bad, 198.51.100.4', 1)).toBe(remote);
    expect(resolveSocketClientIp(remote, '198.51.100.4,', 1)).toBe(remote);
    expect(resolveSocketClientIp(remote, '198.51.100.4', 2)).toBe(remote);
    expect(resolveSocketClientIp(remote, ['198.51.100.4'], 1)).toBe(remote);
    expect(resolveSocketClientIp('invalid', '198.51.100.4', 1)).toBe('unknown');
  });
});

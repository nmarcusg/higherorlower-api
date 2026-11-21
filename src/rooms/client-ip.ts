import { isIP } from 'node:net';

/** Resolve an address using the configured number of trusted proxy hops.
 * The socket peer is hop zero; X-Forwarded-For is read from right to left.
 * Invalid or incomplete chains fall back to the peer's shared limit bucket.
 */
export function resolveSocketClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedHops: number,
): string {
  const remote = remoteAddress && isIP(remoteAddress) ? remoteAddress : 'unknown';
  if (!Number.isInteger(trustedHops) || trustedHops <= 0 || remote === 'unknown') return remote;
  if (typeof forwardedFor !== 'string') return remote;
  const chain = forwardedFor.split(',').map((address) => address.trim());
  if (chain.length < trustedHops || chain.some((address) => !isIP(address))) return remote;
  return chain[chain.length - trustedHops]!;
}

/** Return only fixed, non-sensitive diagnostics; never return source error text. */
export function classifyCloudError(error) {
  const messages = [];
  const codes = [];
  const visited = new Set();
  let current = error;
  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    if (typeof current.message === 'string') messages.push(current.message);
    if (typeof current.code === 'string') codes.push(current.code);
    current = current.cause;
  }
  if (typeof error === 'string') messages.push(error);
  const message = messages.join('\n');
  if (/FATAL:\s*\(ENOTFOUND\)\s*tenant\s*\/\s*user\b[^\n]*\bnot found/i.test(message)) {
    return { code: 'POOLER_TENANT_NOT_FOUND', action: 'Check the project Connect panel and copy the exact pooler host and connection details; do not guess the pooler host or index.', retryable: false };
  }
  if (/getaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)\b/i.test(message) || codes.some((code) => code === 'ENOTFOUND' || code === 'EAI_AGAIN')) {
    return { code: 'DNS_FAILURE', action: 'Check DNS resolution and the configured database host.', retryable: true };
  }
  if (codes.some((code) => ['P1000', '28P01', '28000'].includes(code)) || /password authentication failed|authentication failed|invalid (?:password|credentials)/i.test(message)) {
    return { code: 'AUTH_FAILURE', action: 'Check the database credentials and connection details in the project Connect panel.', retryable: false };
  }
  if (codes.some((code) => ['P2021', 'P2022', '42P01', '42703', '3F000'].includes(code)) || /(?:relation|table|column|schema) [^\n]* does not exist/i.test(message)) {
    return { code: 'SCHEMA_MISSING', action: 'Inspect the target schema and migration history before any migration.', retryable: false };
  }
  if (codes.some((code) => ['P1001', 'P1002', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) || /timed? out|timeout|connection (?:refused|reset)|can't reach database server/i.test(message)) {
    return { code: 'CONNECTIVITY_FAILURE', action: 'Check database reachability and network access, then retry.', retryable: true };
  }
  return { code: 'UNKNOWN', action: 'Inspect the failure through a secure diagnostic channel without exposing connection details.', retryable: false };
}

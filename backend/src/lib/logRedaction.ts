import type { IncomingMessage, ServerResponse } from 'node:http';
import { pinoHttp, type HttpLogger } from 'pino-http';
import type { Logger } from 'pino';

/**
 * Request-log redaction (P5). Emailed account links carry one-time tokens
 * (`/verify-email?token=…`), and pino-http logs every request's URL and
 * headers by default. Query values that can hold a secret are replaced
 * before anything is written, and credential headers are dropped. The
 * fragment links (`#token=…`) never reach the server at all.
 */

/** Query parameters whose values must never be logged. */
const SECRET_PARAMS = /^(token|code|invite|invitation|key|password|secret|sig|signature)$/i;
/** Headers that carry credentials or could carry a tokenised URL. */
const DROPPED_HEADERS = new Set(['cookie', 'authorization', 'proxy-authorization', 'x-csrf-token', 'set-cookie']);

export const REDACTED = '[redacted]';

/** "/verify-email?token=abc&x=1" → "/verify-email?token=[redacted]&x=1". Fragments are dropped. */
export function redactUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  const [beforeHash] = url.split('#', 1);
  const q = beforeHash.indexOf('?');
  if (q === -1) return beforeHash;
  const path = beforeHash.slice(0, q);
  const parts = beforeHash
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const name = decodeURIComponentSafe(eq === -1 ? pair : pair.slice(0, eq));
      return SECRET_PARAMS.test(name) ? `${pair.slice(0, eq === -1 ? pair.length : eq)}=${REDACTED}` : pair;
    });
  return `${path}?${parts.join('&')}`;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The request as it may appear in a log line. */
export function redactRequest(req: { id?: unknown; method?: string; url?: string; headers?: Record<string, unknown>; remoteAddress?: string }) {
  const headers: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    if (DROPPED_HEADERS.has(name.toLowerCase())) continue;
    headers[name] = name.toLowerCase() === 'referer' && typeof value === 'string' ? redactUrl(value) : value;
  }
  return { id: req.id, method: req.method, url: redactUrl(req.url), headers, remoteAddress: req.remoteAddress };
}

/** pino-http with the redacting request serializer (app default and server). */
export function createRequestLogger(logger?: Logger): HttpLogger<IncomingMessage, ServerResponse> {
  return pinoHttp({
    ...(logger ? { logger } : {}),
    autoLogging: { ignore: (req) => req.url === '/api/health' },
    serializers: {
      req: (req) => redactRequest(req as Parameters<typeof redactRequest>[0]),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
  });
}

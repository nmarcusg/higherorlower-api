import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

/** A safe, client-facing error. Message is always plain text and non-sensitive. */
export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
  }

  static badRequest(message: string, code = 'BAD_REQUEST'): ApiError {
    return new ApiError(400, code, message);
  }

  static unauthorized(message = 'Authentication required.'): ApiError {
    return new ApiError(401, 'UNAUTHORIZED', message);
  }

  static forbidden(message = 'You are not allowed to perform this action.'): ApiError {
    return new ApiError(403, 'FORBIDDEN', message);
  }

  static notFound(message = 'Resource not found.'): ApiError {
    return new ApiError(404, 'NOT_FOUND', message);
  }

  static conflict(message: string, code = 'CONFLICT'): ApiError {
    return new ApiError(409, code, message);
  }

  static tooManyRequests(message = 'Too many requests.'): ApiError {
    return new ApiError(429, 'RATE_LIMITED', message);
  }

  static internal(message = 'Internal server error.'): ApiError {
    return new ApiError(500, 'INTERNAL_ERROR', message);
  }
}

function requestIdOf(res: Response): string {
  return typeof res.locals.requestId === 'string' ? res.locals.requestId : 'unknown';
}

type ResLocals = { log?: { error?: (obj: unknown, msg?: string) => void; debug?: (obj: unknown, msg?: string) => void } };

function logOf(res: Response): ResLocals['log'] {
  return (res.locals as ResLocals).log;
}

function httpStatusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const candidate = err as { status?: unknown; statusCode?: unknown };
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  if (typeof candidate.status === 'number') return candidate.status;
  return undefined;
}

function typeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const candidate = err as { type?: unknown };
  return typeof candidate.type === 'string' ? candidate.type : undefined;
}

/** 404 handler for unmatched routes. */
export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({
    code: 'NOT_FOUND',
    message: 'Resource not found.',
    requestId: requestIdOf(res),
  });
}

/**
 * Terminal error handler. Returns only `{ code, message, requestId }` and never
 * leaks stack traces, raw database/provider errors, secrets or request bodies.
 */
export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  const requestId = requestIdOf(res);
  const log = logOf(res);

  if (err instanceof ZodError) {
    log?.debug?.({ code: 'VALIDATION_ERROR' }, 'request validation failed');
    res.status(400).json({
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed.',
      requestId,
    });
    return;
  }

  if (err instanceof ApiError) {
    if (err.statusCode >= 500) {
      log?.error?.({ code: err.code, status: err.statusCode }, 'request failed');
    } else {
      log?.debug?.({ code: err.code, status: err.statusCode }, 'request rejected');
    }
    res.status(err.statusCode).json({ code: err.code, message: err.message, requestId });
    return;
  }

  const type = typeOf(err);
  if (type === 'entity.too.large') {
    res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.', requestId });
    return;
  }
  if (type === 'entity.parse.failed' || err instanceof SyntaxError) {
    res.status(400).json({ code: 'BAD_REQUEST', message: 'Malformed request body.', requestId });
    return;
  }

  const status = httpStatusOf(err);
  if (status !== undefined && status >= 400 && status < 500) {
    log?.debug?.({ status }, 'request rejected by middleware');
    res.status(status).json({ code: 'BAD_REQUEST', message: 'Request could not be processed.', requestId });
    return;
  }

  log?.error?.({ code: 'INTERNAL_ERROR' }, 'unhandled error');
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Internal server error.', requestId });
}

import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../lib/ApiError.js';

/** Terminal error handler. Client responses never contain stack traces, secrets,
 *  or patient data; details go to the logger only. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ApiError) {
    res.status(err.status).json({
      error: { code: err.code, message: err.message, details: err.details ?? undefined },
    });
    return;
  }
  // Known express/body-parser shape: JSON body too large or malformed.
  const anyErr = err as { type?: string; status?: number };
  if (anyErr?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' } });
    return;
  }
  if (anyErr?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
    return;
  }
  // The request logger may be absent (unit tests run with logging off) —
  // never let error reporting itself throw.
  try {
    req.log?.error({ err }, 'unhandled error');
  } catch {
    /* logging unavailable */
  }
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
}

/** Wraps async handlers so rejections reach the error handler. */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };
}

import type { NextFunction, Request, Response } from 'express';

/**
 * CSRF guard for cookie-based auth (Increment 4). The session cookie is
 * httpOnly + SameSite=Strict, which already blocks cross-site sending in
 * modern browsers; this adds defense in depth for state-changing requests:
 * when an Origin (or Referer) header is present it must match the Host.
 * Requests without either header (same-origin fetch, curl) pass through —
 * a cross-site browser request always carries an Origin.
 */
export function createSameOriginGuard(options: {
  skip?: (req: Request) => boolean;
} = {}) {
  const skip = options.skip ?? (() => false);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (skip(req)) return next();
    const host = req.headers.host;
    const origin = req.headers.origin;
    const referer = req.headers.referer;

    const mismatched = (value: string | undefined): boolean => {
      if (!value || !host) return false;
      try {
        return new URL(value).host !== host;
      } catch {
        return false;
      }
    };
    if (mismatched(origin) || mismatched(referer)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Cross-origin request rejected' } });
      return;
    }
    next();
  };
}

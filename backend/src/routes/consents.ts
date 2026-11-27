import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import { currentNotice } from '../services/consentService.js';

/**
 * Public: what the sign-up / walk-in consent screens must show and send — the
 * current published notice (SuperAdmin → Consent Notice) and its version.
 * `title`/`body` are null for v1, whose text was never stored in PeekSee.
 */
export function createConsentsRouter(db: Database.Database): Router {
  const router = Router();
  router.get('/notice', (_req, res) => {
    const notice = currentNotice(db);
    res.json({
      version: notice.version,
      seq: notice.seq,
      publishedAt: notice.publishedAt,
      consents: [
        { type: 'care', required: true, withdrawable: false, label: 'Screening and care', ...notice.care },
        { type: 'research', required: false, withdrawable: true, label: 'Use of my eye images for AI research and training', ...notice.research },
      ],
    });
  });
  return router;
}

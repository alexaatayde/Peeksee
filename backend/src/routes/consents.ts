import { Router } from 'express';
import { PRIVACY_NOTICE_VERSION } from '../services/consentService.js';

/** Public: what the sign-up / walk-in consent screens must show and send. */
export function createConsentsRouter(): Router {
  const router = Router();
  router.get('/notice', (_req, res) => {
    res.json({
      version: PRIVACY_NOTICE_VERSION,
      consents: [
        { type: 'care', required: true, withdrawable: false, label: 'Screening and care' },
        { type: 'research', required: false, withdrawable: true, label: 'Use of my eye images for AI research and training' },
      ],
    });
  });
  return router;
}

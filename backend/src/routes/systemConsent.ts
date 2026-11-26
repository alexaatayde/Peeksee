import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { allNotices, currentNotice, publishNotice } from '../services/consentService.js';
import { getJsonSetting, setJsonSetting, setSetting } from '../services/systemSettings.js';

/**
 * SuperAdmin Consent Notice screen (Phase 4).
 *  - GET  /api/system/consent          current notice, every version with agreed counts, the draft
 *  - PUT  /api/system/consent/draft    save work in progress (not shown to patients)
 *  - POST /api/system/consent/publish  append the next version; patients see it at once
 * Publishing never touches consent records: past consents keep the version they agreed to.
 */

const section = z
  .object({
    title: z.string().trim().min(3, 'Enter a title').max(160),
    body: z.string().trim().min(40, 'Write the full notice text (at least 40 characters)').max(20_000),
  })
  .strict();
const noticeSchema = z.object({ care: section, research: section }).strict();

// A draft may be incomplete.
const draftSection = z.object({ title: z.string().max(160), body: z.string().max(20_000) }).strict();
const draftSchema = z.object({ care: draftSection, research: draftSection }).strict();

interface Draft {
  care: { title: string; body: string };
  research: { title: string; body: string };
  savedAt: string;
  savedBy: string;
}

const DRAFT_KEY = 'consent_notice_draft';

export function createSystemConsentRouter(db: Database.Database, config: AppConfig, audit: AuditService): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  function overview() {
    const counts = db
      .prepare(
        `SELECT notice_version AS version, consent_type AS type, count(*) AS n
         FROM consents WHERE decision = 'granted' GROUP BY notice_version, consent_type`,
      )
      .all() as { version: string; type: 'care' | 'research'; n: number }[];
    const agreed = (version: string, type: 'care' | 'research') => counts.find((c) => c.version === version && c.type === type)?.n ?? 0;
    const names = db.prepare(`SELECT full_name FROM users WHERE id = ?`);
    const current = currentNotice(db);
    return {
      current: { ...current, label: `v${current.seq}` },
      nextLabel: `v${current.seq + 1}`,
      versions: allNotices(db).map((n) => ({
        seq: n.seq,
        label: `v${n.seq}`,
        version: n.version,
        publishedAt: n.publishedAt,
        publishedBy: n.publishedBy ? ((names.get(n.publishedBy) as { full_name: string } | undefined)?.full_name ?? null) : null,
        textStored: n.care.body !== null,
        agreed: { care: agreed(n.version, 'care'), research: agreed(n.version, 'research') },
        current: n.seq === current.seq,
      })),
      draft: getJsonSetting<Draft>(db, DRAFT_KEY),
    };
  }

  router.get('/', ...superadminOnly, (_req, res) => {
    res.json(overview());
  });

  router.put('/draft', ...superadminOnly, validate(draftSchema), (req, res) => {
    const body = req.body as z.infer<typeof draftSchema>;
    const draft: Draft = { ...body, savedAt: new Date().toISOString(), savedBy: req.user!.full_name };
    setJsonSetting(db, DRAFT_KEY, draft);
    audit.log({ actorId: req.user!.id, action: 'consent.notice_draft_saved', entityType: 'consent_notice' });
    res.json(overview());
  });

  router.post('/publish', ...superadminOnly, validate(noticeSchema), (req, res) => {
    const text = req.body as z.infer<typeof noticeSchema>;
    const notice = publishNotice(db, text, req.user!.id);
    // The draft has become the published version.
    setSetting(db, DRAFT_KEY, 'null');
    audit.log({
      actorId: req.user!.id,
      action: 'consent.notice_published',
      entityType: 'consent_notice',
      details: { version: notice.version, seq: notice.seq },
    });
    res.status(201).json(overview());
  });

  return router;
}

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';

/**
 * Consent records (migration 011). Two separate consents:
 *  - care:     screening and care — REQUIRED (online sign-up; before screening);
 *  - research: use of images for AI research/training — OPTIONAL, withdrawable.
 * Append-only history; the latest row per (patient/account, type) is current.
 * Notice versions and their text live in consent_notices (migration 018); the
 * SuperAdmin publishes new ones from the Consent Notice screen. New consents
 * must be given to the CURRENT (latest) version; past consents keep theirs.
 */

/** The first notice version (before notices were stored in the database). */
export const PRIVACY_NOTICE_VERSION = '2026-10-30';

export interface ConsentNotice {
  seq: number;
  version: string;
  care: { title: string | null; body: string | null };
  research: { title: string | null; body: string | null };
  publishedAt: string;
  publishedBy: number | null;
}

interface NoticeRow {
  seq: number;
  version: string;
  care_title: string | null;
  care_body: string | null;
  research_title: string | null;
  research_body: string | null;
  published_at: string;
  published_by: number | null;
}

function toNotice(row: NoticeRow): ConsentNotice {
  return {
    seq: row.seq,
    version: row.version,
    care: { title: row.care_title, body: row.care_body },
    research: { title: row.research_title, body: row.research_body },
    publishedAt: row.published_at,
    publishedBy: row.published_by,
  };
}

/** The notice new consents must be given to (the latest published version). */
export function currentNotice(db: Database.Database): ConsentNotice {
  const row = db.prepare(`SELECT * FROM consent_notices ORDER BY seq DESC LIMIT 1`).get() as NoticeRow | undefined;
  // Migration 018 always seeds v1; the fallback only guards a hand-edited database.
  return row
    ? toNotice(row)
    : { seq: 1, version: PRIVACY_NOTICE_VERSION, care: { title: null, body: null }, research: { title: null, body: null }, publishedAt: '', publishedBy: null };
}

export function allNotices(db: Database.Database): ConsentNotice[] {
  return (db.prepare(`SELECT * FROM consent_notices ORDER BY seq DESC`).all() as NoticeRow[]).map(toNotice);
}

export interface NoticeText {
  care: { title: string; body: string };
  research: { title: string; body: string };
}

/** Appends the next version (v2, v3 …). Returns the new notice. */
export function publishNotice(db: Database.Database, text: NoticeText, publishedBy: number): ConsentNotice {
  return db.transaction(() => {
    const seq = currentNotice(db).seq + 1;
    db.prepare(
      `INSERT INTO consent_notices (seq, version, care_title, care_body, research_title, research_body, published_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(seq, `v${seq}`, text.care.title, text.care.body, text.research.title, text.research.body, publishedBy);
    return currentNotice(db);
  })();
}

export type ConsentType = 'care' | 'research';
export type ConsentDecision = 'granted' | 'declined' | 'withdrawn';

export interface ConsentState {
  decision: ConsentDecision | null; // null = never asked / recorded
  noticeVersion: string | null;
  method: 'online' | 'staff_assisted' | null;
  at: string | null;
  uuid: string | null;
}

const MAX_SIGNATURE_BYTES = 200 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** data:image/png;base64,... (or bare base64) → PNG bytes; validated. */
export function parseSignaturePng(value: string): Buffer {
  const b64 = value.replace(/^data:image\/png;base64,/, '');
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length === 0 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new ApiError(400, 'VALIDATION', 'The signature must be a PNG image');
  }
  if (bytes.length > MAX_SIGNATURE_BYTES) throw new ApiError(400, 'VALIDATION', 'The signature image is too large');
  return bytes;
}

export function assertCurrentNotice(db: Database.Database, version: string): void {
  const current = currentNotice(db).version;
  if (version !== current) {
    throw new ApiError(409, 'NOTICE_OUTDATED', `Consent must be given to the current privacy notice (${current}).`);
  }
}

/** Current state for a patient record (including consents given online by its linked account). */
export function consentState(db: Database.Database, patientId: number, type: ConsentType): ConsentState {
  const p = db.prepare(`SELECT user_id FROM patients WHERE id = ?`).get(patientId) as { user_id: number | null } | undefined;
  const row = db
    .prepare(
      `SELECT uuid, decision, notice_version, method, created_at FROM consents
       WHERE consent_type = ? AND (patient_id = ? OR (? IS NOT NULL AND user_id = ?))
       ORDER BY id DESC LIMIT 1`,
    )
    .get(type, patientId, p?.user_id ?? null, p?.user_id ?? null) as
    | { uuid: string; decision: ConsentDecision; notice_version: string; method: 'online' | 'staff_assisted'; created_at: string }
    | undefined;
  return row
    ? { decision: row.decision, noticeVersion: row.notice_version, method: row.method, at: row.created_at, uuid: row.uuid }
    : { decision: null, noticeVersion: null, method: null, at: null, uuid: null };
}

export function consentSummary(db: Database.Database, patientId: number): Record<ConsentType, ConsentState> {
  return { care: consentState(db, patientId, 'care'), research: consentState(db, patientId, 'research') };
}

export function hasCareConsent(db: Database.Database, patientId: number): boolean {
  return consentState(db, patientId, 'care').decision === 'granted';
}

/** Which decisions make sense for each type. */
function assertDecisionAllowed(type: ConsentType, decision: ConsentDecision): void {
  if (type === 'care' && decision === 'withdrawn') {
    // Withdrawing care consent is a clinical/administrative process (records
    // must be kept); not a button. Recording a decline is allowed.
    throw new ApiError(400, 'VALIDATION', 'Care consent cannot be withdrawn here; contact the health center.');
  }
}

export interface RecordConsentInput {
  patientId: number | null;
  userId: number | null;
  type: ConsentType;
  decision: ConsentDecision;
  noticeVersion: string;
  method: 'online' | 'staff_assisted';
  signaturePng?: Buffer | null;
  signedBy?: string | null;
  signerRelationship?: string | null;
  recordedBy?: number | null;
  actorId: number | null;
  /** Staff form submission id (migration 020): one per submission, shared by its rows. */
  requestId?: string | null;
}

export function recordConsent(db: Database.Database, audit: AuditService, input: RecordConsentInput): string {
  assertCurrentNotice(db, input.noticeVersion);
  assertDecisionAllowed(input.type, input.decision);
  if (input.method === 'staff_assisted' && (!input.signaturePng || !input.recordedBy)) {
    throw new ApiError(400, 'VALIDATION', "Staff-assisted consent needs the patient's signature");
  }
  const uuid = randomUUID();
  db.prepare(
    `INSERT INTO consents (uuid, patient_id, user_id, consent_type, decision, notice_version, method, signature_png, signed_by, signer_relationship, recorded_by, request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    uuid,
    input.patientId,
    input.userId,
    input.type,
    input.decision,
    input.noticeVersion,
    input.method,
    input.signaturePng ?? null,
    input.signedBy ?? null,
    input.signerRelationship ?? null,
    input.recordedBy ?? null,
    input.requestId ?? null,
  );
  audit.log({
    actorId: input.actorId,
    action: input.decision === 'withdrawn' ? 'consent.withdrawn' : 'consent.recorded',
    entityType: 'patient',
    entityId: input.patientId ?? undefined,
    details: {
      patientId: input.patientId,
      consentUuid: uuid,
      type: input.type,
      decision: input.decision,
      method: input.method,
      noticeVersion: input.noticeVersion,
    },
  });
  return uuid;
}

/** The only sanctioned source of dataset images (research consent granted, latest decision). */
export function researchEligibleImages(db: Database.Database): {
  image_id: number;
  screening_id: number;
  patient_uuid: string;
  eye: string;
  image_path: string;
}[] {
  return db
    .prepare(`SELECT image_id, screening_id, patient_uuid, eye, image_path FROM research_eligible_images ORDER BY image_id`)
    .all() as { image_id: number; screening_id: number; patient_uuid: string; eye: string; image_path: string }[];
}

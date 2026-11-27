import { get, post } from './api';

/**
 * Consent records (backend services/consentService.ts, migration 011): care
 * (required before screening) and research (optional, withdrawable).
 * Append-only; the latest decision per type is current.
 */
export type ConsentDecision = 'granted' | 'declined' | 'withdrawn';

export interface ConsentState {
  decision: ConsentDecision | null; // null = never recorded
  noticeVersion: string | null;
  method: 'online' | 'staff_assisted' | null;
  at: string | null;
  uuid: string | null;
}

export type ConsentSummary = Record<'care' | 'research', ConsentState>;

export interface ConsentHistoryRow {
  id: string;
  type: 'care' | 'research';
  decision: ConsentDecision;
  noticeVersion: string;
  method: 'online' | 'staff_assisted';
  signedBy: string | null;
  signerRelationship: string | null;
  hasSignature: number;
  recordedBy: string | null;
  at: string;
}

export function getConsents(patientId: string): Promise<{ current: ConsentSummary; history: ConsentHistoryRow[] }> {
  return get(`/api/patients/${patientId}/consents`);
}

export interface AssistedConsentInput {
  /** One per form submission: a resent request records nothing twice. */
  requestId: string;
  noticeVersion: string;
  care?: 'granted' | 'declined';
  research?: ConsentDecision;
  /** PNG data URL from the signature pad (held in memory only). */
  signaturePng: string;
  signedBy?: string;
  signerRelationship?: string;
}

/** POST /api/patients/:id/consents/assisted — all decisions together or none. */
export function recordAssistedConsent(
  patientId: string,
  input: AssistedConsentInput,
): Promise<{ consents: ConsentSummary; replayed: boolean }> {
  return post(`/api/patients/${patientId}/consents/assisted`, input);
}

export const DECISION_LABEL: Record<ConsentDecision, string> = {
  granted: 'Agreed',
  declined: 'Declined',
  withdrawn: 'Withdrawn',
};

/** Signature image (staff only), served from the encrypted database. */
export function signatureUrl(patientId: string, consentId: string): string {
  return `/api/patients/${patientId}/consents/${consentId}/signature`;
}

/**
 * Patient portal (audit H7): withdraw the optional research consent. The
 * server records a new append-only entry, refuses when there is nothing to
 * withdraw (RESEARCH_NOT_GRANTED), and a resent request (same requestId)
 * records nothing twice.
 */
export function withdrawResearchConsent(noticeVersion: string, requestId: string): Promise<{ consents: ConsentSummary; replayed: boolean }> {
  return post('/api/patients/me/consents/research', { decision: 'withdrawn', noticeVersion, requestId });
}

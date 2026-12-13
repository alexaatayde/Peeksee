import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  PROFESSIONAL_TITLES,
  actorOf,
  can,
  capabilitiesOf,
  isUnassignedHealthWorker,
  type Capability,
} from '../src/lib/permissions.js';

const matrix = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/capability-matrix.json'), 'utf8'),
) as Record<string, string[]>;

const SUBJECTS = {
  superadmin: { role: 'superadmin' },
  admin: { role: 'admin' },
  secretary: { role: 'healthworker', subrole: 'secretary' },
  doctor: { role: 'healthworker', subrole: 'doctor' },
  unassignedHealthWorker: { role: 'healthworker', subrole: null },
  patient: { role: 'patient' },
} as const;

describe('permission table (src/lib/permissions.ts)', () => {
  it('grants exactly the approved matrix to every kind of account', () => {
    for (const [name, subject] of Object.entries(SUBJECTS)) {
      expect([...capabilitiesOf(subject)].sort(), name).toEqual([...matrix[name]].sort());
    }
  });

  it('every capability in the fixture exists in the code (no silent renames)', () => {
    const all = new Set(Object.values(matrix).filter(Array.isArray).flat());
    for (const capability of all) expect(CAPABILITIES).toContain(capability);
  });

  it('denies by default: unknown capability, unknown role, missing user', () => {
    expect(can(SUBJECTS.superadmin, 'made.up' as Capability)).toBe(false);
    expect(can({ role: 'janitor' }, 'clinic.access')).toBe(false);
    expect(can(null, 'clinic.access')).toBe(false);
    expect(can(undefined, 'users.manage')).toBe(false);
    expect(actorOf({ role: 'healthworker', subrole: 'nurse' })).toBeNull();
  });

  it('a Health Worker without a subrole has no capability at all', () => {
    for (const capability of CAPABILITIES) expect(can(SUBJECTS.unassignedHealthWorker, capability)).toBe(false);
    expect(isUnassignedHealthWorker(SUBJECTS.unassignedHealthWorker)).toBe(true);
    expect(isUnassignedHealthWorker({ role: 'healthworker' })).toBe(true);
    expect(isUnassignedHealthWorker(SUBJECTS.doctor)).toBe(false);
    expect(isUnassignedHealthWorker(SUBJECTS.admin)).toBe(false);
  });

  it('a subrole only counts on a Health Worker account', () => {
    expect(capabilitiesOf({ role: 'patient', subrole: 'doctor' })).toEqual([]);
    expect(capabilitiesOf({ role: 'admin', subrole: 'secretary' })).toEqual(capabilitiesOf(SUBJECTS.admin));
  });

  it('professional title never changes access (D1)', () => {
    for (const title of PROFESSIONAL_TITLES) {
      // A physician title without a subrole still has nothing.
      expect(capabilitiesOf({ role: 'healthworker', subrole: null, professional_title: title } as never)).toEqual([]);
      // A nurse authorized as clinical operator gets exactly the doctor capabilities.
      expect(capabilitiesOf({ role: 'healthworker', subrole: 'doctor', professional_title: title } as never)).toEqual(
        capabilitiesOf(SUBJECTS.doctor),
      );
    }
  });

  it('separation of duties: no front-desk/clinical overlap beyond shared basics', () => {
    const shared = capabilitiesOf(SUBJECTS.secretary).filter((c) => can(SUBJECTS.doctor, c));
    expect(shared.sort()).toEqual(
      ['appointments.viewConfirmed', 'clinic.access', 'consent.record', 'patients.directory'].sort(),
    );
    for (const c of ['screening.operate', 'screening.view', 'reports.view', 'results.release', 'patients.clinical'] as const) {
      expect(can(SUBJECTS.secretary, c)).toBe(false);
    }
    // P7: marking No-Show is front-desk attendance management, not a Doctor's.
    for (const c of ['patients.register', 'patients.invite', 'appointments.review', 'appointments.manage', 'appointments.book', 'appointments.markNoShow'] as const) {
      expect(can(SUBJECTS.doctor, c)).toBe(false);
    }
    // P8: correcting an erroneous No-Show is Admin / SuperAdmin only.
    expect(can(SUBJECTS.secretary, 'appointments.correctNoShow')).toBe(false);
    expect(can(SUBJECTS.doctor, 'appointments.correctNoShow')).toBe(false);
    expect(can(SUBJECTS.admin, 'appointments.correctNoShow')).toBe(true);
    expect(can(SUBJECTS.secretary, 'activity.own')).toBe(false); // D6
    expect(can(SUBJECTS.doctor, 'users.manage')).toBe(false);
    expect(can(SUBJECTS.admin, 'users.manage')).toBe(false);
  });
});

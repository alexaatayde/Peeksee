import type Database from 'better-sqlite3-multiple-ciphers';

/**
 * Display Patient IDs: "<UNIT_CODE>-P<4 digits>" (e.g. PK01-P0001), used on
 * screens, printouts and PDF filenames. New records get theirs from the
 * patients_assign_identity trigger (migration 010), which reads the unit code
 * from system_settings. This module writes that setting and converts records
 * that still carry a legacy P### code.
 */

export interface DisplayIdChange {
  patientId: number;
  from: string;
  to: string;
}

export interface DisplayIdPlan {
  unitCode: string;
  storedUnitCode: string | null;
  patients: DisplayIdChange[];
  screenings: { screeningId: number; from: string; to: string }[];
}

const LEGACY = /^P(\d+)$/;

export function toDisplayId(unitCode: string, n: number): string {
  return `${unitCode}-P${String(n).padStart(4, '0')}`;
}

/** What applyUnitCode would change, without writing anything. */
export function planDisplayIdConversion(db: Database.Database, unitCode: string): DisplayIdPlan {
  const stored = db.prepare(`SELECT value FROM system_settings WHERE key = 'unit_code'`).get() as { value: string } | undefined;
  const legacy = db
    .prepare(`SELECT id, patient_code FROM patients WHERE patient_code GLOB 'P[0-9]*' ORDER BY id`)
    .all() as { id: number; patient_code: string }[];
  const patients: DisplayIdChange[] = [];
  for (const row of legacy) {
    const m = LEGACY.exec(row.patient_code);
    if (m) patients.push({ patientId: row.id, from: row.patient_code, to: toDisplayId(unitCode, Number(m[1])) });
  }
  const byOld = new Map(patients.map((p) => [p.from, p.to]));
  const screenings = (
    db.prepare(`SELECT id, screening_code FROM screenings WHERE screening_code GLOB 'P[0-9]*_*' ORDER BY id`).all() as {
      id: number;
      screening_code: string;
    }[]
  ).flatMap((s) => {
    const prefix = s.screening_code.slice(0, s.screening_code.indexOf('_'));
    const to = byOld.get(prefix);
    return to ? [{ screeningId: s.id, from: s.screening_code, to: to + s.screening_code.slice(prefix.length) }] : [];
  });
  return { unitCode, storedUnitCode: stored?.value ?? null, patients, screenings };
}

/**
 * Startup step (after migrations): records the unit code and converts legacy
 * P### codes to "<UNIT>-P####" (same number), plus the screening codes that
 * embed them. Refuses to change the unit code once it is set — IDs already
 * printed would no longer match. Idempotent.
 */
export function applyUnitCode(db: Database.Database, unitCode: string): DisplayIdPlan {
  const plan = planDisplayIdConversion(db, unitCode);
  if (plan.storedUnitCode && plan.storedUnitCode !== unitCode) {
    throw new Error(
      `UNIT_CODE is ${unitCode} but this database already issues IDs as ${plan.storedUnitCode}. ` +
        'Display Patient IDs are printed on reports and cannot change — set UNIT_CODE back.',
    );
  }
  if (!plan.storedUnitCode || plan.patients.length > 0 || plan.screenings.length > 0) {
    db.transaction(() => {
      if (!plan.storedUnitCode) {
        db.prepare(`INSERT INTO system_settings (key, value) VALUES ('unit_code', ?)`).run(unitCode);
      }
      const setPatient = db.prepare(`UPDATE patients SET patient_code = ?, updated_at = datetime('now') WHERE id = ?`);
      for (const p of plan.patients) setPatient.run(p.to, p.patientId);
      const setScreening = db.prepare(`UPDATE screenings SET screening_code = ? WHERE id = ?`);
      for (const s of plan.screenings) setScreening.run(s.to, s.screeningId);
      if (plan.patients.length > 0) {
        db.prepare(
          `INSERT INTO audit_logs (actor_id, action, entity_type, details) VALUES (NULL, 'system.patient_ids_converted', 'system', ?)`,
        ).run(JSON.stringify({ unitCode, patients: plan.patients.length, screenings: plan.screenings.length }));
      }
    })();
  }
  return plan;
}

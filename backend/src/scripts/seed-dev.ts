import '../loadEnv.js';
import { loadConfig } from '../config.js';
import { openDatabase, findUserByEmail } from '../db/index.js';
import { hashPassword } from '../lib/argon.js';
import { createAuditService } from '../services/auditService.js';
import { seedSuperAdmin } from '../seed/superadmin.js';

/**
 * DEVELOPMENT-ONLY seed: the single sanctioned place for hard-coded sample
 * accounts. Creates the SuperAdmin (from env) plus one active user per role
 * and the facility list used by the Stitch healthworker sign-up select.
 * Never run in production; it prints what it did.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  if (config.NODE_ENV === 'production') {
    console.error('seed:dev refuses to run with NODE_ENV=production');
    process.exit(1);
  }

  const db = openDatabase(config);
  const audit = createAuditService(db);
  await seedSuperAdmin(db, config, audit);

  const facilities = [
    { code: 'RHU-BATANGAS-02', name: 'RHU Batangas District 2', type: 'rhu' },
    { code: 'RHU-BATANGAS-04', name: 'RHU Batangas District 4', type: 'rhu' },
    { code: 'RHU-LIPA-01', name: 'RHU Lipa City Main', type: 'rhu' },
    { code: 'BHS-BOLBOK-01', name: 'Barangay Health Station Bolbok', type: 'bhs' },
    { code: 'BHS-SANJOSE-03', name: 'Barangay Health Station San Jose', type: 'bhs' },
  ];
  const insertFacility = db.prepare(
    'INSERT OR IGNORE INTO facilities (code, name, type) VALUES (@code, @name, @type)',
  );
  for (const f of facilities) insertFacility.run(f);

  // Synthetic accounts only. Health Workers get an explicit clinic role here
  // (development fixtures); real accounts are assigned by a SuperAdmin.
  const seedUsers: {
    env: readonly [string, string];
    role: string;
    fullName: string;
    facilityCode: string | null;
    subrole?: 'secretary' | 'doctor';
    professionalTitle?: string;
  }[] = [
    {
      env: ['SEED_ADMIN_EMAIL', 'SEED_ADMIN_PASSWORD'],
      role: 'admin',
      fullName: 'Dev Administrator',
      facilityCode: 'RHU-LIPA-01',
    },
    {
      // A trained nurse authorized as a clinical operator (decision D1).
      env: ['SEED_HEALTHWORKER_EMAIL', 'SEED_HEALTHWORKER_PASSWORD'],
      role: 'healthworker',
      fullName: 'Jean Grey, RN',
      facilityCode: 'RHU-LIPA-01',
      subrole: 'doctor',
      professionalTitle: 'nurse',
    },
    {
      env: ['SEED_SECRETARY_EMAIL', 'SEED_SECRETARY_PASSWORD'],
      role: 'healthworker',
      fullName: 'Pepper Potts',
      facilityCode: 'RHU-LIPA-01',
      subrole: 'secretary',
      professionalTitle: 'administrative_staff',
    },
    {
      env: ['SEED_DOCTOR_EMAIL', 'SEED_DOCTOR_PASSWORD'],
      role: 'healthworker',
      fullName: 'Dr. Stephen Strange',
      facilityCode: 'RHU-LIPA-01',
      subrole: 'doctor',
      professionalTitle: 'ophthalmologist',
    },
    {
      env: ['SEED_PATIENT_EMAIL', 'SEED_PATIENT_PASSWORD'],
      role: 'patient',
      fullName: 'Dev Patient',
      facilityCode: null,
    },
  ];

  for (const s of seedUsers) {
    const [emailEnv, passwordEnv] = s.env;
    const email = process.env[emailEnv];
    const password = process.env[passwordEnv];
    if (!email || !password) continue;
    const existing = findUserByEmail(db, email);
    if (existing) {
      // Never reassigns an existing account: that is a SuperAdmin decision.
      if (existing.role === 'healthworker' && !existing.subrole) {
        console.log(`${email} exists without a clinic role: assign one in SuperAdmin → Users`);
      }
      continue;
    }

    const passwordHash = await hashPassword(password);
    const facilityId = s.facilityCode
      ? (db.prepare('SELECT id FROM facilities WHERE code = ?').get(s.facilityCode) as { id: number } | undefined)?.id ?? null
      : null;
    const result = db
      .prepare(
        `INSERT INTO users (email, password_hash, full_name, role, status, facility_id, email_verified, email_verified_at,
                            subrole, professional_title, subrole_assigned_at)
         VALUES (?, ?, ?, ?, 'active', ?, 1, datetime('now'), ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END)`,
      )
      .run(email, passwordHash, s.fullName, s.role, facilityId, s.subrole ?? null, s.professionalTitle ?? null, s.subrole ?? null);
    const id = Number(result.lastInsertRowid);
    if (s.subrole) {
      audit.log({
        actorId: null,
        action: 'user.clinic_role_assigned',
        entityType: 'user',
        entityId: id,
        details: { from: null, to: s.subrole, professionalTitle: s.professionalTitle ?? null, authorizationNote: 'Development seed (synthetic account)' },
      });
    }
    console.log(`seeded ${s.role}${s.subrole ? ` (${s.subrole})` : ''}: ${email} (id ${id})`);
  }

  // Sample patients (verified) so the Phase 2 dashboard/patients screens have
  // data to show. Development only — patient data lives in seed scripts ONLY.
  const patients = [
    { fullName: 'Anthony Edward Stark', dob: '1970-05-29', gender: 'male', email: 'tony.stark@example.com' },
    { fullName: 'Peter Parker', dob: '2001-08-10', gender: 'male', email: 'peter.parker@example.com' },
    { fullName: 'Wanda Maximoff', dob: '1989-02-10', gender: 'female', email: 'wanda.maximoff@example.com' },
    { fullName: 'Bruce Banner', dob: '1969-12-18', gender: 'male', email: 'bruce.banner@example.com' },
    { fullName: 'Natasha Romanoff', dob: '1984-12-03', gender: 'female', email: 'natasha.romanoff@example.com' },
    { fullName: 'Harry Osborn', dob: '1995-04-09', gender: 'male', email: 'harry.osborn@example.com' },
  ];
  // Per-sample check (name + DOB, not email: the linked sample's email is
  // rewritten below), so self-signup rows in the table don't block seeding.
  const findSample = db.prepare(`SELECT id FROM patients WHERE full_name = ? AND dob = ?`);
  const insertPatient = db.prepare(
    `INSERT INTO patients (full_name, dob, gender, email, status) VALUES (?, ?, ?, ?, 'pending')`,
  );
  let seededPatients = 0;
  for (const p of patients) {
    if (findSample.get(p.fullName, p.dob)) continue;
    // The Patient ID is assigned automatically on insert (migration 008).
    insertPatient.run(p.fullName, p.dob, p.gender, p.email);
    seededPatients++;
  }
  if (seededPatients > 0) console.log(`seeded ${seededPatients} sample patients`);

  // Link the seeded patient account (SEED_PATIENT_EMAIL, patient@peeksee.local)
  // to sample patient Peter Parker so the patient portal's own-record page has data to
  // show. Idempotent (works for pre-existing dev DBs too), development only.
  // The sample history is screening-free: the registration snapshot + contact
  // fields only, no screening rows.
  const patientEmail = process.env.SEED_PATIENT_EMAIL;
  if (!patientEmail) {
    console.log('patient link skipped (SEED_PATIENT_EMAIL is not set)');
  } else {
    const patientUser = findUserByEmail(db, patientEmail);
    if (!patientUser) {
      console.log('patient link skipped (no seeded patient account)');
    } else {
      // The record already linked to this account, else the "Peter Parker"
      // sample (found by name + DOB: its code depends on what else is in the DB).
      const p2 = (db
        .prepare(`SELECT * FROM patients WHERE user_id = ? AND deleted_at IS NULL`)
        .get(patientUser.id) ??
        db
          .prepare(`SELECT * FROM patients WHERE full_name = ? AND dob = ? AND deleted_at IS NULL`)
          .get('Peter Parker', '2001-08-10')) as
        | { id: number; dob: string; gender: string; patient_code: string | null }
        | undefined;
      if (!p2) {
        console.log('patient link skipped (no sample patient to link in this database)');
      } else {
        db.prepare(`UPDATE users SET patient_id = ? WHERE id = ?`).run(p2.id, patientUser.id);
        db.prepare(
          `UPDATE patients
           SET user_id = ?, email = ?, phone = ?, address = ?, verified_at = COALESCE(verified_at, datetime('now')),
               updated_at = datetime('now')
           WHERE id = ?`,
        ).run(patientUser.id, patientEmail, '0917 555 0101', '123 Maple Street, Lipa City', p2.id);
        // Screening-free history: the self-registration snapshot the portal
        // record is built from (no screening rows are seeded).
        db.prepare(
          `INSERT OR IGNORE INTO patient_registrations (user_id, dob, gender, address) VALUES (?, ?, ?, ?)`,
        ).run(patientUser.id, p2.dob, p2.gender, '123 Maple Street, Lipa City');
        console.log(`linked seeded patient account ${patientEmail} -> ${p2.patient_code}`);
      }
    }
  }

  const superadminEmail = process.env.SUPERADMIN_EMAIL;
  console.log(`superadmin ensured: ${superadminEmail}`);
  console.log('facilities ensured:', facilities.map((f) => f.code).join(', '));
  db.close();
}

main().catch((err) => {
  console.error(`seed:dev failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

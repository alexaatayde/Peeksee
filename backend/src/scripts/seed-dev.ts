import 'dotenv/config';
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

  const seedUsers = [
    {
      env: ['SEED_ADMIN_EMAIL', 'SEED_ADMIN_PASSWORD'] as const,
      role: 'admin',
      fullName: 'Dev Administrator',
      facilityCode: 'RHU-LIPA-01',
    },
    {
      env: ['SEED_HEALTHWORKER_EMAIL', 'SEED_HEALTHWORKER_PASSWORD'] as const,
      role: 'healthworker',
      fullName: 'Jean Grey, RN',
      facilityCode: 'RHU-LIPA-01',
    },
    {
      env: ['SEED_PATIENT_EMAIL', 'SEED_PATIENT_PASSWORD'] as const,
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
    if (findUserByEmail(db, email)) continue;

    const passwordHash = await hashPassword(password);
    const facilityId = s.facilityCode
      ? (db.prepare('SELECT id FROM facilities WHERE code = ?').get(s.facilityCode) as { id: number } | undefined)?.id ?? null
      : null;
    const result = db
      .prepare(
        `INSERT INTO users (email, password_hash, full_name, role, status, facility_id)
         VALUES (?, ?, ?, ?, 'active', ?)`,
      )
      .run(email, passwordHash, s.fullName, s.role, facilityId);
    console.log(`seeded ${s.role}: ${email} (id ${Number(result.lastInsertRowid)})`);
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
  const exists = db.prepare(`SELECT 1 FROM patients LIMIT 1`).get();
  if (!exists) {
    const insertPatient = db.prepare(
      `INSERT INTO patients (full_name, dob, gender, email, status) VALUES (?, ?, ?, ?, 'pending')`,
    );
    const issueCode = db.prepare(`UPDATE patients SET patient_code = ?, status = 'active', verified_at = datetime('now') WHERE id = ?`);
    for (const p of patients) {
      const r = insertPatient.run(p.fullName, p.dob, p.gender, p.email);
      const id = Number(r.lastInsertRowid);
      issueCode.run(`P${String(id).padStart(3, '0')}`, id);
    }
    console.log(`seeded ${patients.length} sample patients`);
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

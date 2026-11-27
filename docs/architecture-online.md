# PeekSee online Patient portal — architecture proposal

**Status: proposal, no code.** Decision so far (2026-10-30): patients use an **online** Patient
portal (Option 2 in `pi-https.md`). This document compares two ways to build it and recommends one.

**Recommendation: A (hybrid).** The Pi keeps running the health center fully offline and syncs only
what patients need (released results, appointments) with a small online server. Nothing found argues
strongly against your preference. The main cost of A is sync, and it stays manageable because every
piece of data has exactly one owner (see [A.4](#a4-sync-and-conflict-handling)). B would only win if
every site had reliable internet, which rural RHUs don't.

---

## Where things stand today

- One Pi per health center runs everything: Express backend, encrypted SQLite (SQLCipher), the
  vision sidecar, the staff UI **and** the Patient portal (same server, `/patient/*`).
- Staff work offline on the Pi's network. Patients can only reach the Pi on its hotspot.
- Already in place that the online design builds on:
  - the results release workflow (`pending_review` → `released`, enforced server-side);
  - in-person account linking (staff confirm identity, `POST /api/patients/:id/link-account`);
  - email reassignment;
  - the offline-safe email outbox;
  - append-only audit logs;
  - automatic Patient IDs;
  - a one-time **pairing token** printed as a QR code on the patient sheet (created, never redeemed yet).

---

## Option A — Hybrid: offline Pi + online portal server (recommended)

### A.1 Data flow

```
                HEALTH CENTER (offline-capable)                     │              INTERNET
                                                                    │
 staff tablets ──HTTPS (local CA)──▶  Pi: Express + SQLCipher       │
 kiosk                                 + sidecar + staff UI         │
                                       │                            │
                                       │ sync agent (outbound only, │   ┌─────────────────────────┐
                                       │ when online)               │   │ Portal server           │
                                       ├── push: released results ──┼──▶│  API + DB + PDF storage │◀── patients' phones
                                       │   + patient sheet PDFs,    │   │  + email sender         │    (public HTTPS,
                                       │   link confirmations,      │   │  + Patient portal UI    │     Let's Encrypt)
                                       │   appointment decisions    │   └─────────────────────────┘
                                       ◀── pull: new bookings,      │
                                           cancellations, link codes│
```

- **Outbound only:** the Pi always connects out to the server; nothing on the internet connects in
  to the Pi.
- **Results reach patients only after release:** staff release on the Pi, and the result goes up on
  the next sync.

### A.2 What lives where

| Data | Owner (source of truth) | Copy on the other side |
|---|---|---|
| Patient clinical record (demographics, Patient ID) | **Pi** | Server: name, Patient ID, DOB for display only |
| Screenings, captures (fundus images), AI results, provider chart | **Pi** | **None.** Images and full results never leave the Pi. |
| Released result summary + patient information sheet PDF | **Pi** (creates them on release) | Server: read-only copy shown to the patient |
| Patient accounts (email, password, email verification, sessions) | **Server** | Pi: only the link (cloud account id) after the in-person check |
| Account ↔ record link (identity confirmed by staff) | **Pi** (staff confirm in person) | Server: link flag, so the portal shows results |
| Appointments: requests, cancellations by patients | **Server** | Pi: the unit's upcoming bookings |
| Appointments: approve / decline / complete by staff | **Pi** | Server: status mirror |
| Staff accounts, roles, sessions | **Pi** | None (staff never log in online) |
| Audit logs | Each side keeps its own | Server logs patient access; Pi logs clinical actions |

### A.3 Auth across both

- **Staff:** unchanged, local accounts on the Pi (existing JWT cookie, roles, route guards). They
  work with no internet.
- **Patients:** online accounts on the server only (sign-up, email verification, sessions, password
  reset). The Pi stops serving the Patient portal, which also shrinks its attack surface.
- **Pi ↔ server (machine auth):** each Pi gets its own device credential at setup: preferably a
  client TLS certificate (mTLS), or an API key with request signing. It is scoped to that unit:
  push its own releases, pull its own bookings. It's revocable if a device is lost.
- **Linking an online account in person (replaces "link by email"):** the patient shows a short
  **link code** or QR from the portal (single-use, ~15 min, created by the server). Staff scan or
  type it on the Pi after checking ID. The Pi records the link and the cloud account id, and pushes
  the confirmation. The Pi never needs a list of all online accounts. The existing patient-sheet
  pairing token covers the reverse direction (printed QR → claim results online).
  *Implemented on the Pi (step 7):* `POST /api/patients/me/link-code` (patient) returns an 8-character
  code `XXXX-XXXX` (no I/L/O/U; typed input is normalised), 15-minute lifetime, single use, a new
  code replaces the old one, only a SHA-256 hash is stored (migration 012), the code is never logged.
  Staff send `{ code }` to `POST /api/patients/:uuid/link-account`; invalid/expired/used codes get one
  generic error and each staff member gets 10 wrong tries per 15 minutes. Linking by email is removed.
  Until the portal server exists, codes are issued by the Pi itself; when it does, issuance moves to
  the server and the Pi redeems codes it receives through sync.

### A.4 Sync and conflict handling

**One owner per piece of data** (table above) means two sides almost never edit the same thing.
Mechanics:

- **Pi → server: a sync outbox,** the same pattern as the email outbox (and as offline-tolerant).
  - Every event is a row with a UUID: `result_released`, `result_corrected`,
    `account_link_confirmed`, `appointment_decided`.
  - A worker pushes rows in order when online, with backoff. No-network failures don't count as
    attempts.
  - The server applies each UUID once (idempotent), so retries are safe.
- **Server → Pi: cursor-based pull,** e.g. `GET /sync/units/:unit/changes?since=<cursor>`, for
  bookings, cancellations and link-code redemptions. The Pi stores the last cursor.
- **Conflicts:**
  - *Appointments* are the only shared item. Each has a version number, and changes go through a
    small state machine (pending → confirmed / declined → completed; cancelled from pending or
    confirmed).
  - If a patient cancels online while staff confirm offline, the server applies whichever
    transition is valid against the current version and returns the result. The Pi then shows a
    conflict marker (the existing `ConflictChip`) for staff to review.
  - Nothing is silently overwritten.
  - *Results* are only ever written by the Pi, so they don't conflict. A **post-release correction
    (_v1 → _v2)** becomes a `result_corrected` event that carries the new version. The server keeps
    all versions, shows the latest, and can tell the patient. This is the plug-in point already
    flagged in the release and regenerate routes.
- **Clocks:** the Pi has no network time while offline. Events carry the Pi's timestamp *and* the
  server records its own receipt time. Fit the Pi's RTC battery so its clock (and TLS validation) is
  right when it reconnects.
- **Patient identity (decided 2026-10-30):** each record has a **UUID**, unique and immutable. It is
  the ONLY patient identifier used across systems: sync events, APIs, the online portal and URLs.
  The integer row key stays inside each Pi. People see the **display ID** `<UNIT_CODE>-P####`
  (e.g. `PK01-P0001`) on screens, printouts and PDF filenames, which is also unique across units.

### A.5 Hosting options and rough cost (small scale, ~1–10 units, a few thousand patients)

Approximate monthly prices (USD, 2026); confirm before ordering.

| Option | What | Rough cost |
|---|---|---|
| **Small cloud VM + managed DB** (e.g. AWS Lightsail / DigitalOcean, Singapore region) | 1 small VM (API + portal), managed PostgreSQL, object storage for PDFs, backups | ~$30–70 / month |
| **Philippine data center / local hosting provider** | Same stack on a PH-hosted VM; simplest answer to data-residency questions | ~$40–100 / month, varies |
| **Government cloud (if run by an LGU/DOH)** | Hosted under the agency's arrangements | Depends on agency |
| Extras | Domain (`.ph` ~ $35–60 / year), transactional email (e.g. Amazon SES ~ $0.10 per 1,000; Postmark ~ $15 / month), uptime monitoring (free tier) | ~$5–20 / month |

**Plan (2026-10-30): host in Singapore** (e.g. AWS Lightsail or DigitalOcean, Singapore region),
unless the partner health unit requires hosting in the Philippines (to be confirmed). Hosting outside the Philippines (e.g. Singapore) is allowed under RA 10173 but adds cross-border
accountability (see the checklist). A PH-hosted option avoids that question.

### A.6 What changes in the current code (for A)

| Area | Change |
|---|---|
| New: portal server | API for patient accounts, results (read-only), appointments, link codes, device sync. The existing Patient portal React app (`pages/patient/*`) moves there and points at this API. |
| Pi: sync agent | New `sync_outbox` table + worker (modelled on the email outbox); cursor pull for appointments; device credential config (`SYNC_URL`, cert/key). |
| Pi: release route | Enqueue `result_released` (summary + patient sheet PDF) on release; regenerate after release → `result_corrected`. |
| Pi: linking | Link by **portal link code** (store `cloud_account_id` on the record) instead of by email; keep the in-person ID check and audit. |
| Pi: identity | ✅ Done: patient UUID (only cross-system id) + display ID `UNIT-P####` (migration 010). |
| Pi: patient endpoints | `/patient/*` UI, patient sign-up/sign-in and patient email move to the server; the Pi becomes staff-only. Release gates stay as defence in depth. |
| Pi: appointments | Staff Appointments screen reads synced bookings (fills the "not yet available" state and the right-rail queue). |
| Email | Patient emails are sent by the server; the Pi's outbox remains for any staff notifications. |
| HTTPS | Portal: public domain + Let's Encrypt. Pi: local CA for staff devices (`pi-https.md`). |

---

## Option B — Fully online: one hosted backend, the Pi as a capture client

### B.1 Data flow

```
 staff tablets ──HTTPS──▶  Hosted backend (API + DB + storage + inference?) ◀──HTTPS── patients
                                   ▲
 Pi (camera, LEDs, maybe sidecar) ─┘  uploads captures / results for each session
```

### B.2 What lives where

Everything lives on the server: patients, screenings, images, results, reports, accounts,
appointments and audit. The Pi keeps only in-flight captures, plus a queue if the upload fails.

### B.3 Sync and conflicts

There's no data sync, but **staff can't register, screen or review without internet.** Making B
work offline means adding a local store and queue on the Pi, which is Option A's sync with more data
(images) going over a weak link.

### B.4 Auth

One system: staff and patients both log in online. The Pi uses a device credential to upload.

### B.5 Hosting and cost

Larger: image storage, possibly GPU/CPU inference in the cloud, and higher uptime needs. Roughly
**$80–250+ / month**, plus upload bandwidth from each site.

### B.6 Code changes

Large:
- split the camera, LED and sidecar layer into a capture client;
- move all of the backend online;
- redo offline support;
- add image upload with retries;
- handle inference latency over the network;
- rework the timing measurements (the 150 s target would include upload time).

---

## A vs B at a glance

| | A — Hybrid (recommended) | B — Fully online |
|---|---|---|
| Works with no internet at the health center | **Yes** (as today) | No (screening stops) |
| Patients see results from home | Yes, after the Pi's next sync | Yes, immediately |
| Health data online | Released summaries + patient sheet only | Everything, including images |
| New engineering | Portal server + sync agent | Rebuild as a hosted system + capture client |
| Running cost | Low (~$30–100 / month) | Higher (~$80–250+ / month) |
| Main risk | Sync correctness (kept small by single ownership) | Connectivity at rural sites; larger breach impact |

---

## Data Privacy Act (RA 10173) checklist

Health information is **sensitive personal information** under RA 10173 (Sec. 3(l)), with stricter
processing rules (Sec. 13). Status column: ✅ in place · 🟡 partial · ⬜ to do. Have this reviewed by
the Data Protection Officer or counsel; it isn't legal advice.

| Area | Requirement | Status / plan |
|---|---|---|
| **Governance** | *Placeholder (out of scope for now):* appoint a Data Protection Officer; register the processing system with the National Privacy Commission (NPC) where its registration thresholds apply; run a Privacy Impact Assessment before go-live. | ⬜ placeholder |
| **Consent & lawful basis** | Lawful basis for health data (medical treatment / consent). Written or electronic consent at registration: walk-in (paper or tablet) and online sign-up (checkbox + privacy notice). **Separate consent** for the online portal and email. Guardian consent for minors. | 🟡 Backend done: append-only `consents` (care required, research optional/withdrawable), notice version + time + method, staff-assisted signature stored with the record (encrypted DB), `research_eligible_images` is the only dataset source. Consent UI + notice text: redesign. |
| **Transparency** | Privacy notice at the health center and in the portal: what is collected, why, who sees it, retention, rights, DPO contact. | ⬜ |
| **Data minimisation** | Only released summaries + the patient sheet go online; fundus images and full AI output stay on the Pi (Option A). | 🟡 Design (A.2) |
| **Encryption in transit** | TLS everywhere: public certificate for the portal, local CA on the Pi, TLS + device credential for Pi ↔ server. | 🟡 Plan in `pi-https.md`; not implemented |
| **Encryption at rest** | Pi database: SQLCipher ✅. Captured images, derived images (processed, Grad-CAM) and report PDFs: AES-256-GCM per file, key derived from `DB_KEY` ✅; the vision sidecar keeps nothing on disk ✅. Server: encrypted DB + storage, managed keys. Keep the Pi's `DB_KEY` off the device where possible (today it sits in the env file on the same disk). | 🟡 (files ✅; key on the same disk) |
| **Access control** | Role-based access ✅ (route guards, server-side checks). Patients see only their own released results, after an in-person account link ✅. Portal admin access to the server limited and MFA-protected. | 🟡 |
| **Access logs** | Append-only audit on the Pi ✅ (release, link, email reassignment, record views, exports). Server must log patient views/downloads and admin access; review logs periodically. | 🟡 |
| **Retention & disposal** | Set retention periods (clinical records per DOH rules; accounts; logs; backups) and implement deletion/anonymisation jobs, including on the server copy. | ⬜ |
| **Data subject rights** | Access (portal ✅), correction (staff edit, email reassignment ✅), objection/withdrawal of consent (close the portal account; clinical record kept as required), portability (PDF download ✅). | 🟡 |
| **Outsourcing / cross-border** | **Data processing agreement (DPA) with the hosting provider** (planned: Singapore) and the email provider; they are Personal Information Processors. **Privacy notice must state the cross-border transfer** (data stored in Singapore, why, and the safeguards). The controller stays accountable for data hosted abroad. If the partner requires local hosting, this becomes a PH-hosting DPA and the cross-border notice is dropped. | ⬜ DPA with host · ⬜ cross-border wording in the privacy notice |
| **Breach handling** | Incident response plan and breach register. Notify the NPC and affected patients **within 72 hours** of knowledge of a breach involving sensitive personal information likely to cause real risk of serious harm (NPC Circular 16-03; check for later amendments). Lost or stolen Pi procedure: revoke its device credential, rotate keys. | ⬜ |
| **Security of the device** | Physical security of the Pi; disable unused services; `NODE_ENV=production` and no `backend/.env` ✅; updates; backups encrypted and the key stored separately. | 🟡 |

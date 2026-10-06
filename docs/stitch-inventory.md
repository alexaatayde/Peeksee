# Stitch Inventory — PeekSee

Phase 0 deliverable. Source of truth: `docs/stitch/`. This document accounts for every file in the
Stitch export and maps each screen to a PeekSee screen and a build phase. The UI must be recreated
1:1 from these pages; no redesign.

> Legend: `[P0]`–`[P6]` = build phase assigned (defined at the bottom). **Public** = no login.
> **HW** = healthworker, **Admin** = RHU administrator, **Patient** = patient phone PWA.

---

## 1. File accounting

`docs/stitch/` contains 3 subfolders, 16 `code.html` pages, 16 `screen.png`, and 3 identical
`DESIGN.md` files (same md5 `8d1261a3…`; content reproduced once in §2).

| # | Subfolder | Page | Files | Screenshot |
|---|-----------|------|-------|------------|
| 1 | `landing page/` | Landing / portal selection | code.html + DESIGN.md | OK |
| 2 | `signIn_signUp/signIn_signUp/` | Admin portal sign-in | code.html | OK |
| 3 | " | Admin portal sign-up | code.html | OK |
| 4 | " | Healthworker portal sign-in | code.html | OK |
| 5 | " | Healthworker portal sign-up | code.html | OK |
| 6 | " | Patient portal sign-in | code.html | OK |
| 7 | " | Patient portal sign-up | code.html | OK |
| 8 | `Peeksee_ Screens/` | Clinical dashboard | code.html | OK |
| 9 | " | Patient reports (list) | code.html | OK |
| 10 | " | Patient reports modal (report detail + PDF preview) | code.html | **broken** (`<FIFE Image failed to fetch>`) |
| 11 | " | Appointments (list) | code.html | OK |
| 12 | " | Appointments reschedule modal (appointment detail) | code.html | OK |
| 13 | " | Appointments reschedule calendar modal (booking) | code.html | **broken** |
| 14 | " | Activity logs (page + filter) | code.html | **broken** |
| 15 | " | Settings — Session / Device | code.html | OK |
| 16 | " | Settings — Account & Profile | code.html | OK |
| 17 | " | Patient eye-scan session capture modal | code.html | **broken** |

4 screenshots are Stitch placeholders containing the text `<FIFE Image failed to fetch>` — the
pages they belong to are still fully specified by their HTML; nothing is missing.

---

## 2. Design system ("Clinical Clarity & Optical Precision")

From `DESIGN.md` (identical in all 3 subfolders). Note: the DESIGN.md frontmatter (Material-3-like
tokens) and the DESIGN.md prose (azure `#0284C7` / emerald `#10B981` / cyan `#0EA5E9`) describe an
*idealized* system. The actual pages implement a slightly different, concrete palette — treat the
**pages as authoritative**, the DESIGN.md as intent.

### 2.1 Typography

- App pages: **Plus Jakarta Sans** (300–800) is forced globally via
  `* { font-family: 'Plus Jakarta Sans', … !important }`.
- Auth pages: **Inter** (400–700).
- DESIGN.md scale (used by auth pages as Tailwind fontSize tokens): display-lg 32/40·600,
  headline-lg 24/32·600, headline-md 20/28·600, headline-sm 16/24·600, body-lg 15/22·400,
  body-md 13/18·400, body-sm 12/16·400, label-lg 14/20·500, label-md 12/16·500, label-sm 11/14·600.
- Design rules from DESIGN.md: tabular figures (`tnum`) for patient IDs, dates, time logs,
  metrics; micro-labels uppercase with `+0.04em` tracking; `display-lg` metrics `-0.02em`.

### 2.2 Colors (as actually used)

Landing page (`tailwind.config` on that page):

| Token | Hex |
|---|---|
| brand-50 / 100 / 200 | `#eff6ff` / `#e3effa` / `#d4e7f8` |
| brand-500 | `#0284c7` |
| brand-600 | `#185699` |
| brand-700 / 800 / 900 | `#154c84` / `#0e3358` / `#09213a` |
| page bg | `#f8fafc` (slate-50) |

Auth pages (signIn_signUp, Material-3 tokens): primary `#185699`, primary-dark `#0e437c`,
primary-fixed `#cce5ff`, background/surface `#f8f9ff`, on-surface `#0b1c30`,
surface-container-lowest `#ffffff`, outline-variant `#bfc7d2`, error `#ba1a1a`,
error-container `#ffdad6`, secondary `#006c49`, tertiary `#00628d`, radius DEFAULT 0.25rem.

Main app pages (Peeksee_ Screens dashboard/reports/appointments/modals):

| Token | Hex | Usage |
|---|---|---|
| brand-50 / 100 | `#F0F7FF` / `#E0EFFF` | hover tints |
| brand-500 / 600 / 700 | `#0284C7` / `#0369A1` / `#075985` | accents, links |
| **primary action (hard-coded everywhere)** | **`#185699`**, hover `#154C84`, border `#0e437c`-ish | buttons, active nav, pagination, selected day |
| surface.base / canvas | `#F4F6F9` (declared) but pages render `#EDF3F9` | workspace background |
| surface.card | `#FFFFFF` | cards, sidebar, top bar |
| surface.border | `#E8ECF2` | hairlines |
| text-primary / secondary | `#0F172A`-family slate (`text-slate-800/900`) / `#64748B` (`slate-500/600`) | text |
| success | emerald-50 `#ECFDF5` bg, emerald-700 `#047857`/`#059669` text, emerald-500 dot | Completed / Normal |
| warning | amber-50 bg, amber-800 text, amber-500 pulsing dot | Pending / Pending Review |
| critical | rose-50 bg, rose-700 text, rose-500 | Referral Needed, Retake |
| info | sky-50/100 bg, sky-700/800 text | In Queue, Confirmed, tags |

Settings pages use a `brand` config: 50 `#f0f7ff`, 100 `#e0effe`, 500 `#0284c7`,
700 `#185699`, 800 `#13467d`, 900 `#0f3661`, canvas `#edf3f9` — same spirit, Font Awesome icons.

### 2.3 Elevation / radii / spacing

- Card: white, `rounded-2xl` (16px), border `slate-200/80`, `shadow-sm` or `soft-card`
  (`0 8px 24px -4px rgba(27,46,94,0.06), 0 2px 6px -1px rgba(27,46,94,0.04)`).
- Also declared: `soft-hover`, `soft-clay` (neumorphic 6px duo), `inset-tactile`.
- Inputs: `rounded-xl` (12px) recessed wells `bg-slate-50` inset shadow, focus
  `ring-sky-500/20 border-sky-500`. Auth inputs are pill-shaped `rounded-full` with floating labels.
- Pills/badges: `rounded-full`. Buttons: primary `rounded-full` in auth/rail; `rounded-xl`/`rounded-lg` in tables.
- Modal: overlay `bg-slate-900/40` (or `/50`) + `backdrop-blur-sm`, panel `rounded-2xl shadow-2xl`.
- Radii scale (auth config): DEFAULT 0.25rem, lg 0.5rem, xl 0.75rem, 2xl 1rem, full.
- Spacing: gutter/margin 1.25–1.5rem, space-md 0.875rem, space-lg 1.25rem.

### 2.4 Icons

- Main app: inline SVG (Heroicons-outline paths), 16–24px, `stroke=currentColor`.
- Auth pages: **Material Symbols Outlined** font (`visibility`, `arrow_back`, `arrow_forward`,
  `pending_actions`, `check_circle`, `shield`, `verified`, `person`).
- Settings pages: **Font Awesome 6.5.1** (bell, circle-question, user, mobile-screen-button).
- Icons needed offline → must be vendored (see §7 assets).

---

## 3. Shared layout & navigation

### 3.1 Marketing/auth chrome (landing + signIn_signUp)

- Sticky header: logo left, "…/ {Portal} Portal" breadcrumb, right: `Back to Portal Selection`
  (arrow_back icon) on auth pages; `Access Portals` pill on landing.
- Centered single card (max-w 440px sign-in, 500px patient sign-up) on `#f8f9ff` background,
  `tactile-card` shadow, footer `© 2024 Peeksee. All rights reserved.` (landing says © 2026 —
  reconcile to one year in implementation).
- Auth pages are exported at a fixed 1280×1024 canvas; must be made fluid/responsive.

### 3.2 Application shell (all `Peeksee_ Screens` pages)

```
┌──────────┬─────────────────────────────────────────┬──────────────┐
│ Sidebar  │ Top bar (64px): breadcrumb · ⌘K search   │ Right rail   │
│ 224px    │ (dashboard only) · notifications(5) ·    │ 224px:       │
│ Logo     │ help                                    │ healthworker │
│ "Peeksee ├─────────────────────────────────────────┤ profile,     │
│ EYE AI"  │                                         │ Appointments │
│          │  Content canvas (#EDF3F9, p-6/8)        │ count, cards │
│ Nav:     │  - page-specific cards/tables           │ Decline/     │
│ Dashboard│                                         │ Confirm,     │
│ Patient  │                                         │ Add Walk-in, │
│ Reports  │                                         │ View Schedule│
│ Appoint- ├─────────────────────────────────────────┤              │
│ ments    │                                         │              │
│ Activity │                                         │              │
│ Logs     │                                         │              │
│ Settings │                                         │              │
│ ──────── │                                         │              │
│ User     │                                         │              │
│ profile  │                                         │              │
│ Logout   │                                         │              │
└──────────┴─────────────────────────────────────────┴──────────────┘
```

- **Sidebar**: eye-mark logo (SVG in sky-600→cyan-400 gradient tile) + "Peeksee" / "EYE AI" tagline.
  Active nav item: white text on `#185699`, 1px `#154C84` border, rounded-xl. Bottom dock: initials
  avatar (JG), name, role, emerald online dot, log-out icon button.
- **Top bar**: breadcrumb `Dashboard › {Page}`, notifications bell with red `5` badge, help (?) button.
  Dashboard adds the global patient search with `⌘K` hint.
- **Right rail** (present on dashboard/reports/appointments pages, hidden on Settings/Activity Logs):
  operator card, "Appointments" header with count pill, up to 4 pending appointment cards
  (avatar initials, name, date, time, **Decline** / **Confirm**), footer quick actions
  (**Add Walk-in** outline pill, **View Schedule** filled pill).
- Responsive intent from DESIGN.md: ≥1280px 3-pane; 768–1279px right rail becomes slide-over;
  <768px bottom-sheet nav. Must be made real for the target viewports (esp. 1024×600 touch).

---

## 4. Page-by-page inventory

### 4.1 `landing page/` — Landing / portal selection — **Public** — `[P1]`

Purpose: marketing + entry to the three portals.

- Hero: H1 "Bringing **Early Cataract Screening** to Underserved Communities", subtitle, CTA
  **Get Started** → scrolls to `#portals`. Social proof: 3 avatar photos + "+" chip,
  "**500+ Screenings Completed** across rural health centers".
- Right hero visual: tall clinical photo card, "Closing The Screening Gap" card with
  **How PeekSee Works** link (`#how-it-works` — section absent in export), specialist photo card.
- `#portals` section: 3 cards — **Admin Portal** (shield icon), **Healthworker Portal** (featured,
  sky ring, verified icon), **Patient Portal** (person icon) — each with an **Open portal** button.
  Buttons have **no href** in the export; they must route to the respective sign-in.
- Footer: `© 2026 Peeksee . All rights reserved.`
- Decorative: ambient blurred gradient blobs behind content; hover lift on cards and photos.
- PeekSee mapping: **landing** (single entry page; portal buttons = role pre-selection for login).

### 4.2 `signIn_signUp/` — 6 auth pages — **Public** — `[P1]`

All share: header (logo + `/ {Portal}` label + Back to Portal Selection), centered tactile card,
footer. Inputs: floating labels over pill `rounded-full` fields, focus ring `#185699`,
visibility toggle on passwords, `onsubmit="event.preventDefault()"` (Stitch demo only).

| Page | Title | Fields | Buttons/links | Notes |
|---|---|---|---|---|
| Admin sign-in | Welcome Admin | email (prefilled `bhw.jeangrey@peeksee.com` — Stitch error), password | Sign In →, Forgot password?, "Don't have an account? Sign up" | |
| Admin sign-up | Create Admin Account | Full Name, Email Address, Password, Confirm Password | Create Account →, "Already have an account? Sign in" | **Decided:** submitting is an *access request* — creates a **pending** admin account that cannot sign in. Post-submit state shows "Awaiting SuperAdmin approval" (reuse the HW pending-callout visual). A SuperAdmin approves/rejects in user management. No self-activation; rate-limited route; approval/rejection audit-logged |
| Healthworker sign-in | Welcome Back | email (prefilled), password | Sign In →, Forgot password?, "Don't have an account? Sign up" | |
| Healthworker sign-up | Create an account | Full Name, Email, **Mobile Phone Number**, **Station / RHU Facility Code** (select, 5 hard-coded options), Create Password | Create Account (in the exported *submitted* state it is replaced by a disabled "Registration Submitted — Awaiting Approval" with check_circle) | Pending-approval callout box: "Requires Admin approval prior to login" + `Pending` badge + explanation text. Facility list is hard-coded → must come from DB |
| Patient sign-in | Welcome Back | email, password | Sign In →, Forgot password?, ~~Sign in with Google~~, "Don't have an account? Sign up" | **Decided:** the Google sign-in button is hidden (no OAuth offline) |
| Patient sign-up | Patient Registration | Full Name, Date of Birth (date), Gender (select: Male/Female/Other), Phone, Email, Address | **Register Patient** →, **Sign up with Google**, "Already registered? Sign in" | **Decided:** patients authenticate with **email + password**; add Password + Confirm Password fields to this form (minimal deviation from Stitch). Submission lands the patient in **pending** until an Admin verifies identity and issues the Patient ID. Subtitle: "Enter patient details to register for cataract screening" |

PeekSee mapping: **login** (one `/login` route; landing portal buttons pre-select the role and
switch the portal label) and **registration** (patient self-registration → pending; healthworker
self-registration → pending; admin sign-up → pending access request). **Decided:** the Google
sign-in/sign-up buttons are hidden (no OAuth offline).

### 4.3 `Peeksee_ Screens/peeksee_clinical_dashboard` — Dashboard — requires login — `[P2]`

Purpose: operational overview. Shell described in §3.2 (Dashboard nav active, search present).

- **KPI row** (3 cards): Total Patients `500` +10.2% · Active Sessions `10` +5% ·
  Appointments `70` +22% — each "Last 7 days" + emerald delta chip.
- **Patients by Age** card: dual-line SVG chart (Male `#0284c7`, Female `#f43f5e`), legend,
  **Monthly** dropdown button (chevron; no popover exported).
- **Session History** card: 2 progress rings ("Ongoing Sessions 10%" amber, "Completed
  Diagnostics 90% emerald, 63/70 finalized today"), **View detailed logs →** link (→ Activity Logs).
- **Appointments** card: "6 Active" badge, **See more →** (→ Appointments), 6-row table
  (ID, Patient, Time, Status: Completed / In Queue / Pending ×3 / Scheduled).
- **November 2026** mini-calendar: ‹ › month buttons, Nov 12–15 highlighted (`#185699` pills),
  "Cataract Camp Nov 12-15 • Outreach Clinic" note.
- Right rail: 4 pending appointment cards with Decline/Confirm (same as §3.2).
- Dead JS: popover toggles reference `#userMenuButton`/`#sortPopover` elements that don't exist here.
- PeekSee mapping: **dashboard**. KPI values, chart, rings must be computed from real data.

### 4.4 `Peeksee_ Screens/peeksee_patient_reports` — Patient Reports list — requires login — `[P2]`

Purpose: screening report index. (No top-bar search; search lives in the card.)

- Search input "Search Patients by Name, ID or Date..." (⌘K hint).
- **Sort Filter** button → popover: A-Z (Name), ID (P001…), Date (Latest). Toggle JS present.
- Status filter pills: **All** `48` (active, `#185699`) · **Completed** `29` (emerald dot) ·
  **Pending Review** `19` (amber dot).
- Table: Patient ID / Patient Name / Date / Time / Status / Action. 8 mock rows. Status:
  Completed (emerald) or Pending Review (amber, pulsing dot). Actions: eye icon
  "View Patient Report" (Completed rows) → report modal; pencil icon "Process Review"
  (Pending Review rows) → same modal in review mode.
- Pagination: Previous · 1 2 3 … 6 · Next; "Showing 1-8 of 48 patients".
- PeekSee mapping: **reports** (screenings list). Add sync-state labels (Local/Synced/Pending)
  per offline policy.

### 4.5 `Peeksee_ Screens/peeksee_patient_reports_modal` — Report detail + PDF preview — requires login — `[P2]`

Purpose: full screening record, review workflow, and the printable report layout.

- Header: eye logo, "Patient Examination & AI Screening Record" + `P001` chip,
  subtitle "Peeksee Eye AI Cataract Screening Diagnostics", close X.
- **Left pane (5/12)**: patient header (avatar TS, name, `♂ Male` chip, "ID: P001 • Active
  Patient", `Screened` badge); Patient Information grid with **Edit Info** link (Full Name, DOB,
  Gender, Contact, Address); Session History ("2 Sessions Recorded", rows with
  **View Details →**); Remarks & Clinical Notes: **+ Add Tags** button, tag pills (Completed,
  Referral Needed, Ophthalmology Followup), textarea prefilled with clinical note, "Last edited by
  Dr. J. Grey", **Edit** / **Save** buttons.
- **Right pane (7/12)**: toolbar with PDF filename `P001_20260802_1030-1130_ScreeningResult.pdf`
  and **Download / Print Report** button (Stitch label "Upload Report"; decided relabel —
  exports the PDF / sends it to the printer). Letter-style document preview:
  - Header band: PEEKSEE eye logo, "AI-Assisted Preliminary Cataract Screening System",
    "PRELIMINARY CATARACT SCREENING REPORT".
  - Patient block: Name, Gender, Patient ID, Age, Screening Date, Result Date.
  - **LEFT EYE | RIGHT EYE** side-by-side; per eye: Fundus Photograph + Grad-CAM Visualization
    (rendered as CSS gradients in the export — in the app these are the real captured image and
    optional heatmap), structured findings **I. Optic Disc, II. Retinal Vessels, III. Macula and
    Fovea, IV. Retina, V. Fundus Visibility / Media Clarity**, then Interpretation,
    **AI Screening Classification** badge (Normal emerald / Referral Needed rose),
    **Confidence Score** (90%).
  - Footer: Attending Physician "Dr. Robert Banner, MD", Digital Signature "R. Banner, MD" (script).
- PeekSee mapping: **results / report detail** + the **printable report layout for PDFKit**.
  Heatmap section hidden when none exists (policy). Findings text is model-generated; preserve the
  five-section structure.

### 4.6 `Peeksee_ Screens/peeksee_appointments` — Appointments list — requires login — `[P3]`

- Search (⌘K), **Sort Filter** button (popover absent in this export — reuse reports version).
- Card "Appointments" with table: Patient ID / Patient Name / Date / Time / Action.
  8 mock rows; actions: pencil "Edit note" and calendar "Schedule appointment" icon buttons.
- Pagination identical to reports ("Showing 1-8 of 48 patients").
- PeekSee mapping: **appointments**.

### 4.7 `Peeksee_ Screens/peeksee_appointments_reschedule_modal` — Appointment detail modal — requires login — `[P3]`

- Overlay + max-w-lg panel. Header: patient avatar (TS) with emerald dot, "Tony Stark ♂",
  "Patient ID: P001", close X.
- **Patient Information**: Full Name, Date of Birth, Contact Number, Gender, Age, Address.
- **Appointment**: chip row (P001 · Tony Stark · 9/2/2026 · 10:30–11:30 AM · `Confirmed` badge),
  **Reschedule >** link → calendar modal.
- **Remarks**: textarea + **Edit** / **Save** buttons.
- PeekSee mapping: appointment detail/edit (opened from appointments row action).

### 4.8 `Peeksee_ Screens/peeksee_appointments_reschedule_calendar_modal` — Booking calendar modal — requires login — `[P3]`

- "Book Appointment" modal (max-w-md): back arrow, "Tony Stark `P001`" chip, close X.
- December 2026 month grid (Mon-first), ‹ › month nav. Day states: default hover; **available**
  (slate-700 pill + emerald dot); **selected** (`#185699` + sky-300 ring); **fully booked**
  (striped, `cursor-not-allowed`, title "Fully booked").
- **Available Slots** "6 Slots Available" + **Morning** / **Afternoon** segmented toggle.
- **Quick Select Slot** "Confirmed Window" badge + 6 time chips (10:00 AM selected).
- **Choose your Time**: From `09:00` / To `10:00` dropdowns.
- Footer: **Cancel** · **Confirm Reschedule** (check icon).
- PeekSee mapping: reschedule flow (Confirm Reschedule commits; booking a *new* appointment reuses
  this same modal with a "Book Appointment" CTA label).

### 4.9 `Peeksee_ Screens/peeksee_activity_logs_modal` — Activity Logs — requires login — `[P3]`

Despite the filename this is a full page (Settings-style top header, no right rail).

- Header: "Activity Logs" title + **filter button** (funnel) with dropdown: A–Z (Alphabetical),
  Patient ID (Numerical), Date & Time (Newest, active). JS toggle with `aria-expanded`.
- **Timeline** segmented pills: Today (active) · Past 7 Days · This Month.
- Table: Time/Date, Action (colored dot + label: Patient Registered `blue`, Diagnostic Eye Scan
  `purple`, Screening Report Generated `teal`, Appointment Rescheduled `amber`, Clinical Remarks
  Updated `indigo`), Patient (avatar + name + ID), Details, Status (Success emerald / Completed blue).
- Pagination: "Showing 1–6 of 24 activity logs", Previous(disabled) 1 2 3 Next.
- PeekSee mapping: **audit logs** (append-only per policy; read-only UI).

### 4.10 `Peeksee_ Screens/peeksee_settings_sessiondevice_modal` — Settings: Session / Device — requires login — `[P4]`

- Breadcrumb `Settings › Session / Device`. Tabs: **Account & Profile** | **Session / Device**
  (active, `#185699` underline). Font Awesome icons; notifications bell (5) and help chip in header.
- "Manage Devices" + "Current Device" card: monitor icon, "Chrome on Android Desktop • Last active
  now", pulsing **This Device** badge. (Static in export.)
- PeekSee mapping: **settings — session/device** (list active JWT sessions; add a
  "Sign out other devices" affordance as a functional addition).

### 4.11 `Peeksee_ Screens/peeksee_settings_account_profile_modal` — Settings: Account & Profile — requires login — `[P4]`

- Same shell, `Settings › Account & Profile` breadcrumb, Account & Profile tab active.
- **Profile Information** (+ **Save Changes** top-right): profile picture (JG avatar,
  **Delete** / **Update** text buttons), fields Name / Email / Phone Number.
- **Security**: **Two-Factor Authentication** toggle (on), **Log-In Alert Notification** toggle (on).
- **Password Management**: Old Password, New Password, **Save Password**.
- PeekSee mapping: **settings — profile & password**. **Decided:** the 2FA and Log-In Alert
  toggles are rendered per Stitch but decorative-only (`aria-disabled`), since neither is
  practical offline.

### 4.12 `Peeksee_ Screens/peeksee_patient_eye_scan_session_capture_modal_1` — Screening capture modal — requires login — `[P2]`

Purpose: the core screening session. Two-pane modal (max-w-5xl), opened from an appointment /
walk-in / report review.

- **Left pane — patient & eye selection**: header (avatar TS, "Tony Stark ♂", Patient ID 001,
  **Start Session** emerald outline pill); Patient Information grid (Full Name, DOB, Age 56 yrs,
  Gender, Contact, Address); eye cards: **Scan Left Eye** (active: sky border-2 + pulsing `Live`
  badge) / **Scan Right Eye** (`Ready` badge).
- **Right pane — capture**: toolbar **Capture** (camera icon, sky pill), **Retake** (rose pill),
  **fullscreen toggle**, close X; circular fundus viewport (black rounded-3xl, ring-4
  slate-900/10, cyan crosshair reticle overlay) showing the camera feed / last capture; footer
  **Proceed →** (emerald pill).
- JS: `toggleCaptureFullscreen()` hides the patient pane, expands viewport to 560px; Esc exits.
- PeekSee mapping: **screening steps** (the live MJPEG preview replaces the static image; Capture
  calls libcamera-still; Proceed submits the captured frame for inference; add a 150 s target timer
  and stage timing per policy — not in Stitch, functional additions only).

---

## 5. Components catalog (shared)

| Component | Where | Spec |
|---|---|---|
| App shell (sidebar + topbar + right rail) | all Peeksee_ Screens pages | §3.2 |
| Tactile auth card | signIn_signUp | white, border outline-variant/60, rounded-2xl, `tactile-card` shadow |
| Floating-label pill input | signIn_signUp | label overlaps top border; `rounded-full py-2.5`; focus border/ring `#185699`; error state not designed |
| Recessed search well | dashboard/reports/appointments | `bg-slate-50/100`, inset shadow, magnifier left, `⌘K` kbd right |
| Sort/filter dropdown popover | reports, activity logs | trigger button + `hidden` menu toggled by JS; options with icons + sub-labels |
| Status filter pills with counts | reports | active = `#185699` filled; inactive = white with colored dot |
| Data table | reports, appointments, dashboard, activity logs | uppercase 10px slate-500 header, hairline dividers, hover `bg-slate-50/60`, avatar initials cell, mono patient ID |
| Status badge | everywhere | `rounded-full` dot + text: Completed/Pending Review/In Queue/Scheduled/Confirmed/Normal/Referral Needed/Success/Live/Ready/This Device |
| KPI stat card | dashboard | label + icon, `text-3xl` value, delta chip |
| Dual-line chart (SVG) | dashboard | Male/Female gradient areas |
| Progress ring (SVG) | dashboard | `stroke-dasharray` arc + % label |
| Month calendar (mini + booking) | dashboard, calendar modal | day state system §4.8 |
| Modal overlay | 5 modals | `bg-slate-900/40-50 backdrop-blur-sm`, `rounded-2xl` panel, close X, Esc (capture modal) |
| Tag pills | report modal | emerald/rose/sky semantic tags |
| Toggle switch | settings | `role="switch"` 44×24, `#185699` when on |
| Pagination footer | reports, appointments, activity logs | Previous · pages · ellipsis · Next + range text |
| Segmented control | activity logs (Timeline), calendar modal (Morning/Afternoon) | container `bg-slate-200/70 p-0.5 rounded-lg`, active = white shadow |
| PDF document preview | report modal | §4.5 right pane |

**Empty / loading / error states:** Stitch contains **none**. They must be designed in the Stitch
visual language per the global rules (skeleton rows for tables, spinner-in-pill for buttons, empty
state = card + icon + copy).

---

## 6. Every button and link (intended action)

### Landing `[P1]`
| Element | Intended action |
|---|---|
| Logo / Peeksee | → `/` |
| Access Portals (header) | scroll to #portals |
| Get Started | scroll to #portals |
| How PeekSee Works (play chip) | scroll to #how-it-works (section missing in Stitch — link to landing info section) |
| Open portal ×3 | → role sign-in: `/login/admin`, `/login/healthworker`, `/login/patient` (or `/login` with role param) |

### Auth `[P1]`
| Element | Intended action |
|---|---|
| Back to Portal Selection | → `/` (landing #portals) |
| Sign In | POST login → dashboard (HW/Admin) or patient home |
| Sign up | → `/register/:role` |
| Create Account (admin/HW) | POST register — HW → pending; admin → pending access request (no self-activation) |
| Register Patient | POST patient self-registration → pending state |
| ~~Sign in with Google~~ / ~~Sign up with Google~~ (patient pages) | **Decided:** hidden — no OAuth offline |
| Forgot password? | **Decided:** shows a "request a temporary password from your administrator" notice; SuperAdmin/Admin issues it in user management (`[P4]`) |
| visibility toggle | toggle password input type |
| Registration Submitted — Awaiting Approval (disabled) | state after successful HW sign-up submission |

### Shell `[P1–P2]`
| Element | Intended action |
|---|---|
| Nav: Dashboard / Patient Reports / Appointments / Activity Logs / Settings | route to page |
| Log out (sidebar) | POST logout → `/login`, clear IndexedDB (policy) |
| Notifications bell (badge 5) | notifications panel — **gap** |
| Help (?) | help/support — **gap** (static or omitted) |
| Add Walk-in | start walk-in flow → patient search/register → capture modal |
| View Schedule | → Appointments |
| Decline / Confirm (rail cards) | PATCH appointment status |
| ⌘K hint | keyboard shortcut focuses search (implement) |

### Dashboard `[P2]`
| Element | Intended action |
|---|---|
| Monthly (chart dropdown) | switch chart range (monthly/weekly) — implement toggle |
| View detailed logs → | → Activity Logs |
| See more → | → Appointments |
| Calendar ‹ › | month navigation |

### Patient Reports `[P2]`
| Element | Intended action |
|---|---|
| Search input | live filter (name/ID/date) |
| Sort Filter popover (A-Z / ID / Date) | re-sort table |
| Status pills All/Completed/Pending Review | filter by status (counts from API) |
| Eye icon (Completed rows) | open report modal (read mode) |
| Pencil icon (Pending Review rows) | open report modal (review mode) |
| Pagination Previous/Next/pages | fetch page |
| Report modal: Edit Info | edit patient record (patients form) |
| View Details → (session rows) | open that screening's report |
| + Add Tags | add clinical tag to screening |
| Edit / Save (remarks) | edit/save clinical notes (audit-logged) |
| Download / Print Report | export the report PDF / send it to the printer |
| Close X | close modal |

### Appointments `[P3]`
| Element | Intended action |
|---|---|
| Search / Sort Filter | filter + sort |
| Pencil "Edit note" | open appointment detail modal (remarks) |
| Calendar "Schedule appointment" | open booking calendar modal (reschedule) |
| Reschedule > | open booking calendar modal |
| Edit / Save (remarks) | save appointment note (audit-logged) |
| Calendar: ‹ ›, day cells, Morning/Afternoon, quick slots, From/To | build the chosen slot |
| Cancel / Confirm Reschedule | discard / PATCH appointment |

### Activity Logs `[P3]`
| Element | Intended action |
|---|---|
| Filter (funnel) dropdown | sort by A-Z / Patient ID / Date & Time |
| Timeline: Today / Past 7 Days / This Month | date-range filter |
| Pagination | fetch page |

### Settings `[P4]`
| Element | Intended action |
|---|---|
| Tabs Account & Profile / Session / Device | switch settings tab |
| Save Changes | PATCH profile |
| Delete / Update (picture) | remove/upload avatar (or decorative) |
| 2FA + Log-In Alert toggles | **Decided:** decorative-only (rendered per Stitch, `aria-disabled`) |
| Save Password | change password (old + new) |
| (Device list) | read-only session list; add sign-out-other-devices |

### Screening capture modal `[P2]`
| Element | Intended action |
|---|---|
| Start Session | begin timed session (150 s budget starts) |
| Scan Left Eye / Scan Right Eye | select laterality target |
| Capture | grab still from preview (libcamera-still) |
| Retake | discard current capture, keep previewing |
| Fullscreen toggle / Esc | expand viewport |
| Proceed | submit capture → preprocessing → inference → results |
| Close X | abort session (confirm if captures exist) |

---

## 7. Assets & their sources

| Asset | Source in Stitch | Offline plan |
|---|---|---|
| Logo images (header, card) | Google-hosted (`lh3.googleusercontent.com/aida-public/…`) — 3 distinct URLs | **Decided:** local logo provided → `docs/assets/logo_peeksee.svg` (2816×1536 SVG, 294 KB); copy into `frontend/public/` during Phase 1. The shell eye-mark SVG remains where the design calls for the mark tile. |
| Landing hero/avatar/portal photos | Google-hosted | **Decided:** neutral placeholders for now (`frontend/public/placeholders/`). |
| Fundus image in capture viewport | Google-hosted retina photo | Replaced by live MJPEG feed at runtime; mock mode uses a bundled synthetic frame. |
| Fonts | Google Fonts CDN: Plus Jakarta Sans, Inter; Material Symbols Outlined; Font Awesome 6.5.1 CDN | Vendor woff2 + icon fonts into the PWA build (Pi must work with zero internet). |
| Grad-CAM / fundus in report preview | pure CSS gradients | Real captured image + optional heatmap at runtime. |
| Tailwind CDN | `cdn.tailwindcss.com` | **Decided:** replaced by build-time Tailwind v3 (Vite plugin). |

---

## 8. Gaps: workflow needs that Stitch does not provide

1. **Patients management page** (Admin: list pending self-registrations, verify identity, issue
   Patient ID, activate; HW: search/create walk-ins). Not in Stitch. → `[P4]` (reuse reports-table
   visual language + patient sign-up form as modal).
2. **Users management page** — SuperAdmin: approve/reject pending Admin access requests and healthworker registrations, create Admins directly, disable users (all audit-logged). → `[P4]`.
3. **Notifications panel** (bell badge exists, panel doesn't). → `[P4]` or decorative-only.
4. **Screening results page** — the capture modal ends at Proceed; the inference result is only
   shown inside the report modal preview. A post-inference result step (classification badge,
   confidence, per-eye summary, Print/Next-eye/Finish) must be composed from report-modal elements.
   → `[P2]`.
5. **Patient portal (phone) screens** — only sign-in/sign-up exist. Patient home = results list +
   report view; can reuse the reports list and report modal layout. → `[P5]`.
6. **QR pairing display** on the printed report + pairing-join experience on the phone (policy). → `[P5]`.
7. **150 s timing indicator** on the capture session + per-stage timings display (policy). → `[P2]`.
8. **Sync-state labels** Local/Synced/Pending on records, conflict flag UI (policy). → `[P6]`.
9. **Mock-mode labels** in footer/status bar when `HARDWARE_MODE=mock` or `INFERENCE_MODE=mock` (policy). → `[P1]`.
10. **Forgot-password flow** (link exists, no screens). **Decided:** the link shows a "request a
    temporary password from your administrator" notice; SuperAdmin/Admin issues it from user
    management. → `[P4]`.
11. **Empty/loading/error states** for every async view (global rule; Stitch has none). → all phases.
12. **Touch layout for 1024×600** — shell is desktop-designed; rail must collapse, targets ≥44px. → `[P6]` (responsive pass) but designed-in from `[P1]`.
13. Healthworker sign-up facility select options are hard-coded → facilities table + seed. → `[P1]`.

---

## 9. Phase assignment

| Phase | Scope |
|---|---|
| **P0** | This inventory + plan (done). |
| **P1** | Scaffolding (existing empty `frontend/`, `backend/`), design tokens + **Tailwind v3 (build-time)**, fonts/icons vendored, landing, 6 auth pages, app shell, mock providers (camera/inference/printer) with labels, facilities seed, DB schema + migrations, auth (argon2, JWT cookie), **SuperAdmin bootstrap from `SUPERADMIN_EMAIL`/`SUPERADMIN_PASSWORD`**, rate-limited sign-up, PWA baseline. |
| **P2** | Core screening loop: dashboard, patient reports list, report modal (read + review), screening capture modal, results step, timing capture, sidecar preprocess+ONNX inference, report PDF (PDFKit) matching §4.5 layout. |
| **P3** | Appointments list + detail modal + booking calendar modal, activity logs page (audit-log backed). |
| **P4** | Settings (both tabs), gap screens: Patients management (verification → Patient ID), Users management, Notifications panel, forgot-password (if approved). |
| **P5** | Patient portal screens (results list + report view on phone), QR pairing + Socket.IO rooms, print via CUPS. |
| **P6** | Offline sync (idb, WebCrypto AES-GCM, idempotency keys, Local/Synced/Pending + conflict flags), mock-label polish, viewport passes (7 targets), Playwright checks, hardening. |

---

## 10. Decisions — all open questions resolved (2026-10-05)

**Phase 0 review, round 1:**
- Patient auth = email + password (password fields added to patient sign-up).
- Admin creation = access-request model: SuperAdmin seeded from env
  (`SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD`); the Stitch admin sign-up creates a pending,
  non-sign-in-able admin account; SuperAdmin approves/rejects in user management (audit-logged,
  rate-limited route, "Awaiting SuperAdmin approval" post-submit state). New role: **superadmin**.
- Appointments subsystem: full scope (list, confirm/decline, reschedule calendar + slots).
- Styling: Tailwind v3 as a build-time dependency (Stitch classes copy over 1:1).

**Phase 0 review, round 2 (all user-confirmed):**
1. **Brand assets** — user provides a local logo file (`frontend/public/`); landing photos stay
   neutral placeholders for now.
2. **Google sign-in/sign-up buttons** — hidden (no OAuth offline).
3. **"Upload Report" button** — relabeled "Download / Print Report" (export PDF / send to printer).
4. **Forgot password** — the public link shows a "request a temporary password from your
   administrator" notice; SuperAdmin/Admin issues it in user management (`[P4]`).
5. **2FA + Log-In Alert toggles** — rendered per Stitch, decorative-only (`aria-disabled`).
6. **Patient portal scope** — own results list + report view + pairing join (`[P5]`).
7. **150 s budget** — warn-only when exceeded (badge + audit note), never blocks the workflow.
8. **Activity Logs = Audit Logs** — same feature, one append-only table.
9. **Footer year** — © 2026 everywhere.
10. **Login route shape** — single `/login`; landing portal buttons pre-select the role and
    switch the portal label.

**No open questions remain.** Phase 1 may start.

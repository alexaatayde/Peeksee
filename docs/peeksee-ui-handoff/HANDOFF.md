# Peeksee Patient Portal — UI Handoff

Build spec for implementing the **Patient** role web UI of Peeksee (AI-assisted cataract fundus screening). The design is final; implement it as specified. Do not restyle it.

- **Live design canvas (visual source of truth):** https://claude.ai/code/artifact/81df9498-fce9-47c2-b07a-c0fa4297f57a. Press Play to click through.
- **Scope:** 7 patient screens plus 3 modals. Admin / SuperAdmin UIs are out of scope.
- **Stack:** not fixed by this handoff. Use the project's existing framework. Component names below are suggestions.

---

## 1. Package contents

| Path | What it is |
|---|---|
| `HANDOFF.md` | This spec |
| `tokens.css` | All design tokens as CSS variables (colour, type, radius, spacing, shadow) |
| `tokens.json` | Same tokens as JSON, for Tailwind / theme config |
| `assets/peeksee-logo.png` | Wordmark, transparent, navy, 640×117 (display at 28px tall) |
| `assets/peeksee-mascot.png` | Mascot, transparent, 640×466 (display at 300px wide) |
| `reference/*.dc.html` | Exact markup + CSS of every screen (see §9 for how to read them) |

---

## 2. Global rules

- **Font:** Inter (Google Fonts) at weights 400/500/600/700, with `-webkit-font-smoothing: antialiased`.
- **Page:**
  - Background `--pk-bg`, content max-width 1440px, centred.
  - Side padding 32px (16px at ≤760px), 40–48px bottom padding.
- **Palette:** blue-based, with orange as the single complementary accent.
  - **Orange** is for the one primary action per screen, the notification count and calendar highlights only.
  - **Navy `#123A6B`** is for strong fills: the Confirmed badge, dark/destructive buttons, the active switch and the selected time slot.
  - Never put white text on orange. Orange buttons use ink text `#0B2545`.
- **Hierarchy:** one primary (orange) action per screen.
  - Secondary actions are blue text links (`--pk-link`) or light pills.
  - Do not add per-row buttons where the whole row can be a link.
- **Accessibility:**
  - All interactive targets ≥44px.
  - Use real `<button>`/`<a>`/`<label>` elements, and give icon-only buttons an `aria-label`.
  - Text contrast ≥4.5:1. `--pk-muted-large` is allowed only at ≥24px.
  - Status is never shown by colour alone: badges carry text plus a dot.
- **Icons:** 1.8–2px stroke line icons (Lucide-style), 18–20px. Any matching icon set is fine (e.g. `lucide-react`).

### Type scale

| Role | Size / weight / tracking | Colour |
|---|---|---|
| Page title (H1) | 34 / 600 / −0.025em, lh 1.15 (28 on mobile) | ink |
| Page subtitle | 16 / 400 | muted |
| Breadcrumb / back link | 13 muted / 14 500 link | muted / link |
| Hero statement (2 lines) | 32 / 400 / −0.02em, lh 1.12: line 1 `--pk-muted-large`, line 2 ink | — |
| Card / section title | 17 / 500 / −0.01em | ink |
| Body, values, buttons, nav | 15 / 400–600 | ink |
| Labels, meta, table headers | 13 / 400 | muted |
| Badge | 12 / 500 | per status |
| Date tile | month 11/600 uppercase +0.06em muted; day 22/600 | — |

### Breakpoints
- **≤1080px:** the dashboard grid collapses to one column. Two-column pages wrap via `flex-wrap`.
- **≤760px:** mobile padding, H1 28px, mascot shrinks to 170px. The nav track scrolls horizontally. Wide tables scroll inside their panel (`overflow-x:auto`, with a min-width on the inner table).

---

## 3. Shared components

| Component | Spec |
|---|---|
| **AppHeader** | Row (wraps): logo (→ Dashboard) · **PillNav** centred · right tools: Notification button (48px round, white, 1px `--pk-border-ctrl`, orange count badge "5") · Help button ("How to use Peeksee") · **ProfileMenu** |
| **PillNav** | Track: `--pk-track`, 1px border, radius 999, padding 4. Items: 44px tall, 0 20px padding, 15px. Active: white bg, 1px `--pk-border-active`, 600 weight, leading filled icon, `aria-current="page"`. Items: Dashboard · My Reports · My Appointments · Book Appointment · Settings |
| **ProfileMenu** | Trigger: 44px avatar (initials "TS") + name (15/500) + role "Patient" (13 muted) + chevron. Opens a dropdown (white, radius 18, `--pk-shadow-menu`): **Profile** (→ Settings) · **Log out** |
| **PageHeading** | Optional breadcrumb or back link → H1 → subtitle. Right side: the screen's primary CTA, if any |
| **PrimaryCTA** | Pill, min-height 52–56, orange gradient `90deg #FFA36F→#F5793B`, ink text 15/600, trailing 44–46px white circle with arrow/plus/download icon, `--pk-shadow-cta`. Exactly one per screen |
| **Panel (outlined)** | `--pk-surface`, 1.5px `--pk-border-panel`, radius 28, padding 24–28 |
| **Panel (filled)** | `--pk-fill`, no border, radius 28 |
| **PanelHeader** | 40–44px round icon (tint bg, link-blue or orange glyph) · title 17/500 · optional right-aligned "View all ›" link (14/500, link colour, 44px hit area) or count chip |
| **StatusBadge** | Pill, 26–28px tall, 12/500, 6px leading dot in currentColor. Variants: Confirmed, Pending, Cancelled, Not Available, Completed, Referral Needed (colours in `tokens.css`) |
| **Chip** | 32px pill, `--pk-hover` bg, 13/500, e.g. "3 reports", "View details" |
| **DateTile** | 56×60, radius 16, `--pk-fill`, month above day |
| **Switch** | 52×30, off `#C6D5EA`, on `--pk-navy`, white knob. `role="switch"` + `aria-checked` |
| **TextInput** | min-height 48, radius 14, 1px `--pk-border-input`, bg `--pk-bg`. Focus: border ink + 4px `--pk-fill` ring. Always paired with a `<label>` |
| **Modal** | Scrim `--pk-scrim`, card radius 32, max-width 480, `--pk-shadow-modal`, close button top-right (44px round) |

---

## 4. Screens

Sample data in the designs (patient Tony Stark, P001, health worker Jean Grey) is placeholder. Wire it to real data.

### 4.1 Dashboard (`Main.dc.html`)
- **Heading:** "Hello, {firstName}!" / "How are you feeling today?". No CTA in the heading.
- **Grid:** `1.55fr 1fr`, gap 24. Row 1 holds the Hero and Appointments, which should match in height. Row 2 holds Screening History at full width.
- **Hero card:**
  - Radius 28, min-height 360, gradient 165deg `--pk-hero-from → --pk-hero-to`, padding 32.
  - Text: "Eye Fundus Screening:" (muted-large) / "Get your eyes checked now!" (ink), max-width 58%.
  - **PrimaryCTA "Book an Appointment" → Book**, pinned to the bottom-left.
  - Mascot image absolutely positioned bottom-right (right 5%, bottom 18px, width 300px), with a soft navy drop-shadow and decorative alt.
- **My Appointments panel:**
  - Header has "View all ›" → My Appointments.
  - Shows up to 2 upcoming/recent appointments. Each row: DateTile · title "Cataract Eye Fundus Screening" · "{Weekday} · {start – end}" · "{healthWorker} · Health worker" · StatusBadge on the right. Rows are separated by 1px `--pk-tint` dividers.
  - No per-row buttons.
- **Screening History panel:**
  - Header has "View all reports ›" → My Reports.
  - Columns: ID · Screening · Date · Time · chevron.
  - Each row is a single link → Report Viewer for that report. Alternate rows use `#F3F7FC`; hover gives a white bg and `--pk-border-hover` border.
  - Shows the latest 4.

### 4.2 My Reports (`Reports.dc.html`)
- **Heading:** breadcrumb "My Reports" · H1 "My Reports" · "Your screening results, newest first."
- **Body:** one full-width outlined panel. Header "Screening Reports" + count chip ("{n} reports").
- **Table** (min-width 620, scrolls on mobile): Patient ID · Patient Name · Date · Time · Action.
  - Rows are white cards (radius 18, 68px tall).
  - Action is a "View details" chip → Report Viewer.
- **Cleanup:** the reference still carries an unused `calendar()` method and unused `.ar/.cd/.aside` CSS from an earlier version. Don't port them.

### 4.3 Report Viewer (`ReportDetail.dc.html`)
- **Heading:** back link "← My Reports" · H1 "Screening Result" · "{screeningType} · {date} · {time}" · **PrimaryCTA "Download Report"**, the only download action, which downloads the PDF.
- **Layout:** two columns, left `flex 1 1 380px`, right `flex 999 1 600px`. They wrap on narrow screens.
- **Left column, card 1 (Patient):**
  - Avatar 56 + name 22/600 + sex icon + "Patient ID: P001" label.
  - Divider, then a 2-column grid of label/value pairs: Full name · Date of birth · Gender · Contact number · Age · Address.
- **Left column, card 2 (Remarks):**
  - Title "Remarks" with badges right-aligned (Completed, Referral Needed).
  - Divider, then health worker row (36px avatar + name · role), then remarks paragraph (14px, lh 1.65, `--pk-text-2`).
  - "AI Result: **Referral Needed**" is bold inline.
- **Right column:** filled panel.
  - Filename caption (doc icon + `P001_20260802_1030-1130_ScreeningResult.pdf`).
  - **Embedded report preview (decided): show the generated PDF itself.** Do not re-render it as HTML.
    - Use PDF.js, e.g. `react-pdf`, or an `<iframe src={pdfUrl}>` with the browser viewer. PDF.js is preferred for consistent styling.
    - Fit the page width to the panel (max 820px), centred on white with radius 16 and a 1px border. The panel scrolls if the PDF is longer.
    - Show a loading skeleton while it loads, and an error message with a retry option if it fails.
  - "Download Report" downloads the same `pdfUrl`, using the filename shown in the caption.
- **Report template sections:** the HTML report in the reference is the **layout spec for the PDF the backend generates**. It is not UI to render in the browser. Keep these sections:
  - Logo header, "AI-Assisted Preliminary Cataract Screening System", "PRELIMINARY CATARACT SCREENING REPORT".
  - Patient meta grid.
  - LEFT EYE / RIGHT EYE columns, each with a fundus photo + Grad-CAM image and sections I–V (Optic Disc, Retinal Vessels, Macula and Fovea, Retina, Fundus Visibility / Media Clarity).
  - Interpretation, AI-Assisted Screening Analysis Classification, Confidence Score.
  - The fundus and Grad-CAM circles in the reference are CSS placeholders; replace them with real images.

### 4.4 My Appointments (`Appointments.dc.html`)
- **Heading:** breadcrumb · H1 "Appointments" · "Track, view or cancel your screening bookings." · **PrimaryCTA "Book Appointment" (+ icon) → Book**.
- **Main panel:** "All Appointments" + count chip.
  - Table: Patient ID · Patient Name · Date · Time · Status (badge) · Action ("View details" chip, a `<button>` that opens the Appointment Details modal).
- **Aside: Appointment Calendar (keep it; decided).** This is the visual calendar of the patient's appointments. The design mock shows static November 2025 data with a 12–16 range highlight. Implement it as a live calendar instead:
  - **Layout:** filled panel. Header has ‹ › round buttons (44px) and a "{Month YYYY}" label. Below is a white inner card with a Monday-first 7-column grid (Mon … Sun, 12/500 muted) and 38px day cells. Out-of-month days are muted. Opens on the current month.
  - **Markers:** each day with an appointment gets a 6px dot under the number in that appointment's StatusBadge colour (Pending, Confirmed, Cancelled, Not Available, Completed). If a day has several, show up to 3 dots. Ring today with 1.5px `--pk-link`.
  - **Legend:** a row under the grid of small dot + label pairs (13px muted) for the statuses present that month.
  - **Interaction:**
    - Days with appointments are `<button>`s with `aria-label`, e.g. "Aug 28, 1 appointment, Confirmed". Clicking one opens the Appointment Details modal for that appointment, or the first if there are several.
    - Days without appointments are plain text.
    - Changing an appointment's status (e.g. cancelling) updates its dot immediately.
  - **Data:** the same appointments list that feeds the table.
- **Appointment Details modal:**
  - Header strip on the hero gradient: avatar · name + sex icon · "Patient ID".
  - Sections: Patient Information (6-field grid in a white card) · Appointment (row: ID · name · date · time · badge) · Remarks (if any).
  - Footer action varies by status:

| Status | Remarks text | Footer action |
|---|---|---|
| Confirmed | "Please proceed to the Health Station upon your appointment." | **Cancel Appointment** (navy, dark button) |
| Pending | *(none)*. Show note: "Waiting for the health worker admin to approve your booking." | **Cancel Appointment** |
| Cancelled | *(none)* | **Reschedule?** (orange pill) → Book |
| Not Available | "No available examiner. Your appointment will be automatically rescheduled." | none |
| Completed | "The session is completed. Proceed to My Reports to view your results." | none |

- **Cancel permissions (decided):** patients can cancel **both Pending and Confirmed** appointments. Cancelled, Not Available and Completed appointments show no cancel action. Enforce the same rule in the API.
- **Cancel confirmation dialog** (`role="alertdialog"`, stacked over the details modal):
  - Orange-tint question icon · "Do you want to cancel this appointment?" · **Yes** (navy) · **No** (light).
  - **Yes** sets the status to Cancelled, closes the dialog and updates the badge in the table and modal. **No** or close returns to the details modal.

### 4.5 Book Appointment (`Book.dc.html`)
- **Heading:** breadcrumb "Appointments › Book Appointment" · H1 "Book your appointment now!" · "Cataract Eye Fundus Screening · about 1 hour".
- **Body:** full width, with no aside.
  - Two panels side by side (wrap at ≥340px each), then a summary panel.
- **Step 1, Pick a date** (outlined panel, "Step 1" chip):
  - Month picker with ‹ › round buttons and a "{Month YYYY}" label.
  - Sunday-first 6×7 grid of 44px circular day buttons.
  - Past days are disabled + struck-through. Out-of-month days are disabled + muted. The selected day uses the orange gradient. Defaults to today.
- **Step 2, Available Schedule** (filled panel, "Step 2" chip):
  - Segmented control **Morning | Afternoon** (PillNav style, `aria-pressed`).
  - Slot buttons (pill, min-height 52, grid `auto-fill minmax(160px,1fr)`):
    - Morning: 8:30–9:30 AM *(taken)*, 10:00–11:00 AM, 11:30 AM–12:30 PM.
    - Afternoon: 1:00–2:00 PM, 2:30–3:30 PM *(taken)*, 4:00–5:00 PM.
    - Taken slots are disabled + struck-through. Selected is a navy fill with white text.
    - Switching the period clears the slot.
  - Helper text: "Struck-through times are already taken."
- **Summary panel:** "Your booking" label, then "{Month D, YYYY} · {slot}" (or "Pick a date and an available time.").
  - **PrimaryCTA "Book Appointment"** is disabled (grey) until a slot is chosen.
  - On submit, show the success banner: "Appointment requested — waiting for the health worker to approve it." with the link "View in My Appointments". The new appointment's status is **Pending**.
- **Integration:** slots should come from the API (availability per date). Hard-coded slots are mock data.

### 4.6 Settings → Account & Profile (`Settings.dc.html`)
- **Heading:** breadcrumb "Settings › Account & Profile" · H1 "Settings". The right side holds the sub-tab switcher (PillNav style): **Account & Profile** (active) | **Session / Device**.
- **Profile Information panel:**
  - Subtitle "Manage your account details". **PrimaryCTA "Save Changes"** (check icon) shows the success banner "Profile changes saved."
  - Rows (label 220px, wraps on mobile):
    - Profile Picture: avatar + "Delete" (light pill) + "Update" (peach pill).
    - Name, Email, Phone Number (text inputs).
- **Security panel:** subtitle "Keep your account secure with extra authentication and alerts".
  - Two-Factor Authentication switch (default off), hint "Add an extra layer of protection to your account".
  - Log-In Alert Notification switch (default on), hint "Get notified when your account is accessed from a new device."
  - Password Management: Old Password · New Password (`autocomplete` current/new) · **Save Password** (navy button).

### 4.7 Settings → Session / Device (`Devices.dc.html`)
- Same heading and tab switcher, with Session / Device active.
- **Manage Devices panel:** "Devices currently signed in to your Peeksee account."
  - Device row: icon · "Current Device" · "{browser} on {OS} · Last active {relative}" · green "This device" tag.
  - The list should render all active sessions from the API.

---

## 5. Navigation map
- **Logo:** → Dashboard.
- **PillNav:** → the 5 top-level screens. My Reports stays active on the Report Viewer, and Settings stays active on both Settings tabs.
- **Dashboard:**
  - Book an Appointment → Book.
  - My Appointments "View all" → My Appointments.
  - Screening History rows → Report Viewer; "View all reports" → My Reports.
- **My Reports** "View details" → Report Viewer. Report Viewer "← My Reports" → My Reports.
- **My Appointments:** "Book Appointment" → Book. The Cancelled modal's "Reschedule?" → Book.
- **Book:** the success banner's "View in My Appointments" → My Appointments.
- **Profile menu:** "Profile" → Settings; "Log out" → auth logout.

## 6. Data the UI needs (suggested shapes)
```ts
type AppointmentStatus = 'pending' | 'confirmed' | 'cancelled' | 'not_available' | 'completed';
interface Appointment { id: string; patientId: string; patientName: string; type: string; // "Cataract Eye Fundus Screening"
  start: string; end: string; status: AppointmentStatus; healthWorker?: { name: string; role: string }; remarks?: string; }
interface Report { id: string; patientId: string; screeningDate: string; start: string; end: string;
  pdfUrl: string; aiResult: 'normal' | 'referral_needed'; status: 'completed';
  remarks: { author: string; role: string; text: string }; eyes: { left: EyeResult; right: EyeResult }; }
interface EyeResult { fundusUrl: string; gradcamUrl: string; opticDisc: string; retinalVessels: string; maculaFovea: string;
  retina: string; mediaClarity: string; interpretation: string; classification: 'Normal' | 'Referral Needed'; confidence: number; }
interface Patient { id: string; fullName: string; displayName: string; dob: string; gender: string; age: number; contact: string; address: string; avatarUrl?: string; }
interface Slot { start: string; end: string; available: boolean; period: 'morning' | 'afternoon'; }
interface Session { id: string; browser: string; os: string; lastActive: string; current: boolean; }
```

## 7. Placeholder vs real
- **Placeholder:** all names, IDs, dates, slots and the notification count "5". Also the fundus/Grad-CAM gradient circles, the "[Referred Facility]" token and the November 2025 calendar contents (the calendar component itself stays; see §4.4).
- **Real/final:** the layout, copy (labels, headings, helper text, status remarks), tokens, logo and mascot.
- **Not yet designed:** the notification panel and the "How to use" help (both buttons have no target yet). Also missing are the Profile picture Update/Delete flows, form validation/error states, and loading/empty states (e.g. "No reports yet"). Follow the existing tokens when adding these.

## 8. Design decisions (confirmed by the design owner)
1. **My Appointments calendar: keep it.** It's the visual calendar of the patient's appointments, with status-coloured day markers (Pending, Confirmed, Cancelled, Not Available, Completed). It is the only screen with a calendar; the Dashboard, My Reports and Book screens deliberately have none. Spec in §4.4.
2. **Cancelling:** patients can cancel both **Pending** and **Confirmed** appointments (§4.4).
3. **Report preview:** embed the **generated PDF** (PDF.js preferred). The HTML template is only the PDF layout spec (§4.3).

## 9. Reading the reference files
`reference/*.dc.html` are design-tool templates, not production code. Read them for exact markup, CSS values and copy; don't ship them.
- The `<helmet><style>` block holds each screen's CSS (class names like `.panel`, `.cta`, `.bd`, `.srow`).
- `{{name}}` marks a value bound from the `renderVals()` method in the `<script type="text/x-dc">` block at the bottom (sample data and handlers live there).
- `<sc-for list="{{items}}" as="x">` means a loop and `<sc-if value="{{cond}}">` means a conditional.
- `onClick="{{fn}}"` marks an event handler.
- Links like `href="Book.dc.html"` are route targets (see §5). `../assets/` image paths point to this package's assets folder.
- `support.js` is the design tool's runtime. It isn't included and isn't needed.

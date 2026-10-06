---
name: Clinical Clarity & Optical Precision
colors:
  surface: '#f8f9ff'
  surface-dim: '#cbdbf5'
  surface-bright: '#f8f9ff'
  surface-container-lowest: '#ffffff'
  surface-container-low: '#eff4ff'
  surface-container: '#e5eeff'
  surface-container-high: '#dce9ff'
  surface-container-highest: '#d3e4fe'
  on-surface: '#0b1c30'
  on-surface-variant: '#3f4850'
  inverse-surface: '#213145'
  inverse-on-surface: '#eaf1ff'
  outline: '#707881'
  outline-variant: '#bfc7d2'
  surface-tint: '#006398'
  primary: '#006194'
  on-primary: '#ffffff'
  primary-container: '#007bb9'
  on-primary-container: '#fdfcff'
  inverse-primary: '#93ccff'
  secondary: '#006c49'
  on-secondary: '#ffffff'
  secondary-container: '#6cf8bb'
  on-secondary-container: '#00714d'
  tertiary: '#00628d'
  on-tertiary: '#ffffff'
  tertiary-container: '#007cb1'
  on-tertiary-container: '#fcfcff'
  error: '#ba1a1a'
  on-error: '#ffffff'
  error-container: '#ffdad6'
  on-error-container: '#93000a'
  primary-fixed: '#cce5ff'
  primary-fixed-dim: '#93ccff'
  on-primary-fixed: '#001d31'
  on-primary-fixed-variant: '#004b73'
  secondary-fixed: '#6ffbbe'
  secondary-fixed-dim: '#4edea3'
  on-secondary-fixed: '#002113'
  on-secondary-fixed-variant: '#005236'
  tertiary-fixed: '#c9e6ff'
  tertiary-fixed-dim: '#89ceff'
  on-tertiary-fixed: '#001e2f'
  on-tertiary-fixed-variant: '#004c6e'
  background: '#f8f9ff'
  on-background: '#0b1c30'
  surface-variant: '#d3e4fe'
typography:
  display-lg:
    fontFamily: Inter
    fontSize: 32px
    fontWeight: '600'
    lineHeight: 40px
  headline-lg:
    fontFamily: Inter
    fontSize: 24px
    fontWeight: '600'
    lineHeight: 32px
  headline-md:
    fontFamily: Inter
    fontSize: 20px
    fontWeight: '600'
    lineHeight: 28px
  headline-sm:
    fontFamily: Inter
    fontSize: 16px
    fontWeight: '600'
    lineHeight: 24px
  body-lg:
    fontFamily: Inter
    fontSize: 15px
    fontWeight: '400'
    lineHeight: 22px
  body-md:
    fontFamily: Inter
    fontSize: 13px
    fontWeight: '400'
    lineHeight: 18px
  body-sm:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: '400'
    lineHeight: 16px
  label-lg:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: '500'
    lineHeight: 20px
  label-md:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: '500'
    lineHeight: 16px
  label-sm:
    fontFamily: Inter
    fontSize: 11px
    fontWeight: '600'
    lineHeight: 14px
rounded:
  sm: 0.25rem
  DEFAULT: 0.5rem
  md: 0.75rem
  lg: 1rem
  xl: 1.5rem
  full: 9999px
spacing:
  gutter: 1.25rem
  margin: 1.5rem
  space-xs: 0.25rem
  space-sm: 0.5rem
  space-md: 0.875rem
  space-lg: 1.25rem
  space-xl: 1.75rem
---

## Brand & Style

This design system establishes a clinical-grade ocular diagnostic environment tailored for ophthalmologists, optometrists, and health-worker administrators managing cataract screenings and retinal diagnostics. The personality balances surgical precision with humane, anxiety-reducing clarity.

The visual style blends **70% Apple-inspired minimalism** with **30% subtle soft tactile neumorphism**:
- **70% Apple Minimalism:** Unapologetic structural restraint, intentional breathing room, crisp visual hierarchy, refined typographic contrast, and pure content presentation.
- **30% Soft Tactile Neumorphism:** Reserved strictly for interactive tactile affordances—pill toggles, embedded scan triggers, and recessed input fields. Instead of the extreme, blurry neumorphism of the past, this design system uses surgical, dual-source ambient lighting: soft low-contrast base shadows coupled with microscopic top/left inner white highlights (1px border-highlight) that give cards and controls the physical presence of premium frosted medical hardware.

## Colors

The palette is engineered for high visual endurance under clinical ambient lighting, providing AAA accessibility while maintaining crisp diagnostic contrast.

- **Primary Accent (`#0284C7` Azure Focus):** Used for primary actions, active navigation indicator spines, key metrics, and high-priority interactive states.
- **Secondary Accent (`#10B981` Clinical Emerald):** Designated for normal diagnostics, verified AI screenings, completed patient statuses, and affirmative workflow triggers.
- **Tertiary Accent (`#0EA5E9` Precision Cyan):** Used for retinal scan targeting reticles, interactive progress meters, informational badges, and active session tags.
- **Surface Stack:**
  - `canvas`: `#F5F7FA` (ultra-soft neutral base that prevents clinical eye fatigue).
  - `surface-elevated`: `#FFFFFF` (pure optical white for diagnostic cards, camera preview mounts, and modals).
  - `surface-recessed`: `#EEF2F6` (slightly dipped tone for inputs, nested data wells, and table headers).
- **Functional Semantics:**
  - `critical`: `#EF4444` (retake scans, cancellation triggers, severe cataract alert).
  - `warning`: `#F59E0B` (pending clinical review, referral required).
  - `text-primary`: `#0F172A` (deep slate for uncompromised medical legibility).
  - `text-secondary`: `#64748B` (neutral metadata and measurement labels).
  - `border-subtle`: `rgba(226, 232, 240, 0.8)` with a pure white top-edge reflection.

## Typography

Typography prioritizes instantaneous scanning, high numeric legibility, and calm aesthetic restraint.

- **Typeface:** **Inter** serves as the system engine, echoing the clarity, tracking balance, and neutral geometric structure of Apple’s SF Pro.
- **Numbers & Data:** Tabular figures (`tnum`) must be enforced for all patient IDs, dates, time logs, and metric counters to ensure clean vertical alignment across diagnostic tables and KPI stat cards.
- **Hierarchy Rules:**
  - Metric values (`display-lg`) leverage tight negative letter-spacing (`-0.02em`) to project confidence and technological authority.
  - Section headers (`headline-sm`, `headline-md`) are kept restrained to semi-bold (`600`) to avoid aggressive visual weight.
  - Micro-labels (`label-sm`) use uppercase letter-spacing (`+0.04em`) when designating patient status or system tags.

## Layout & Spacing

The clinical layout utilizes an asymmetric persistent sidebar shell (240px width) coupled with a fluid multi-pane workspace:

- **Structural Composition:**
  - **Left Rail (Fixed 240px):** Application identity, primary navigation tabs with active vertical blue indicators, and docked user profile anchor.
  - **Center Clinical Canvas (Fluid):** Metric cards row, interactive analytical charts, screening queues, and report documentation panes.
  - **Right Triage Rail (320px–360px on Desktop):** Sticky queue showing real-time pending patient encounters, quick triage triggers, and notification feeds.
- **Grid & Alignment:**
  - Layout utilizes a 12-column subgrid within the main canvas using `gutter: 1.25rem`.
  - Inner card paddings maintain an internal rhythm of `space-md` (14px) for compact listings and `space-lg` (20px) for prominent diagnostic viewports.
- **Responsive Adaptations:**
  - **Desktop (>1280px):** 3-pane orchestration (Navigation + Canvas + Queue).
  - **Tablet / Clinical Cart (768px–1279px):** Right triage queue collapses into a slide-over drawer; search and action bars become persistent top items.
  - **Mobile (<768px):** Bottom sheet navigation; patient profiles stack above screening controls.

## Elevation & Depth

Visual hierarchy departs from harsh shadows, deploying a sophisticated hybrid of Apple-standard layered surfaces and soft, tactile neumorphic physics:

- **Elevated Diagnostic Cards:**
  - Background: `#FFFFFF`
  - Subtle Outer Ambient Shadow: `0 4px 20px -2px rgba(15, 23, 42, 0.05), 0 2px 6px -1px rgba(15, 23, 42, 0.02)`
  - Tactical Edge: `1px solid rgba(255, 255, 255, 0.9)` along the top, enclosed by an outer keyline `1px solid rgba(226, 232, 240, 0.7)`.
- **Recessed Tactile Wells (Inputs, Search, Filter Trays):**
  - Background: `#EEF2F6`
  - Inner Depth Shadow: `inset 0 2px 4px rgba(15, 23, 42, 0.04), inset 0 1px 2px rgba(15, 23, 42, 0.03)`
  - Edge: `1px solid rgba(203, 213, 225, 0.6)`
- **Interactive Tactile Push Elements:**
  - Resting: Light upward extrusion (`0 2px 4px rgba(2, 132, 199, 0.15)`).
  - Pressed / Active: Instant translation of 0.5px downward with an inner dampening shadow (`inset 0 2px 4px rgba(0, 0, 0, 0.1)`).
- **Floating Overlays & Popovers:**
  - Crisp high-diffusion blur: `backdrop-filter: blur(16px); background: rgba(255, 255, 255, 0.88); shadow: 0 12px 32px -4px rgba(15, 23, 42, 0.12)`.

## Shapes

The design system employs continuous curved geometry (`squircle-adjacent` corners) inspired by hardware casing:

- **Standard Containers & Cards (`rounded-lg` / `rounded-xl`):** `1rem` to `1.25rem` (16px–20px) radius for dashboard cards, retinal scan viewports, and table groupings.
- **Interactive Controls & Chips:** `0.625rem` (10px) to `0.75rem` (12px) for form inputs and table cells.
- **Pills (`full-rounded`):** Exclusively applied to status indicators (`Completed`, `Pending Review`, `Normal`), biometric counters, and segmented tab switches.
- **Retinal Image Mounts:** `rounded-2xl` with a crisp 1px inner bezel that replicates optical lens framing.

## Components

### Buttons & Interactive Controls
- **Primary Clinical Button:**
  - Surface: Linear gradient (`#0284C7` to `#0369A1`), white text, `rounded-xl`, padding `8px 18px`.
  - Depth: Top inner stroke `rgba(255, 255, 255, 0.25)` with soft drop glow `0 4px 12px rgba(2, 132, 199, 0.24)`.
- **Secondary / Tactile Ghost Button:**
  - Surface: `#FFFFFF` with `1px solid #E2E8F0`, slate text (`#334155`).
  - Active: Recesses softly into `#F1F5F9`.
- **Diagnostic Action Buttons (`Capture`, `Retake`):**
  - High-affordance pills with dual icons and high-contrast color coding (`#10B981` capture, `#EF4444` retake).

### Status Pills & Chips
- **Semantic Badges:**
  - Completed / Normal: `#ECFDF5` background, `#059669` text, `1px solid rgba(16, 185, 129, 0.2)`.
  - Pending Review: `#FFFBEB` background, `#D97706` text, `1px solid rgba(245, 158, 11, 0.2)`.
  - Referral Needed: `#FEF2F2` background, `#DC2626` text, `1px solid rgba(239, 68, 68, 0.2)`.

### Input Fields & Search Wells
- **Clinical Search Bar:**
  - Recessed neumorphic well (`#EEF2F6`), `rounded-xl`, inset shadow `inset 0 1px 3px rgba(15, 23, 42, 0.05)`.
  - Subtle magnifying glass icon in `#94A3B8`, transitioning to `#0284C7` on focus ring `0 0 0 3px rgba(14, 165, 233, 0.2)`.

### Diagnostic & Metric Cards
- **Overview Stat Cards:**
  - Pure white base with `rounded-xl`, displaying KPI quantity, micro delta badge (`+10.2%`), and subtle circular progression rings.
- **Retinal Scan Viewport Component:**
  - Dual-window layout (Left Eye / Right Eye) housing circular fundus image displays.
  - Integrated overlay markers for optic disc and lens density heatmaps.
  - Border framing featuring an optical matte finish: `#0F172A` deep backing with a glowing cyan crosshair overlay.

### Tables & Patient Rows
- Crisp, hairline separators (`rgba(241, 245, 249, 1)`) with alternating hover highlight in `#F8FAFC`.
- Action cell featuring micro-icon buttons for quick diagnostic review and report export.
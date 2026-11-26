# PeekSee Operator Quick Guide

One page for the Health Worker running the screening workflow. Target:
the full workflow in under 150 seconds per patient.

## Before the first patient

- Sign in at the **Health Worker Portal**.
- Check the top bar: no red offline banner, no amber mock banner.
- Settings → Session / Device shows your device. Sign out of any device you
  do not recognize.

## The screening workflow (one eye at a time)

1. **Patient ID** — Patients → New Patient (walk-in) or search the
   directory, then **Start Screening**. Choose the eye.
2. **Preparation** — seat the patient, chin rest, dim the room, explain the
   brief white flash. Continue.
3. **Alignment (IR)** — the infrared light comes on; center the eye in the
   viewport. Confirm alignment when it looks right.
4. **Capture** — one tap takes **three exposures** (temporal averaging);
   the progress bar shows 1/3 → 2/3 → 3/3. **Retake** if the eye moved.
5. **Proceed to analysis** — the device preprocesses and runs the AI model.
   Never works while offline (the camera is on the device).
6. **Result** — classification badge (Normal / Referral Needed /
   Inconclusive), confidence, images, and the recommendation. The result is
   **preliminary — not a diagnosis**. It must be reviewed by an
   ophthalmologist.
7. **Screen the other eye** in the same session — use the **Screen Left Eye (OS)** /
   **Screen Right Eye (OD)** button on the result (it reads *Continue* or
   *Review* once that eye is started), or the eye tabs at the top — then
   **Finish Screening**. Both eyes stay in one screening and one report. If
   a captured eye has no AI result yet, Finish asks you to confirm first.

## Timings

The timer in the header counts against the 150 s target (warn-only — it
never blocks the workflow). The results page shows per-stage timings and the
total.

## Offline (the browser lost the device)

- The amber→red banner appears. **Registration and record edits still work**
  — they are saved on this device and sync automatically when the connection
  returns (records show a Pending badge until then). Capture and analysis
  need the device.

## Reports & printing

On the finished results page: **Preview / Download / Print** per report.
Printer trouble shows in the printer panel — try again after checking the
printer is on and connected.

## Troubleshooting quick list

| Problem | Do this |
|---|---|
| Red offline banner | Move closer / reconnect Wi-Fi to the device's hotspot; queued changes sync automatically |
| "Camera unavailable" | Check the camera cable; ask the admin to run `libcamera-hello --list-cameras` |
| "Vision sidecar not reachable" | Admin: `sudo systemctl status peeksee-sidecar` |
| Print failed | Printer off/out of paper; check the printer panel, then retry |
| Over-target timer | Warn-only — continue; slow captures usually mean the patient moved |
| Forgot password | Ask an Administrator — they issue a temporary password (no email reset) |

Full details: `docs/manuals/TROUBLESHOOTING.md`.

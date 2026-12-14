# Hardware notes — Raspberry Pi 5 + camera + LEDs

Status: Phase 2. **Everything below is UNVERIFIED until tested on the device.**

## Camera

- IMX219 NoIR, CSI port.
- Preview: `libcamera-vid -t 0 --width 640 --height 480 --framerate 15 --codec mjpeg --output - --nopreview`
  (implemented in `backend/src/services/camera/raspberrypi.ts`).
- Capture: `libcamera-still -o <path> --width 3280 --height 2464 --nopreview -t 1 --quality 95`.

## Illumination LEDs (IR + white)

- **pigpio does not support the Raspberry Pi 5** — this project does not use it.
- We use the **kernel PWM overlay + sysfs** interface (implemented in
  `backend/src/services/gpio/raspberrypi.ts`).

### Overlay configuration

Add to `/boot/firmware/config.txt`:

```
dtoverlay=pwm-2chan
```

On the Pi 5 (RP1 PWM), `pwm-2chan` exposes:

| Channel | sysfs path (chip may vary) | GPIO | Purpose |
|---|---|---|---|
| `pwm0` | `/sys/class/pwm/pwmchip2/pwm0` | **GPIO 18** | White (6500K) LED driver — capture illumination |
| `pwm1` | `/sys/class/pwm/pwmchip2/pwm1` | **GPIO 19** | IR (850 nm) LED driver — alignment illumination |

PWM period: 1,000,000 ns (1 kHz). Duty cycle = period × intensity%.

> ⚠️ **UNVERIFIED**: the exact pwmchip number (`pwmchip2`) and the 18/19 mapping
> must be confirmed on the device (`ls /sys/class/pwm/`). If the chip is
> numbered differently, set `PWM_CHIP` in the environment.

### Environment

```
GPIO_MODE=raspberrypi      # mock | raspberrypi
PWM_CHIP=pwmchip2          # sysfs chip name
PWM_PERIOD_NS=1000000      # 1 kHz
# ILLUMINATION_SAFETY_PROFILE=...   # see "Physical illumination lock" — none exists yet
```

### Physical illumination lock (fail-closed)

`GPIO_MODE=raspberrypi` does **not** by itself enable the LEDs. Unless
`ILLUMINATION_SAFETY_PROFILE` points to a complete profile, the backend uses a
**locked** provider (`backend/src/services/gpio/illuminationSafety.ts`):

- it never opens the PWM sysfs tree (no export, no duty-cycle write);
- every on-command (`/api/gpio/mode` IR/white, `/api/gpio/intensity`,
  `PUT /api/system/device/leds`, `POST /api/system/device/leds/flash`, the
  capture illumination sequence) returns `409 ILLUMINATION_NOT_VALIDATED`
  with the list of missing requirements; "off" is a no-op;
- the start-up log warns `PHYSICAL ILLUMINATION LOCKED`, and the Screening
  Session shows "Locked · not validated" with no LED command buttons.

`HARDWARE_MODE=mock` with `GPIO_MODE=raspberrypi` is refused at start-up (a
simulated camera never drives real LEDs). `HARDWARE_MODE=pi-camera-only`
still requires `GPIO_MODE=mock`, and its four `ILLUMINATION_DISABLED` route
refusals are unchanged.

A profile is a JSON **record** of validation done elsewhere. It must contain
all of:

| Field | Content |
|---|---|
| `hardware` | Interface PCB revision, IR LED part, white LED part |
| `electricalValidation` | report reference, date, validated by |
| `opticalSafetyValidation` | standard applied (e.g. the ophthalmic light-hazard standard the panel accepts), report reference, date, validated by |
| `independentHardwareCutoff` | the fail-off mechanism that does **not** depend on this software, report reference, date, validated by |
| `limits.ir`, `limits.white` | `maxDutyPct` and `maxOnMs` **taken from the validation measurements** |

No default limits exist in the code, and none may be guessed. With a complete
profile the software additionally refuses levels above `maxDutyPct`, lowers a
stored level to the ceiling before a LED lights, cuts each LED off after
`maxOnMs`, aborts a capture whose white illumination outlasts
`limits.white.maxOnMs` (`ILLUMINATION_TIMEOUT`), and leaves both LEDs off after
any failure. These are software safeguards **on top of** the independent
hardware cutoff, never a replacement: a software timer cannot turn LEDs off if
the process, the Pi or the PWM driver fails.

> ⚠️ **Status (2026-12-14): incomplete.** No electrical validation, no
> optical-safety measurement, no independent hardware fail-off and no
> validated limits exist. Physical illumination stays locked; keep the LEDs
> physically disconnected from the Interface PCB until all of the above is
> done. The test suite uses clearly labelled **synthetic** limits only to
> exercise the enforcement mechanics.

Channel/period overrides are code constants in
`backend/src/services/gpio/raspberrypi.ts` (DEFAULTS) and can be promoted to
env vars if the device numbering differs.

### Failure behavior

If the PWM sysfs tree is missing (overlay not loaded), every GPIO route
returns `503 { code: "GPIO_UNAVAILABLE" }`; the UI shows an error state on the
session page and the app keeps running. GPIO failure never crashes the backend.

## Wiring (provisional, unverified)

- White LED driver input ← GPIO 18 (PWM0), series resistor per driver spec.
- IR LED driver input ← GPIO 19 (PWM1), series resistor per driver spec.
- Common ground with the Pi.
- The capture sequence: IR on → operator confirms alignment in the preview →
  white on → `libcamera-still` capture → IR restored.

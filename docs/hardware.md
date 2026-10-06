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
```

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

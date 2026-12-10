# MacBook frontend → Raspberry Pi backend (development)

Develop the React frontend on the Mac with hot reload while the Screening Session uses the
**Pi's** backend, IMX219 NoIR camera, Python sidecar (`/pupil`) and GPIO service.

```
Mac browser ──► Mac Vite :5173 ──(proxy /api, /socket.io)──► Pi Express :3000 ──► rpicam (IMX219)
                 (HMR only)                                       │            └─► sidecar :8400 (/pupil, /infer)
                                                                  └─► GPIO service (mock in pi-camera-only)
```

- One backend: the Pi's. The Mac backend is **not** started, so the Mac database is untouched,
  and the Pi keeps its own database. Nothing is copied or merged between the two.
- No camera code runs on the Mac. It's the same `rpicam` provider as when the app is opened on the Pi.
- Proxy code: `frontend/devProxy.ts`. `changeOrigin` stays `false` so the backend's CSRF guard
  (`backend/src/middleware/sameOrigin.ts`) and the host-only session cookie work through the proxy.

## On the Pi

```bash
cd ~/peeksee                      # wherever the repo lives on the Pi
grep -E '^(HARDWARE_MODE|GPIO_MODE|INFERENCE_MODE|COOKIE_SECURE)=' .env
#   expect HARDWARE_MODE=pi-camera-only, GPIO_MODE=mock (LED hardware not yet validated)
npm run dev:backend               # backend only; the Pi's own Vite isn't needed
curl -s http://127.0.0.1:3000/api/meta     # camera.cameraOnly: true, browserSources: false
curl -s http://127.0.0.1:8400/health       # sidecar (start it as you normally do on the Pi)
curl -s http://127.0.0.1:3000/api/camera/status
hostname -I                       # note the LAN IP in case mDNS (.local) doesn't resolve
```

The Pi backend's accounts are the ones you sign in with. The Mac's accounts don't exist on the Pi.

## On the Mac

Either set the target for one run:

```bash
PEEKSEE_BACKEND_URL=http://raspberry5.local:3000 npm run dev:frontend
```

or keep it in `frontend/.env.local` (git-ignored by `*.local`; never commit it):

```
PEEKSEE_BACKEND_URL=http://raspberry5.local:3000
```

then run `npm run dev:frontend`. **Don't use `npm run dev`**, because that also starts the Mac backend.
Vite prints the target on startup:
`[peeksee] PEEKSEE_BACKEND_URL: /api + /socket.io → http://raspberry5.local:3000 …`

Check: `curl -s http://localhost:5173/api/meta` should show the Pi's modes.

Unset the variable (or delete `.env.local`) to return to the default: `/api` → `http://localhost:3000`.

## What the UI shows

| Backend reports | Camera label | Illumination panel |
|---|---|---|
| `pi-camera-only` | "Pi camera · camera-only · Development / Not for clinical use"; no source picker | "Not used" (GPIO never called) |
| `mock` | source picker "Unit camera (mock) / Webcam / Test image" | "Simulated · mock GPIO" |
| `raspberrypi` + real GPIO | "Unit camera (Pi IMX219)" | "Active · raspberrypi" |
| unreachable | warning note; preview fails with "Cannot reach the PeekSee backend at …" | Unavailable |

If the Pi is offline the proxy answers **502 `BACKEND_UNREACHABLE`** (JSON), never an empty 500.
The live preview reconnects 3 times and then shows the reason. Pupil guidance says
"cannot reach the PeekSee unit" and is never replaced by a simulated detection.

## Safety

- Camera-only captures are never releasable (enforced on the backend for every `NODE_ENV`).
- Don't set `GPIO_MODE=raspberrypi` / `HARDWARE_MODE=raspberrypi` until the LED driver, GPIO
  mapping, current limits, fail-safe off and ocular exposure have been validated (gap G-C4).
- First capture tests: a non-human target only.

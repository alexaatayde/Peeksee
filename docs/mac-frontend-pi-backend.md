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

**The backend must use the sidecar's address.** `npm run dev:backend` reads only `backend/.env`
(not `/etc/peeksee/peeksee.env`). Without `SIDECAR_URL` there it uses TCP `http://127.0.0.1:8400`.
If uvicorn was started with `--uds /run/peeksee/sidecar.sock`, add
`SIDECAR_URL=http://unix:/run/peeksee/sidecar.sock:` to `backend/.env` and restart the backend.
At start-up the backend logs `vision sidecar reachable` or `vision sidecar NOT reachable`, with the
transport (`unix-socket` / `tcp`) and target it used.

| Pupil guidance message | Backend code | Meaning |
|---|---|---|
| "cannot connect to its vision service" | `PUPIL_SIDECAR_UNREACHABLE` (503) | Nothing at `SIDECAR_URL`: sidecar stopped, or the address doesn't match (log shows the OS error code, e.g. `ECONNREFUSED`, `ENOENT`) |
| "responding too slowly" | `PUPIL_TIMEOUT` (504) | Sidecar connected but no answer within 2 s |
| "does not support it" | `PUPIL_UNSUPPORTED` (501) | Sidecar answered 404/405 for `/pupil` (older build) |
| "could not read the last frame" | `PUPIL_FAILED` (502) | Sidecar error or unusable reply for one frame; never shown as a detection |

Each kind is logged once when it starts and once when guidance recovers, not once per frame.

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
| unreachable (`PEEKSEE_BACKEND_URL` set) | **"Raspberry Pi disconnected"** alert; no preview, Capture disabled, no source picker | — |

If the Pi is offline the proxy answers **502 `BACKEND_UNREACHABLE`** (JSON), never an empty 500.
It never falls back to the local backend. While the dev server targets the Pi, the Screening
Session asks `/api/meta` every 4 s. If the unit stops answering, the session shows **Raspberry Pi disconnected**,
stops the live preview and disables capture. When the unit answers again, it re-reads the unit's modes and
reconnects the preview. If the Pi is already down when a session opens, the page shows "Waiting for
the Raspberry Pi…" instead of an error. It loads the session once, as soon as the unit answers again, without
a browser refresh. Real errors from the unit, such as 404, are shown as before and are not retried. Pupil guidance says "cannot reach the PeekSee unit" and is never
replaced by a simulated detection.

## Which backend am I on? (developer line)

The dev server (`npm run dev:frontend`) shows a **Developer** line at the top of the Screening
Session. Production builds never show it.

| Setup | Developer line |
|---|---|
| `PEEKSEE_BACKEND_URL` → Pi, answering, `/api/meta` `host.raspberryPi: true` | `Backend: Raspberry Pi unit · raspberry5.local:3000 · HARDWARE_MODE=pi-camera-only · connected` |
| `PEEKSEE_BACKEND_URL` → Pi, not answering | `… · disconnected` + the **Raspberry Pi disconnected** alert |
| `PEEKSEE_BACKEND_URL` → a backend that is not on a Pi | `Backend: remote … · NOT a Raspberry Pi` |
| `PEEKSEE_BACKEND_URL` → a Pi that runs code from before this change (no `host` in `/api/meta`) | `… · Raspberry Pi not confirmed` |
| unset (local development) | `Backend: local development (this computer) · localhost:3000 · HARDWARE_MODE=mock · simulated camera, not the Raspberry Pi` |

The words "Raspberry Pi unit" need **both** a configured remote target and the backend's own report
that it runs on a Raspberry Pi (`/proc/device-tree/model`). A local backend is always shown as
"local development". If it is configured for the Pi camera on a Mac, the line says so.
Webcam and test-image sources are offered only by a local backend in `HARDWARE_MODE=mock`. They are
never offered while the dev server targets a remote unit.

## Safety

- Camera-only captures are never releasable (enforced on the backend for every `NODE_ENV`).
- **No illumination commands in camera-only mode.** The backend refuses `POST /api/gpio/mode`,
  `POST /api/gpio/intensity`, `PUT /api/system/device/leds` and `POST /api/system/device/leds/flash`
  with **409 `ILLUMINATION_DISABLED`** when `HARDWARE_MODE=pi-camera-only`, before any GPIO driver call.
  The Screening Session sends LED commands and shows LED controls only when the hardware mode is
  known and LED-capable (`raspberrypi`, or `mock` for simulation). With a remote unit, the unit
  must also be connected, and its modes must have been read again since the last reconnect.
  Unknown, stale or disconnected means disabled. A previous LED state is never restored automatically.
- Don't set `GPIO_MODE=raspberrypi` / `HARDWARE_MODE=raspberrypi` until the LED driver, GPIO
  mapping, current limits, fail-safe off and ocular exposure have been validated (gap G-C4).
- First capture tests: a non-human target only.

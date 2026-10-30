# HTTPS on an offline Pi — proposal

**Status: proposal, nothing implemented.** Target: every device talks to PeekSee over HTTPS; plain
HTTP is for bench testing only. **Decide [where patients view results](#first-decision-where-do-patients-view-results)
first:** it decides which certificate plan below applies.

## Why HTTPS matters here (not just "best practice")

- **Offline mode needs a secure context.** Browsers expose the service worker (offline app shell)
  and `crypto.subtle` (the encrypted offline queue in IndexedDB) only on HTTPS or `localhost`.
  Over `http://<pi>:3000`, staff tablets and phones lose offline registration.
- **Session cookies:** with `COOKIE_SECURE=true` the browser only sends the session cookie over
  HTTPS, so it can't be read on the Pi's Wi-Fi.
- Patient data (names, results, PDFs) crosses the network.

## First decision: where do patients view results?

The release workflow makes a result visible "in the Patient portal" once staff release it. Where
that portal lives decides how patients connect, and so how HTTPS works for them. **Staff devices
are unaffected:** they always work on the Pi's local network (Option A below).

### Option 1 — Local only: patients view results on the Pi's hotspot

Patients open the portal on their phone while connected to the Pi's Wi-Fi at the health center.
Everything stays on the Pi.

| Pros | Cons |
|---|---|
| Works with no internet at all, matching the offline-first design. | Patients can't see results from home: they have to come back, or rely on the printed sheet. |
| No extra server, hosting cost or second system to secure. | HTTPS for patient phones needs the local CA installed on each phone (Option A). That's a big ask for patients, a support burden, and a risk if the CA key leaks. Without it, phones get certificate warnings. |
| Patient data never leaves the device (simplest Data Privacy Act position). | "Appears automatically in the portal" only helps if the patient is on site. |
| Nothing to sync, no data consistency issues. | Realistically, most patients will use the printed sheet or a staff device to view results. |

### Option 2 — Online Patient portal server; the Pi syncs released results to it

A small internet server hosts the Patient portal. When the Pi has internet, it pushes **released**
results (and their PDFs) to that server. Patients sign in from home.

| Pros | Cons |
|---|---|
| Patients see results from anywhere, as soon as the Pi has synced. | A new system to build, host, pay for, monitor and secure (it holds health data on the internet). |
| Normal public HTTPS on the server (Let's Encrypt): **no setup on patient phones**. | Sync to design: one-way push of released results only; account creation and passwords in two places; retries; deleting or correcting data upstream. |
| Fits the release workflow well: only `released` results ever leave the Pi; `pending_review` never syncs. | Results reach patients only after the Pi next gets internet. |
| Email links and notifications can point at the online portal, which is reachable from home. | Privacy obligations grow: hosting location, data processing agreement, encryption at rest, breach handling, retention. |
| The Pi stays the source of truth and keeps working offline. | The Pi needs credentials to push to the server (another secret to protect). Post-release corrections (`_v1 → _v2`) must propagate. |

### Also considered — remote access to the Pi itself (tunnel)

Expose the Pi to the internet through a tunnel (e.g. Cloudflare Tunnel or Tailscale Funnel), with
a public certificate at the tunnel edge. There's no second system, but patients can only reach
results while that particular Pi is powered and online, and a clinical device becomes reachable
from the internet. **Not recommended.**

### What each choice means for HTTPS

| Choice | Staff devices + kiosk | Patient phones |
|---|---|---|
| **Option 1 (local only)** | Option A (local CA) | Option A (CA on each phone), or no phone access: kiosk, staff device or printed sheet. |
| **Option 2 (online server)** | Option A (local CA) on the Pi | The online server's own public certificate. The Pi needs no public certificate. |

Option B below (a public certificate **on the Pi**) only matters if patients must use their phones
on the hotspot **without** installing a CA, and the unit gets internet often enough to renew.

## Local setup on the Pi (staff devices, and patients under Option 1)

```
phone / tablet / kiosk ──HTTPS:443──▶ Caddy (TLS, on the Pi) ──HTTP──▶ Express 127.0.0.1:3000
```

1. **One fixed name and address.** The Pi runs its own hotspot (NetworkManager) with a fixed IP,
   e.g. `10.42.0.1`. Its DNS (dnsmasq, built into the NetworkManager hotspot) answers
   `peeksee.lan → 10.42.0.1`. Avoid relying on `peeksee.local` (mDNS): Android support is patchy.
2. **TLS terminates in Caddy** (`apt install caddy`), reverse-proxying to Express. Caddy also
   proxies the Socket.IO WebSocket and the MJPEG camera stream with no extra config. Express keeps
   listening on 3000 for the kiosk on `localhost`.
3. **The certificate** comes from Option A (names `peeksee.lan` + `10.42.0.1`) or Option B (a real
   public domain only; see below).

### Option A — Local PeekSee CA (works fully offline) ✅ staff devices and kiosk

- Create a **PeekSee root CA once, on a laptop, not on the Pi**: e.g. `mkcert`, or `openssl`
  (RSA 3072 / ECDSA P-256, 10-year root). Keep the CA key offline (password manager or USB in a safe).
- Issue a **server certificate** for `peeksee.lan` + `10.42.0.1` (EKU serverAuth), valid
  **≤ 825 days** (iOS limit; we suggest 1 year with a calendar reminder), and copy only
  `cert.pem` + `key.pem` to `/etc/peeksee/tls/` (mode 600, owner `caddy`).
- Caddyfile:
  ```
  peeksee.lan, 10.42.0.1 {
      tls /etc/peeksee/tls/cert.pem /etc/peeksee/tls/key.pem
      reverse_proxy 127.0.0.1:3000
  }
  ```
- **Device setup (once per device):** install the root CA certificate (`peeksee-root.crt`, the
  public part only):
  - **iPad / iPhone:** open the `.crt` (AirDrop, email, or download from the Pi) → *Settings →
    General → VPN & Device Management* → install the profile → *Settings → General → About →
    Certificate Trust Settings* → enable full trust for "PeekSee Root CA".
  - **Android (Chrome):** *Settings → Security → More security settings → Encryption & credentials
    → Install a certificate → CA certificate* → pick the file. Chrome trusts user-installed CAs.
  - **Windows / ChromeOS tablets:** import into "Trusted Root Certification Authorities" or
    *Settings → Privacy and security → Manage certificates → Authorities*.
  - **The Pi's own kiosk browser:** add the CA to the system store
    (`/usr/local/share/ca-certificates/` + `update-ca-certificates`) and Chromium's NSS DB
    (`certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n PeekSee -i peeksee-root.crt`).
- Serve the public `peeksee-root.crt` plus a one-page "how to install" at
  `http://10.42.0.1/ca` (HTTP is fine for this one public file; show its SHA-256 fingerprint so
  staff can check it).

**Trade-off:** asking **patients** to install a root CA on personal phones is a big ask, and a risk
if the CA key ever leaks.

### Option B — Public certificate on the Pi (only if patients must use phones on the hotspot without a CA)

**Let's Encrypt (or any public CA) can't issue a certificate for `peeksee.lan`, `.local` names or
private IPs like `10.42.0.1`.** It only issues for a **real public domain you control.** So this
option needs all of the following:

1. **A real domain**, e.g. `pi1.peeksee.ph` (one name per unit).
2. **Local DNS on the hotspot**: dnsmasq answers `pi1.peeksee.ph → 10.42.0.1`, so phones on the
   Pi's Wi-Fi reach the Pi under that public name. Patients must use that name, not `peeksee.lan`.
3. **The DNS-01 challenge** (Caddy with the DNS provider's plugin): the Pi proves control of the
   domain through the DNS provider's API. Nothing on the internet needs to reach the Pi, but the
   Pi stores a **DNS API token** (another secret, scoped to that one record if the provider allows it).
4. **Internet for issuance and for every renewal.** Certificates last ≤ 90 days; Caddy renews about
   30 days before expiry. A unit offline for longer ends up with an expired certificate, and phones
   show a hard error that patients can't click through. Fallback: Option A.

Phones need no setup, because the certificate is publicly trusted. Caddy can serve both names at
once: `peeksee.lan` with the local-CA certificate for staff, and `pi1.peeksee.ph` with the public one.

## `COOKIE_SECURE` and related settings per mode

| Mode | URL devices use | `COOKIE_SECURE` | `APP_BASE_URL` | Notes |
|---|---|---|---|---|
| **Production (HTTPS)** | `https://peeksee.lan` (A) / `https://pi1.peeksee.ph` (B) | `true` | the URL patients use (local name, public name, or the online portal under Option 2) | Offline mode works on tablets. Kiosk may still use `http://localhost:3000` (`localhost` counts as secure). |
| **Bench (HTTP)** | `http://<pi-ip>:3000` | `false` | `http://<pi-ip>:3000` | Secure cookies would never be sent over HTTP, so sign-in would fail. Offline mode does **not** work on other devices. Never with real patients. |
| **Development (laptop)** | `http://localhost:5173` | `false` | `http://localhost:5173` | Unchanged. |

## Small code follow-ups (when this is implemented)

- `app.set('trust proxy', 'loopback')` so rate limiting and audit logs see real client IPs behind
  Caddy (today it is `false`, so every request would appear to come from 127.0.0.1).
- Optional `HOST` setting to bind Express to `127.0.0.1` in HTTPS mode, so nobody bypasses TLS via
  `:3000` on the Wi-Fi.
- HSTS: Helmet already sends `Strict-Transport-Security: max-age=31536000; includeSubDomains`.
  Browsers ignore it over HTTP, but once a device has opened `https://peeksee.lan` it refuses plain
  HTTP for that name for a year. That is fine in production, but use a different name (or the IP) for
  HTTP bench units.

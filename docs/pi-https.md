# HTTPS on an offline Pi — proposal

**Status: proposal, nothing implemented.** Target: every device talks to the Pi over HTTPS.
Plain HTTP is for bench testing only.

## Why HTTPS matters here (not just "best practice")

- **Offline mode needs a secure context.** Browsers expose the service worker (offline app shell)
  and `crypto.subtle` (the encrypted offline queue in IndexedDB) only on HTTPS or `localhost`.
  Over `http://<pi>:3000`, staff tablets and phones lose offline registration.
- **Session cookies:** with `COOKIE_SECURE=true` the browser only sends the session cookie over
  HTTPS, so it can't be read on the Pi's Wi-Fi.
- Patient data (names, results, PDFs) crosses the Pi's Wi-Fi.

## Recommended setup

```
phone / tablet / kiosk ──HTTPS:443──▶ Caddy (TLS, on the Pi) ──HTTP──▶ Express 127.0.0.1:3000
```

1. **One fixed name and address.** The Pi runs its own hotspot (NetworkManager) with a fixed IP,
   e.g. `10.42.0.1`. Its DNS (dnsmasq, built into the NetworkManager hotspot) answers
   `peeksee.lan → 10.42.0.1`. Avoid relying on `peeksee.local` (mDNS): Android support is patchy.
2. **TLS terminates in Caddy** (`apt install caddy`), reverse-proxying to Express. Caddy also
   proxies the Socket.IO WebSocket and the MJPEG camera stream with no extra config. Express keeps
   listening on 3000 for the kiosk on `localhost`.
3. **The certificate** comes from one of the two options below. Its SANs list `peeksee.lan` and
   `10.42.0.1`.

### Option A — Local PeekSee CA (works fully offline) ✅ recommended for staff devices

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

**Trade-off:** asking **patients** to install a root CA on personal phones is a big ask, and a
risk if the CA key ever leaks. So use Option A for **staff devices** and the kiosk.

### Option B — Public certificate via DNS-01 (no device setup) — for patient phones

- Register a real domain, e.g. `pi1.peeksee.ph`. Its public DNS can point anywhere; on the
  hotspot, dnsmasq answers `pi1.peeksee.ph → 10.42.0.1`.
- Caddy obtains a Let's Encrypt certificate with the **DNS-01** challenge (Caddy DNS plugin for the
  domain's DNS provider). Nothing needs to reach the Pi from the internet.
- **Needs internet periodically:** certificates last ≤ 90 days and Caddy renews about 30 days
  before expiry. A unit that stays offline longer than that ends up with an expired certificate,
  and phones show a hard error. Fallback: Option A.
- Phones need no setup: the certificate is publicly trusted.

### Recommendation

- **Kiosk + staff tablets:** Option A (always works offline).
- **Patient phones:** Option B where the unit gets internet at least monthly. Otherwise patients use
  the portal when the unit is online, and receive the printed patient sheet in the meantime.
- Both can run together: Caddy serves `peeksee.lan` with the local-CA cert and `pi1.peeksee.ph`
  with the public cert.

## `COOKIE_SECURE` and related settings per mode

| Mode | URL devices use | `COOKIE_SECURE` | `APP_BASE_URL` | Notes |
|---|---|---|---|---|
| **Production (HTTPS)** | `https://peeksee.lan` (A) / `https://pi1.peeksee.ph` (B) | `true` | that HTTPS URL | Offline mode works on tablets. Kiosk may still use `http://localhost:3000` (`localhost` counts as secure). |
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

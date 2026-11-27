# HTTPS plan — online Patient portal + offline Pi

**Status: decided (2026-10-30), not implemented yet.** Patients use an **online** Patient portal;
staff work on the Pi at the health center, offline-capable. See `architecture-online.md` (Option A,
hybrid) for the overall design. Plain HTTP is for bench testing only.

| Who | Connects to | HTTPS |
|---|---|---|
| Patients (phones, at home or anywhere) | Online portal, e.g. `https://portal.peeksee.ph` | **Public domain + Let's Encrypt**: nothing to install on phones |
| Staff tablets, kiosk (at the health center) | The Pi, `https://peeksee.lan` | **Local PeekSee certificate authority (CA)**, installed once per staff device |
| The Pi itself (sync) | Online portal server API | Public certificate of the server; the Pi needs a correct clock |

## Why HTTPS matters here (not just "best practice")

- **Offline mode needs a secure context.** Browsers expose the service worker (offline app shell)
  and `crypto.subtle` (the encrypted offline queue in IndexedDB) only on HTTPS or `localhost`.
  Over `http://<pi>:3000`, staff tablets lose offline registration.
- **Session cookies:** with `COOKIE_SECURE=true` the browser only sends the session cookie over HTTPS.
- Patient data (names, results, PDFs) crosses Wi-Fi and the internet.

## 1. Online Patient portal: public domain + Let's Encrypt

- **Domain:** a real public domain you control, e.g. `portal.peeksee.ph`, pointing at the portal
  server.
- **Certificate:** Let's Encrypt, issued and renewed automatically by the reverse proxy (Caddy or
  nginx + certbot) with the standard HTTP-01 / TLS-ALPN challenge. That works because the server is
  on the internet. Renewal is automatic (certificates last ≤ 90 days).
- **HSTS:** on (Helmet already sends `Strict-Transport-Security`). Add the domain to the HSTS preload
  list only once you're sure every subdomain is HTTPS.
- **Cookies:** `COOKIE_SECURE=true`. `APP_BASE_URL=https://portal.peeksee.ph`, so verification and
  password-reset links in emails point at the portal.
- **Email:** sent by the portal server (it's online), through a transactional email provider.

## 2. The Pi: local certificate authority for staff devices

```
staff tablet / kiosk ──HTTPS:443──▶ Caddy (TLS, on the Pi) ──HTTP──▶ Express 127.0.0.1:3000
```

1. **One fixed name and address.** The Pi runs its own hotspot (NetworkManager) with a fixed IP,
   e.g. `10.42.0.1`. Its DNS (dnsmasq, built into the NetworkManager hotspot) answers
   `peeksee.lan → 10.42.0.1`. Avoid relying on `peeksee.local` (mDNS): Android support is patchy.
2. **TLS terminates in Caddy** (`apt install caddy`), reverse-proxying to Express. Caddy also
   proxies the Socket.IO WebSocket and the MJPEG camera stream with no extra config. Express keeps
   listening on 3000 for the kiosk on `localhost`.
3. **Certificate from the PeekSee CA:**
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
4. **Staff device setup (once per device):** install the root CA certificate (`peeksee-root.crt`,
   the public part only):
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
   - Serve the public `peeksee-root.crt` plus a one-page "how to install" at `http://10.42.0.1/ca`
     (HTTP is fine for this one public file; show its SHA-256 fingerprint so staff can check it).
5. **Patients don't connect to the Pi,** so no patient phone needs the PeekSee CA. A public
   certificate on the Pi isn't needed. It would need a public domain, local DNS, a DNS API token on
   the Pi and regular internet for renewals, and with the online portal there's no reason for it.

## 3. Pi → portal server (sync)

- The Pi connects **out** to `https://portal.peeksee.ph` and verifies the server's public
  certificate with the normal system CA store. No inbound ports on the Pi.
- The Pi authenticates with its own **device credential** (client certificate / mTLS preferred),
  issued at setup and revocable (see `architecture-online.md` A.3).
- **Correct time is required:** certificate checks fail on a wrong clock. The Pi has no network time
  while offline, so fit the Pi 5 RTC battery and let NTP correct the clock whenever it is online.

## `COOKIE_SECURE` and related settings per mode

| Mode | URL | `COOKIE_SECURE` | `APP_BASE_URL` | Notes |
|---|---|---|---|---|
| **Online portal (production)** | `https://portal.peeksee.ph` | `true` | `https://portal.peeksee.ph` | Patients. Email links point here. |
| **Pi (production)** | `https://peeksee.lan` | `true` | `https://portal.peeksee.ph` (patient email links go to the portal) | Staff only. Kiosk may still use `http://localhost:3000` (`localhost` counts as secure). Offline mode works on tablets. |
| **Pi bench (HTTP)** | `http://<pi-ip>:3000` | `false` | `http://<pi-ip>:3000` | Secure cookies would never be sent over HTTP, so sign-in would fail. Offline mode does **not** work on other devices. Never with real patients. |
| **Development (laptop)** | `http://localhost:5173` | `false` | `http://localhost:5173` | Unchanged. |

## Small code follow-ups (when this is implemented)

- `app.set('trust proxy', 'loopback')` on the Pi (and the equivalent on the portal) so rate limiting
  and audit logs see real client IPs behind the proxy (today it is `false`).
- Optional `HOST` setting to bind Express to `127.0.0.1` on the Pi, so nobody bypasses TLS via
  `:3000` on the Wi-Fi.
- HSTS: Helmet already sends `Strict-Transport-Security: max-age=31536000; includeSubDomains`. Once
  a device has opened `https://peeksee.lan` it refuses plain HTTP for that name for a year, so use a
  different name (or the IP) for HTTP bench units.

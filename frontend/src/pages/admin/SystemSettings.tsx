import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import logoUrl from '../../assets/peeksee-logo.png';
import { IcEye, IcImage, IcLock, IcSettings } from '../../components/admin/icons';
import { Note, PageTop, PanelHeader, SwitchRow, Toggle } from '../../components/admin/ui';
import { ApiError, api, get } from '../../lib/api';
import type { PortalSettings, SystemSettingsResponse } from '../../lib/types';
import { useMeta } from '../../stores/meta';

type Logo = SystemSettingsResponse['branding']['logo'];
const MAX_LOGO_BYTES = 300 * 1024;

function readLogo(file: File): Promise<NonNullable<Logo>> {
  return new Promise((resolve, reject) => {
    if (file.type !== 'image/png' && file.type !== 'image/jpeg') return reject(new Error('Choose a PNG or JPEG image.'));
    if (file.size > MAX_LOGO_BYTES) return reject(new Error('The logo must be 300 KB or smaller.'));
    const reader = new FileReader();
    reader.onload = () => resolve({ mime: file.type as 'image/png' | 'image/jpeg', b64: String(reader.result).replace(/^data:[^,]+,/, '') });
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

/**
 * SuperAdmin System Settings (screens/Settings.html). Editable values are
 * stored in system_settings and take effect as the hints say; values set in
 * the environment file are shown read-only. Mail, AI, hardware and consent
 * settings have their own screens.
 */
export function SystemSettings() {
  const [data, setData] = useState<SystemSettingsResponse | null>(null);
  const [settings, setSettings] = useState<PortalSettings | null>(null);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [logo, setLogo] = useState<Logo | undefined>(undefined); // undefined = unchanged
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function adopt(res: SystemSettingsResponse) {
    setData(res);
    setSettings(res.settings);
    setName(res.branding.name ?? '');
    setAddress(res.branding.address ?? '');
    setLogo(undefined);
  }

  useEffect(() => {
    get<SystemSettingsResponse>('/api/system/settings')
      .then(adopt)
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'Unable to load the settings'));
  }, []);

  async function save() {
    if (!settings) return;
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const res = await api<SystemSettingsResponse>('/api/system/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings, branding: { name, address, ...(logo !== undefined ? { logo } : {}) } }),
      });
      adopt(res);
      setMsg('Saved. Changes apply as described next to each setting.');
      void useMeta.getState().fetchMeta(); // shots per eye, timer, sign-up switch
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to save the settings');
    } finally {
      setBusy(false);
    }
  }

  const set = <K extends keyof PortalSettings>(key: K, value: PortalSettings[K]) => settings && setSettings({ ...settings, [key]: value });
  const shownLogo = logo === undefined ? data?.branding.logo : logo;
  const env = data?.environment;

  return (
    <>
      <PageTop
        crumb="System / Settings"
        title="System Settings"
        sub="Branding, security policy and screening defaults for every portal."
        action={
          <button className="btn" type="button" onClick={() => void save()} disabled={!settings || busy}>
            {busy ? 'Saving…' : 'Save changes'}
          </button>
        }
      />
      {error && <Note role="alert">{error}</Note>}
      {msg && (
        <Note tone="blue" role="status">
          {msg}
        </Note>
      )}

      <section className="panel" aria-labelledby="h-brand">
        <PanelHeader id="h-brand" icon={<IcImage />} orange title="Report branding" />
        <p className="ps">Appears in the header of the Preliminary Cataract Screening Report PDF.</p>
        <div className="form">
          <div className="fld">
            <label htmlFor="g-name">Clinic / program name</label>
            <input className="inp" id="g-name" placeholder="e.g. Rural Health Unit 1" value={name} onChange={(e) => setName(e.target.value)} />
            <span className="hint">Also shown on the Dashboard.</span>
          </div>
          <div className="fld">
            <label htmlFor="g-addr">Address line</label>
            <input className="inp" id="g-addr" placeholder="Barangay, Municipality, Province" value={address} onChange={(e) => setAddress(e.target.value)} />
          </div>
          <div className="fld full">
            <span className="t1">Logo</span>
            <div className="cell2" style={{ gap: 16, flexWrap: 'wrap' }}>
              <span
                style={{ width: 120, height: 56, borderRadius: 14, background: '#F0F5FB', border: '1px solid #DDE7F4', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                <img
                  src={shownLogo ? `data:${shownLogo.mime};base64,${shownLogo.b64}` : logoUrl}
                  alt={shownLogo ? 'Clinic logo' : 'Current logo (PeekSee)'}
                  style={{ maxHeight: 40, maxWidth: 104, width: 'auto' }}
                />
              </span>
              <label className="btn2" style={{ cursor: 'pointer' }}>
                Replace logo
                <input
                  type="file"
                  accept="image/png,image/jpeg"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) readLogo(file).then(setLogo, (err: Error) => setError(err.message));
                  }}
                />
              </label>
              {shownLogo && (
                <button className="btn2" type="button" onClick={() => setLogo(null)}>
                  Use no logo
                </button>
              )}
              <span className="hint">PNG or JPEG, up to 300 KB. Without one, reports show the PeekSee mark only.</span>
            </div>
          </div>
        </div>
      </section>

      {settings && (
        <div className="grid2">
          <section className="panel" aria-labelledby="h-sec">
            <PanelHeader id="h-sec" icon={<IcLock />} title="Security" />
            <div className="form">
              <div className="fld">
                <label htmlFor="x-to">Session timeout</label>
                <select className="inp" id="x-to" value={settings.sessionTimeoutMinutes} onChange={(e) => set('sessionTimeoutMinutes', Number(e.target.value) as 30)}>
                  <option value={30}>30 minutes</option>
                  <option value={60}>1 hour</option>
                  <option value={480}>8 hours</option>
                </select>
                <span className="hint">Applies to new sign-ins.</span>
              </div>
              <div className="fld">
                <label htmlFor="x-len">Min. password length</label>
                <select className="inp" id="x-len" value={settings.minPasswordLength} onChange={(e) => set('minPasswordLength', Number(e.target.value) as 8)}>
                  <option value={8}>8 characters</option>
                  <option value={10}>10 characters</option>
                  <option value={12}>12 characters</option>
                </select>
                <span className="hint">For new passwords; existing ones keep working.</span>
              </div>
              <div className="fld full">
                <label htmlFor="x-rl">Lock after failed logins</label>
                <select className="inp" id="x-rl" value={settings.loginLockoutAttempts} onChange={(e) => set('loginLockoutAttempts', Number(e.target.value) as 0)}>
                  <option value={0}>Off</option>
                  <option value={5}>5 attempts · {data?.lockoutWindowMinutes ?? 15} min</option>
                  <option value={10}>10 attempts · {data?.lockoutWindowMinutes ?? 15} min</option>
                </select>
                <span className="hint">Per account, so one person's mistakes at the shared kiosk don't lock out others.</span>
              </div>
            </div>
            <div style={{ marginTop: 14 }}>
              <SwitchRow
                title="Allow patient self sign-up"
                hint="Patients register online with email verification"
                on={settings.patientSignup}
                onChange={(v) => set('patientSignup', v)}
              />
            </div>
          </section>

          <section className="panel" aria-labelledby="h-scr">
            <PanelHeader id="h-scr" icon={<IcEye />} title="Screening defaults" />
            <div className="form">
              <div className="fld">
                <label htmlFor="c-tm">Capture timer per patient</label>
                <select className="inp" id="c-tm" value={settings.captureTimerSeconds} onChange={(e) => set('captureTimerSeconds', Number(e.target.value) as 150)}>
                  <option value={150}>150 seconds</option>
                  <option value={180}>180 seconds</option>
                </select>
              </div>
              <div className="fld">
                <label htmlFor="c-sh">Shots per eye</label>
                <select className="inp" id="c-sh" value={settings.captureShots} onChange={(e) => set('captureShots', Number(e.target.value) as 3)}>
                  <option value={3}>3 (triple-shot)</option>
                  <option value={1}>1</option>
                </select>
              </div>
            </div>
            <div style={{ marginTop: 14 }}>
              <div className="sw">
                <span>
                  <span className="t1" style={{ display: 'block' }}>
                    Hold results for review
                  </span>
                  <span className="t2">A health worker must release results before patients see them</span>
                </span>
                <Toggle on onChange={() => undefined} label="Hold results for review (locked on)" disabled />
              </div>
              <SwitchRow
                title="Auto-print after release"
                hint="Send the patient sheet to the default printer"
                on={settings.autoPrintAfterRelease}
                onChange={(v) => set('autoPrintAfterRelease', v)}
              />
            </div>
          </section>
        </div>
      )}

      {env && (
        <section className="panel" aria-labelledby="h-env">
          <PanelHeader id="h-env" icon={<IcSettings />} title="Set in the environment (read-only)" />
          <p className="ps">These come from the unit's environment file and change only when it is edited and the backend restarted.</p>
          <div className="kv"><span>Environment</span><span>{env.nodeEnv}</span></div>
          <div className="kv"><span>Unit code (Patient ID prefix)</span><span className="mono">{env.unitCode ?? '—'}</span></div>
          <div className="kv"><span>Camera / LEDs / printer</span><span>{env.hardwareMode} · {env.gpioMode} · {env.printerMode}</span></div>
          <div className="kv"><span>Consent required before screening</span><span>{env.consentRequired ? 'Yes' : 'No'}</span></div>
          <div className="kv"><span>Secure cookies (HTTPS only)</span><span>{env.cookieSecure ? 'Yes' : 'No'}</span></div>
          <div className="kv"><span>Verification link valid for</span><span>{Math.round(env.emailVerificationTtlMinutes / 60)} hours</span></div>
          <p className="t2" style={{ margin: '14px 0 0' }}>
            Other settings have their own screens: <Link to="/admin/email">Email / SMTP</Link> · <Link to="/admin/ai-model">AI Model</Link> ·{' '}
            <Link to="/admin/device">Device &amp; Hardware</Link> · <Link to="/admin/consent">Consent Notice</Link>.
          </p>
        </section>
      )}
    </>
  );
}

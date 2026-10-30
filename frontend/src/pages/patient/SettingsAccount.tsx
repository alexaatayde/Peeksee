import { useEffect, useState, type FormEvent } from 'react';
import { IconCheck, IconShield, IconUser } from '../../components/patient/icons';
import { SettingsHeading } from '../../components/patient/SettingsHeading';
import {
  Avatar,
  DarkButton,
  ErrorBanner,
  IconCircle,
  INPUT_CLASS,
  InnerCard,
  Panel,
  PanelHeader,
  PrimaryCTA,
  SuccessBanner,
  Switch,
} from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { changePassword, getSecurityPrefs, updateProfile, updateSecurityPrefs } from '../../lib/patientApi';
import type { SecurityPrefs } from '../../lib/patientTypes';
import { useAuth } from '../../stores/auth';

const FROW = 'flex flex-wrap items-center gap-x-6 gap-y-2 py-3.5 px-5 border-t border-[#E9F0FA] first:border-t-0';
const FLBL = 'flex-[0_0_220px] max-[760px]:basis-full text-[15px] font-medium';

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

function ProfilePanel() {
  const user = useAuth((s) => s.user);
  const setUser = useAuth((s) => s.setUser);
  const [fullName, setFullName] = useState(user?.fullName ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      // Updates the login account only; the clinical record is unchanged.
      setUser(await updateProfile({ fullName, email, phone }));
      setSaved(true);
    } catch (err) {
      setError(message(err, 'Unable to save your changes.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel as="form" aria-labelledby="pi" onSubmit={submit} noValidate>
      <PanelHeader
        className="mb-[18px]"
        icon={
          <IconCircle>
            <IconUser />
          </IconCircle>
        }
        title="Profile Information"
        titleId="pi"
        subtitle="Manage your account details"
        right={
          <PrimaryCTA type="submit" busy={saving} icon={<IconCheck />}>
            Save Changes
          </PrimaryCTA>
        }
      />
      {saved && <SuccessBanner className="mb-3.5 px-4 py-3 rounded-pk-row">Profile changes saved.</SuccessBanner>}
      {error && <ErrorBanner className="mb-3.5 px-4 py-3 rounded-pk-row">{error}</ErrorBanner>}
      <InnerCard>
        <div className={FROW}>
          <span className={FLBL}>Profile Picture</span>
          {/* Update / Delete stay hidden until there is an endpoint for photos. */}
          <Avatar name={user?.fullName ?? ''} size={56} />
        </div>
        <div className={FROW}>
          <label className={FLBL} htmlFor="nm">
            Name
          </label>
          <input id="nm" className={INPUT_CLASS} type="text" autoComplete="name" value={fullName} onChange={(e) => setFullName(e.target.value)} />
        </div>
        <div className={FROW}>
          <label className={FLBL} htmlFor="em">
            Email
          </label>
          <input id="em" className={INPUT_CLASS} type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className={FROW}>
          <label className={FLBL} htmlFor="ph">
            Phone Number
          </label>
          <input id="ph" className={INPUT_CLASS} type="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </div>
      </InnerCard>
    </Panel>
  );
}

function SecurityPanel() {
  const [prefs, setPrefs] = useState<SecurityPrefs | null>(null);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void getSecurityPrefs().then(setPrefs);
  }, []);

  const toggle = (key: keyof SecurityPrefs, value: boolean) => {
    setPrefs((p) => (p ? { ...p, [key]: value } : p));
    updateSecurityPrefs({ [key]: value })
      .then(setPrefs)
      .catch(() => setPrefs((p) => (p ? { ...p, [key]: !value } : p)));
  };

  const savePassword = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      await changePassword(oldPassword, newPassword);
      setOldPassword('');
      setNewPassword('');
      setSaved(true);
    } catch (err) {
      setError(message(err, 'Unable to change your password.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel aria-labelledby="sec">
      <PanelHeader
        className="mb-[18px]"
        icon={
          <IconCircle>
            <IconShield />
          </IconCircle>
        }
        title="Security"
        titleId="sec"
        subtitle="Keep your account secure with extra authentication and alerts"
      />
      <InnerCard>
        <div className={FROW}>
          <div className="flex-[1_1_300px]">
            <div id="tfa" className="text-[15px] font-medium">
              Two-Factor Authentication
            </div>
            <div className="text-[13px] text-pk-muted mt-0.5">Add an extra layer of protection to your account</div>
          </div>
          <Switch checked={prefs?.twoFactor ?? false} disabled={!prefs} labelledBy="tfa" onChange={(v) => toggle('twoFactor', v)} />
        </div>
        <div className={FROW}>
          <div className="flex-[1_1_300px]">
            <div id="lia" className="text-[15px] font-medium">
              Log-In Alert Notification
            </div>
            <div className="text-[13px] text-pk-muted mt-0.5">Get notified when your account is accessed from a new device.</div>
          </div>
          <Switch checked={prefs?.loginAlerts ?? true} disabled={!prefs} labelledBy="lia" onChange={(v) => toggle('loginAlerts', v)} />
        </div>
        <form className={`${FROW} !block pb-5`} onSubmit={savePassword} noValidate>
          <div className="text-[15px] font-medium mb-3">Password Management</div>
          {saved && <SuccessBanner className="mb-3.5 px-4 py-3 rounded-pk-row">Password updated.</SuccessBanner>}
          {error && <ErrorBanner className="mb-3.5 px-4 py-3 rounded-pk-row">{error}</ErrorBanner>}
          <div className="flex flex-wrap items-end gap-3.5">
            <div className="flex-[1_1_220px] max-w-[300px]">
              <label htmlFor="op" className="block text-[13px] text-pk-muted mb-1.5">
                Old Password
              </label>
              <input
                id="op"
                className={INPUT_CLASS}
                type="password"
                autoComplete="current-password"
                value={oldPassword}
                onChange={(e) => setOldPassword(e.target.value)}
              />
            </div>
            <div className="flex-[1_1_220px] max-w-[300px]">
              <label htmlFor="np" className="block text-[13px] text-pk-muted mb-1.5">
                New Password
              </label>
              <input
                id="np"
                className={INPUT_CLASS}
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </div>
            <DarkButton type="submit" disabled={saving} aria-busy={saving || undefined} className="!min-h-[48px] !px-[22px]">
              Save Password
            </DarkButton>
          </div>
        </form>
      </InnerCard>
    </Panel>
  );
}

export function SettingsAccount() {
  return (
    <>
      <SettingsHeading active="account" />
      <main className="flex flex-col gap-6 max-w-[1100px]">
        <ProfilePanel />
        <SecurityPanel />
      </main>
    </>
  );
}

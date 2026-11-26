import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { IconCheck, IconShield, IconUser } from '../../components/patient/icons';
import { SettingsHeading } from '../../components/patient/SettingsHeading';
import { AccountLinkPanel } from '../../components/patient/AccountLinkPanel';
import { ConsentPrivacyPanel } from '../../components/patient/ConsentPrivacyPanel';
import { EmailChangeRow } from '../../components/patient/EmailChangeRow';
import {
  Avatar,
  Chip,
  DarkButton,
  ErrorBanner,
  IconCircle,
  INPUT_CLASS,
  InnerCard,
  Panel,
  PanelHeader,
  PrimaryCTA,
  SuccessBanner,
} from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { changePassword, updateProfile } from '../../lib/patientApi';
import { useAuth } from '../../stores/auth';

const FROW = 'flex flex-wrap items-center gap-x-6 gap-y-2 py-3.5 px-5 border-t border-[#E9F0FA] first:border-t-0';
const FLBL = 'flex-[0_0_220px] max-[760px]:basis-full text-[15px] font-medium';

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

function ProfilePanel() {
  const user = useAuth((s) => s.user);
  const setUser = useAuth((s) => s.setUser);
  const [fullName, setFullName] = useState(user?.fullName ?? '');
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
      // Updates the login account only; the clinical record is unchanged. The
      // email is not edited here: it changes through confirmation (EmailChangeRow).
      setUser(await updateProfile({ fullName, email: user?.email ?? '', phone }));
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
        <EmailChangeRow />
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

/**
 * Security features PeekSee does not have yet (audit H5). Shown as plainly
 * unavailable — no switch, nothing stored — so patients are never told a
 * protection is on when it is not.
 */
const UNAVAILABLE_FEATURES = [
  {
    id: 'tfa',
    title: 'Two-Factor Authentication',
    text: 'Not available yet. Your account is protected by your password, so keep it private.',
  },
  {
    id: 'lia',
    title: 'Log-In Alert Notification',
    text: 'Not available yet. You can see where you are signed in, and sign out other devices, under',
    link: { to: '/patient/settings/devices', label: 'Devices' },
  },
] as const;

function SecurityPanel() {
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        subtitle="Change your password and see which account protections are available"
      />
      <InnerCard>
        {UNAVAILABLE_FEATURES.map((f) => (
          <div key={f.id} className={FROW} data-testid={`unavailable-${f.id}`}>
            <div className="flex-[1_1_300px]">
              <div id={f.id} className="text-[15px] font-medium">
                {f.title}
              </div>
              <div className="text-[13px] text-pk-muted mt-0.5">
                {f.text}
                {'link' in f && (
                  <>
                    {' '}
                    <Link to={f.link.to} className="text-pk-link font-medium">
                      {f.link.label}
                    </Link>
                    .
                  </>
                )}
              </div>
            </div>
            <Chip>Not available</Chip>
          </div>
        ))}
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
        <AccountLinkPanel />
        <ConsentPrivacyPanel />
        <SecurityPanel />
      </main>
    </>
  );
}

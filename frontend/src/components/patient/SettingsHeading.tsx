import { Link } from 'react-router-dom';
import { PILL_ITEM, PILL_OFF, PILL_ON, PILL_TRACK } from './AppHeader';
import { IconPhones, IconUser } from './icons';
import { PageHeading } from './PageHeading';

const TABS = [
  { key: 'account', to: '/patient/settings', label: 'Account & Profile', icon: <IconUser size={18} /> },
  { key: 'devices', to: '/patient/settings/devices', label: 'Session / Device', icon: <IconPhones /> },
] as const;

/** "Settings" heading with the Account & Profile | Session / Device switcher. */
export function SettingsHeading({ active }: { active: 'account' | 'devices' }) {
  const current = TABS.find((t) => t.key === active)!;
  return (
    <PageHeading
      crumb={`Settings › ${current.label}`}
      title="Settings"
      action={
        <nav aria-label="Settings sections" className={PILL_TRACK}>
          {TABS.map((t) => (
            <Link
              key={t.key}
              to={t.to}
              aria-current={t.key === active ? 'page' : undefined}
              className={`${PILL_ITEM} ${t.key === active ? PILL_ON : PILL_OFF}`}
            >
              {t.icon}
              {t.label}
            </Link>
          ))}
        </nav>
      }
    />
  );
}

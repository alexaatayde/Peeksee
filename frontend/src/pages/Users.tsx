import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { IcBan, IcCheckCircle, IcClose, IcEdit, IcKey, IcPlus, IcSearch, IcShield, IcTrash, IcUser } from '../components/admin/icons';
import { ResetPasswordModal } from '../components/admin/ResetPasswordModal';
import {
  Badge,
  DataTable,
  Field,
  FilterChips,
  formatDate,
  formatLastLogin,
  initialsOf,
  Modal,
  Note,
  PageTop,
  Panel,
  PanelHeader,
  roleLabel,
  TableRow,
  useDebounced,
  type BadgeTone,
} from '../components/admin/ui';
import { ApiError, del, get, patch, post, put } from '../lib/api';
import {
  AUTHORIZATION_NOTE_MIN,
  isUnassignedHealthWorker,
  PROFESSIONAL_TITLES,
  SUBROLE_OPTIONS,
  subroleLabel,
  titleLabel,
  type Subrole,
} from '../lib/clinicRoles';
import type { DeletionCheck, ManagedUser, UserListResponse } from '../lib/types';
import { useAuth } from '../stores/auth';

const COLUMNS = '2fr .9fr 1.2fr .9fr .9fr 1fr 190px';
const PAGE_SIZE = 25;

type AccountType = 'all' | 'staff' | 'patients';
const ACCOUNT_TYPES: { value: AccountType; label: string }[] = [
  { value: 'all', label: 'All users' },
  { value: 'staff', label: 'Staff' },
  { value: 'patients', label: 'Patients' },
];

type StatusFilter = 'all' | 'active' | 'disabled' | 'pending';
const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'Any status' },
  { value: 'active', label: 'Active' },
  { value: 'disabled', label: 'Inactive' },
  { value: 'pending', label: 'Pending' },
];

type RoleFilter = 'all' | 'superadmin' | 'admin' | 'healthworker' | 'unassigned';
const ROLE_FILTERS: { value: RoleFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'superadmin', label: 'SuperAdmin' },
  { value: 'admin', label: 'Admin' },
  { value: 'healthworker', label: 'Health Worker' },
  // Health Workers who can't use the clinic portal until a role is assigned.
  { value: 'unassigned', label: 'Role not assigned' },
];

const isPatient = (u: ManagedUser) => u.role === 'patient';

function statusBadge(u: ManagedUser): [BadgeTone, string] {
  if (u.status === 'active') return ['on', 'Active'];
  if (u.status === 'disabled') return ['off', u.rejected ? 'Rejected' : 'Inactive'];
  // A pending patient hasn't confirmed their email yet; a pending staff
  // account is an access request waiting for approval.
  return ['warn', isPatient(u) ? 'Unverified' : 'Pending'];
}

/** Active accounts, plus patients still waiting on email verification
 *  (pending staff requests are rejected instead). */
const canDeactivate = (u: ManagedUser) => u.status === 'active' || (u.status === 'pending' && isPatient(u));

type Dialog =
  | { kind: 'create' }
  | { kind: 'clinicRole'; user: ManagedUser; approve: boolean }
  | { kind: 'edit'; user: ManagedUser }
  | { kind: 'reset'; user: ManagedUser }
  | { kind: 'deactivate'; user: ManagedUser }
  | { kind: 'reactivate'; user: ManagedUser }
  | { kind: 'delete'; user: ManagedUser }
  | null;

/** Server message for expected refusals (4xx); a plain fallback otherwise,
 *  so a server fault never shows raw details. */
function friendlyError(err: unknown, fallback: string): string {
  return err instanceof ApiError && err.status < 500 ? err.message : fallback;
}

const modalActions = { display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' } as const;

interface Facility {
  code: string;
  name: string;
  /** Present for SuperAdmins (GET /api/facilities returns every facility). */
  status?: 'active' | 'inactive';
}

/** Facilities staff can be assigned to (inactive ones are hidden). */
function useActiveFacilities(): Facility[] {
  const [facilities, setFacilities] = useState<Facility[]>([]);
  useEffect(() => {
    get<{ facilities: Facility[] }>('/api/facilities')
      .then((res) => setFacilities(res.facilities.filter((f) => f.status !== 'inactive')))
      .catch(() => setFacilities([]));
  }, []);
  return facilities;
}

/** Clinic role (decides access), professional title (display only) and the
 *  authorization note a Doctor / Specialist assignment needs. */
interface ClinicRoleValue {
  subrole: Subrole | '';
  professionalTitle: string;
  authorizationNote: string;
}

function ClinicRoleFields({
  value,
  onChange,
  noteRequired,
  allowUnassigned,
  idPrefix,
}: {
  value: ClinicRoleValue;
  onChange: (next: ClinicRoleValue) => void;
  noteRequired: boolean;
  allowUnassigned: boolean;
  idPrefix: string;
}) {
  return (
    <>
      <fieldset className="full" style={{ border: 0, margin: 0, padding: 0, display: 'grid', gap: 8 }}>
        <legend className="t1" style={{ marginBottom: 6 }}>
          Clinic role
        </legend>
        {SUBROLE_OPTIONS.map((o) => (
          <label key={o.value} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
            <input
              type="radio"
              name={`${idPrefix}-subrole`}
              id={`${idPrefix}-subrole-${o.value}`}
              checked={value.subrole === o.value}
              onChange={() => onChange({ ...value, subrole: o.value })}
              style={{ marginTop: 4 }}
            />
            <span>
              <span className="t1" style={{ display: 'block' }}>
                {o.label}
              </span>
              <span className="t2" style={{ display: 'block' }}>
                {o.hint}
              </span>
            </span>
          </label>
        ))}
        {allowUnassigned && (
          <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
            <input
              type="radio"
              name={`${idPrefix}-subrole`}
              id={`${idPrefix}-subrole-none`}
              checked={value.subrole === ''}
              onChange={() => onChange({ ...value, subrole: '' })}
              style={{ marginTop: 4 }}
            />
            <span>
              <span className="t1" style={{ display: 'block' }}>
                Not assigned
              </span>
              <span className="t2" style={{ display: 'block' }}>
                Can sign in but can't use the clinic portal.
              </span>
            </span>
          </label>
        )}
      </fieldset>
      <Field
        label="Professional title"
        htmlFor={`${idPrefix}-title`}
        hint="Shown on the account only. It never grants or removes access."
        full
      >
        <select
          id={`${idPrefix}-title`}
          className="inp"
          value={value.professionalTitle}
          onChange={(e) => onChange({ ...value, professionalTitle: e.target.value })}
        >
          <option value="">Not set</option>
          {PROFESSIONAL_TITLES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
      </Field>
      {value.subrole === 'doctor' && (
        <Field
          label={noteRequired ? 'Authorization note (required)' : 'Authorization note'}
          htmlFor={`${idPrefix}-note`}
          hint="Who authorized clinical operation, and the training or credential reference. Kept in the Activity Logs."
          full
        >
          <textarea
            id={`${idPrefix}-note`}
            className="inp"
            rows={3}
            maxLength={500}
            value={value.authorizationNote}
            onChange={(e) => onChange({ ...value, authorizationNote: e.target.value })}
            style={{ minHeight: 84, resize: 'vertical' }}
          />
        </Field>
      )}
    </>
  );
}

/** Client-side mirror of the server rule (the server re-checks). */
function clinicRoleError(value: ClinicRoleValue, noteRequired: boolean): string | null {
  if (value.subrole === 'doctor' && noteRequired && value.authorizationNote.trim().length < AUTHORIZATION_NOTE_MIN) {
    return `Add an authorization note (at least ${AUTHORIZATION_NOTE_MIN} characters) before making this account a Doctor / Specialist.`;
  }
  return null;
}

function clinicRoleBody(value: ClinicRoleValue) {
  return {
    subrole: value.subrole || null,
    professionalTitle: value.professionalTitle || null,
    ...(value.authorizationNote.trim() ? { authorizationNote: value.authorizationNote.trim() } : {}),
  };
}

/** Assign / change a Health Worker's clinic role, or approve a Health Worker
 *  access request together with its role. */
function ClinicRoleModal({
  user,
  approve,
  onClose,
  onDone,
}: {
  user: ManagedUser;
  approve: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const current = (user.subrole === 'secretary' || user.subrole === 'doctor' ? user.subrole : '') as Subrole | '';
  const [value, setValue] = useState<ClinicRoleValue>({
    subrole: current,
    professionalTitle: user.professionalTitle ?? '',
    authorizationNote: '',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const roleChanges = value.subrole !== current;
  const noteRequired = roleChanges && value.subrole === 'doctor';

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (approve && !value.subrole) return setError('Choose a clinic role to approve this Health Worker.');
    const invalid = clinicRoleError(value, noteRequired);
    if (invalid) return setError(invalid);
    setBusy(true);
    setError(null);
    try {
      const body = clinicRoleBody(value);
      const label = subroleLabel(body.subrole) ?? 'not assigned';
      if (approve) {
        await post(`/api/users/${user.id}/approve`, body);
        onDone(`${user.fullName} was approved as ${label}.`);
      } else {
        const res = await put<{ changed: boolean; sessionsRevoked: number }>(`/api/users/${user.id}/clinic-role`, body);
        onDone(
          !res.changed
            ? `Nothing changed for ${user.fullName}.`
            : roleChanges
              ? `${user.fullName}'s clinic role is now ${label}.${res.sessionsRevoked > 0 ? ` They were signed out of ${res.sessionsRevoked} session${res.sessionsRevoked === 1 ? '' : 's'}.` : ''}`
              : `${user.fullName}'s professional title was updated.`,
        );
      }
    } catch (err) {
      setError(friendlyError(err, approve ? `Unable to approve ${user.fullName}` : 'Unable to save the clinic role'));
      setBusy(false);
    }
  }

  return (
    <Modal title={approve ? `Approve ${user.fullName}` : `Clinic role: ${user.fullName}`} icon={<IcShield />} onClose={onClose} wide>
      <p style={{ margin: 0, color: '#2C4A75' }}>
        {approve
          ? 'Health Workers are approved together with their clinic role.'
          : 'The clinic role decides what this Health Worker can do. Changing it signs them out of every device.'}
      </p>
      <form className="form" onSubmit={(e) => void submit(e)}>
        <ClinicRoleFields value={value} onChange={setValue} noteRequired={noteRequired} allowUnassigned={!approve} idPrefix="cr" />
        {error && (
          <div className="full">
            <Note role="alert">{error}</Note>
          </div>
        )}
        <div className="full" style={modalActions}>
          <button className="btn2" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Saving…' : approve ? 'Approve' : 'Save clinic role'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function CreateUserModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState({ role: 'admin', fullName: '', email: '', password: '', facilityCode: '' });
  const [clinicRole, setClinicRole] = useState<ClinicRoleValue>({ subrole: '', professionalTitle: '', authorizationNote: '' });
  const healthWorker = form.role === 'healthworker';
  const facilities = useActiveFacilities();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const invalid = healthWorker ? clinicRoleError(clinicRole, true) : null;
    if (invalid) return setError(invalid);
    setBusy(true);
    setError(null);
    try {
      const { facilityCode, ...rest } = form;
      await post('/api/users', {
        ...rest,
        ...(facilityCode ? { facilityCode } : {}),
        ...(healthWorker ? clinicRoleBody(clinicRole) : {}),
      });
      onCreated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to create the account');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Add user" icon={<IcPlus />} onClose={onClose}>
      <p style={{ margin: 0, color: '#2C4A75' }}>Accounts created here are active immediately. Logged to Activity Logs.</p>
      <form className="form" onSubmit={(e) => void submit(e)}>
        <Field label="Role" htmlFor="new-role">
          <select id="new-role" className="inp" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            <option value="admin">Admin</option>
            <option value="healthworker">Health Worker</option>
          </select>
        </Field>
        <Field label="Facility" htmlFor="new-facility">
          <select
            id="new-facility"
            className="inp"
            value={form.facilityCode}
            onChange={(e) => setForm({ ...form, facilityCode: e.target.value })}
          >
            <option value="">None</option>
            {facilities.map((f) => (
              <option key={f.code} value={f.code}>
                {f.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Full name" htmlFor="new-name" full>
          <input id="new-name" className="inp" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
        </Field>
        <Field label="Email" htmlFor="new-email" full>
          <input
            id="new-email"
            type="email"
            className="inp"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
        </Field>
        <Field label="Initial password" htmlFor="new-password" hint="At least 8 characters." full>
          <input
            id="new-password"
            type="password"
            className="inp"
            autoComplete="new-password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
        </Field>
        {healthWorker && (
          <ClinicRoleFields value={clinicRole} onChange={setClinicRole} noteRequired allowUnassigned idPrefix="new" />
        )}
        {error && (
          <div className="full">
            <Note role="alert">{error}</Note>
          </div>
        )}
        <div className="full" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
          <button className="btn2" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Creating…' : 'Add user'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function EditUserModal({ user, onClose, onSaved }: { user: ManagedUser; onClose: () => void; onSaved: () => void }) {
  const [fullName, setFullName] = useState(user.fullName);
  const [phone, setPhone] = useState(user.phone ?? '');
  const [facilityCode, setFacilityCode] = useState(user.facilityCode ?? '');
  const facilities = useActiveFacilities();
  // Keep the current facility selectable even if it has since been deactivated.
  const options =
    user.facilityCode && !facilities.some((f) => f.code === user.facilityCode)
      ? [...facilities, { code: user.facilityCode, name: user.facilityName ?? user.facilityCode }]
      : facilities;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await patch(`/api/users/${user.id}`, {
        fullName,
        phone,
        ...(facilityCode !== (user.facilityCode ?? '') ? { facilityCode: facilityCode || null } : {}),
      });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to save changes');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Edit user" icon={<IcEdit />} onClose={onClose}>
      <form className="form" onSubmit={(e) => void submit(e)}>
        <Field label="Full name" htmlFor="edit-name" full>
          <input id="edit-name" className="inp" value={fullName} onChange={(e) => setFullName(e.target.value)} />
        </Field>
        <Field label="Phone" htmlFor="edit-phone" full>
          <input id="edit-phone" className="inp" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </Field>
        {user.role !== 'superadmin' && (
          <Field label="Facility" htmlFor="edit-facility" full>
            <select id="edit-facility" className="inp" value={facilityCode} onChange={(e) => setFacilityCode(e.target.value)}>
              <option value="">None</option>
              {options.map((f) => (
                <option key={f.code} value={f.code}>
                  {f.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label="Email" htmlFor="edit-email" hint="The sign-in email can't be changed here." full>
          <input id="edit-email" className="inp" value={user.email} disabled />
        </Field>
        {error && (
          <div className="full">
            <Note role="alert">{error}</Note>
          </div>
        )}
        <div className="full" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
          <button className="btn2" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DeactivateModal({ user, onClose, onDone }: { user: ManagedUser; onClose: () => void; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await patch(`/api/users/${user.id}`, { status: 'disabled' });
      onDone();
    } catch (err) {
      setError(friendlyError(err, 'Unable to deactivate the account. Try again.'));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Deactivate ${user.fullName}?`} icon={<IcBan />} onClose={onClose}>
      <p style={{ margin: 0, color: '#2C4A75' }}>
        {isPatient(user)
          ? `${user.email} is signed out of the patient portal and can't sign in until reactivated. Their patient record, screenings, reports, appointments and consents are kept, and health workers can still open them.`
          : `${user.email} is signed out and can't sign in until reactivated. Their activity history is kept.`}
      </p>
      {error && <Note role="alert">{error}</Note>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
        <button className="btn2" type="button" onClick={onClose}>
          Cancel
        </button>
        <button className="btn2 danger" type="button" onClick={() => void confirm()} disabled={busy}>
          {busy ? 'Deactivating…' : 'Deactivate'}
        </button>
      </div>
    </Modal>
  );
}

function ReactivateModal({ user, onClose, onDone }: { user: ManagedUser; onClose: () => void; onDone: (u: ManagedUser) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await patch<{ user: ManagedUser }>(`/api/users/${user.id}`, { status: 'active' });
      onDone(res.user);
    } catch (err) {
      setError(friendlyError(err, 'Unable to reactivate the account. Try again.'));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Reactivate ${user.fullName}?`} icon={<IcCheckCircle />} onClose={onClose}>
      <p style={{ margin: 0, color: '#2C4A75' }}>
        {isPatient(user) && !user.emailVerified
          ? `${user.email} hasn't verified their email yet, so the account goes back to waiting for verification. They can sign in once they confirm it.`
          : `${user.email} can sign in again with their existing password. Their activity history is kept.`}
      </p>
      {error && <Note role="alert">{error}</Note>}
      <div style={modalActions}>
        <button className="btn2" type="button" onClick={onClose}>
          Cancel
        </button>
        <button className="btn" type="button" onClick={() => void confirm()} disabled={busy}>
          {busy ? 'Reactivating…' : 'Reactivate'}
        </button>
      </div>
    </Modal>
  );
}

/** Short-lived rows removed together with the account (DELETE response). */
const REMOVED_LABELS: Record<string, string> = {
  sessions: 'sessions',
  email_tokens: 'email tokens',
  email_verification_tokens: 'email tokens',
  link_codes: 'link codes',
  email_outbox: 'queued emails',
};

/**
 * Permanent deletion, separate from deactivation. Steps: the server checks
 * eligibility → the dialog shows the account, what is removed and what is
 * kept → the SuperAdmin types DELETE → a final confirmation → DELETE
 * /api/users/:id. Blocked accounts get the reason and "Deactivate instead".
 */
function DeleteModal({
  user,
  onClose,
  onDone,
  onDeactivateInstead,
}: {
  user: ManagedUser;
  onClose: () => void;
  onDone: (removed: Record<string, number>) => void;
  onDeactivateInstead: () => void;
}) {
  const [check, setCheck] = useState<DeletionCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [step, setStep] = useState<'review' | 'final'>('review');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    get<DeletionCheck>(`/api/users/${user.id}/deletion-check`)
      .then((res) => live && setCheck(res))
      .catch((err: unknown) => live && setError(friendlyError(err, 'Unable to check this account. Try again.')));
    return () => {
      live = false;
    };
  }, [user.id]);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await del<{ deleted: boolean; removed?: Record<string, number> }>(`/api/users/${user.id}`, { confirm: 'DELETE' });
      // Only a confirmed backend deletion counts as success.
      if (!res?.deleted) throw new Error('not deleted');
      onDone(res.removed ?? {});
    } catch (err) {
      // Something changed since the check: show why, offer deactivation.
      if (err instanceof ApiError && err.code === 'DELETE_BLOCKED') {
        setCheck({ deletable: false, reason: err.message, dependencies: [] });
        setStep('review');
      } else if (err instanceof ApiError && err.status === 404) {
        setError('This account no longer exists. Close this dialog to refresh the list.');
      } else {
        setError(friendlyError(err, 'Unable to delete the account. Nothing was deleted. Try again.'));
      }
      setBusy(false);
    }
  }

  const blocked = check && !check.deletable;
  const account = (
    <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 14px', color: '#0B2545' }}>
      <dt className="t2">Name</dt>
      <dd style={{ margin: 0 }}>{user.fullName}</dd>
      <dt className="t2">Email</dt>
      <dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{user.email}</dd>
      <dt className="t2">Role</dt>
      <dd style={{ margin: 0 }}>{roleLabel(user.role)}</dd>
      {isPatient(user) && user.patientCode && (
        <>
          <dt className="t2">Patient ID</dt>
          <dd style={{ margin: 0 }}>{user.patientCode}</dd>
        </>
      )}
    </dl>
  );

  return (
    <Modal title={`Delete ${user.fullName} permanently?`} icon={<IcTrash />} onClose={onClose}>
      {account}
      {!check && !error && (
        <p role="status" style={{ margin: 0, color: '#2C4A75' }}>
          Checking whether this account can be deleted…
        </p>
      )}

      {blocked && (
        <>
          <Note role="alert">{check.reason ?? "This account can't be deleted. Deactivate it instead."}</Note>
          {check.dependencies.length > 0 && (
            <div style={{ color: '#2C4A75' }}>
              <p style={{ margin: '0 0 4px' }}>Records that must be kept:</p>
              <ul style={{ margin: 0, paddingLeft: 20 }}>
                {check.dependencies.map((d) => (
                  <li key={d.label}>
                    {d.label} ({d.count})
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p style={{ margin: 0, color: '#2C4A75' }}>
            {user.status === 'disabled'
              ? "This account is already inactive and can't sign in. Nothing else is needed."
              : 'Permanent deletion would erase or orphan these records. Deactivating removes portal access and keeps them.'}
          </p>
        </>
      )}

      {check?.deletable && step === 'review' && (
        <>
          <div style={{ color: '#2C4A75' }}>
            <p style={{ margin: '0 0 4px' }}>
              <strong>Permanently removed:</strong>
            </p>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              <li>The account, its name, email and password</li>
              <li>Its sessions, email and link tokens, and queued emails</li>
            </ul>
            <p style={{ margin: '10px 0 4px' }}>
              <strong>Kept:</strong>
            </p>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              <li>Activity Logs (append-only), plus an entry for this deletion with the role only</li>
              <li>
                {isPatient(user)
                  ? 'No patient record, screening, report or consent is linked to this account.'
                  : 'No patient, screening or report records are linked to this account.'}
              </li>
            </ul>
          </div>
          <Field label="Type DELETE to confirm" htmlFor="confirm-delete" full>
            <input
              id="confirm-delete"
              className="inp"
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </Field>
        </>
      )}

      {check?.deletable && step === 'final' && (
        <Note role="alert">
          Last step: {user.fullName} ({user.email}) will be deleted from the database. This can't be undone.
        </Note>
      )}

      {error && <Note role="alert">{error}</Note>}
      <div style={modalActions}>
        {check?.deletable && step === 'final' ? (
          <button className="btn2" type="button" onClick={() => setStep('review')} disabled={busy}>
            Back
          </button>
        ) : (
          <button className="btn2" type="button" onClick={onClose}>
            {blocked ? 'Close' : 'Cancel'}
          </button>
        )}
        {blocked && canDeactivate(user) && (
          <button className="btn2 danger" type="button" onClick={onDeactivateInstead}>
            Deactivate instead
          </button>
        )}
        {check?.deletable && step === 'review' && (
          <button className="btn2 danger" type="button" disabled={typed !== 'DELETE'} onClick={() => setStep('final')}>
            Continue
          </button>
        )}
        {check?.deletable && step === 'final' && (
          <button className="btn2 danger" type="button" onClick={() => void confirm()} disabled={busy}>
            {busy ? 'Deleting…' : 'Delete permanently'}
          </button>
        )}
      </div>
    </Modal>
  );
}

/** SuperAdmin User Management (screens/Users.html): every account — staff
 *  and patient portal accounts — with account-type / role filters, search
 *  and paging. Staff: add / edit / reset password. All accounts: deactivate,
 *  reactivate, delete (when nothing must be kept). Pending access requests
 *  (deep-linked from the notifications bell) are approved or rejected here.
 *  Patient medical records are not managed here (Patients screen). */
export function Users() {
  const me = useAuth((s) => s.user);
  const [searchParams, setSearchParams] = useSearchParams();
  const q = searchParams.get('q') ?? '';
  const facility = searchParams.get('facility') ?? '';
  const statusParam = searchParams.get('status');
  const status = statusParam && ['pending', 'active', 'disabled'].includes(statusParam) ? statusParam : '';
  // ?scope=staff|patients (e.g. the notifications bell's access-request link).
  const scopeParam = searchParams.get('scope');
  const urlType: AccountType = scopeParam === 'staff' || scopeParam === 'patients' ? scopeParam : facility ? 'staff' : 'all';
  const [accountType, setAccountType] = useState<AccountType>(urlType);
  const [role, setRole] = useState<RoleFilter>('all');
  const [searchText, setSearchText] = useState(q);
  const search = useDebounced(searchText.trim());
  // The page belongs to one set of filters: changing any filter shows page 1.
  const filterKey = [accountType, role, status, search, facility].join('|');
  const [paging, setPaging] = useState({ key: filterKey, page: 1 });
  const page = paging.key === filterKey ? paging.page : 1;
  const setPage = (n: number) => setPaging({ key: filterKey, page: n });
  const latestRequest = useRef(0);
  const [data, setData] = useState<UserListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(() => (searchParams.get('new') === '1' ? { kind: 'create' } : null));

  // The header search (?q=) fills the search box.
  useEffect(() => setSearchText(q), [q]);
  // Following a link while already on this page switches the account type.
  useEffect(() => setAccountType(urlType), [urlType]);

  const load = useCallback(async () => {
    const id = ++latestRequest.current;
    setError(null);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (accountType !== 'all') params.set('scope', accountType);
      if (accountType === 'staff' && role === 'unassigned') {
        params.set('role', 'healthworker');
        params.set('subrole', 'unassigned');
      } else if (accountType === 'staff' && role !== 'all') params.set('role', role);
      if (status) params.set('status', status);
      if (search) params.set('q', search);
      if (facility) params.set('facility', facility);
      const res = await get<UserListResponse>(`/api/users?${params}`);
      // A slower, older request never overwrites a newer one.
      if (id === latestRequest.current) setData(res);
    } catch (err) {
      if (id === latestRequest.current) setError(friendlyError(err, 'Unable to load users'));
    }
  }, [page, accountType, role, status, search, facility]);

  useEffect(() => {
    void load();
  }, [load]);

  // "Add user" from the Dashboard opens the dialog once; drop the flag from the URL.
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  /** Status lives in the URL (?status=), shared with the bell's deep link. */
  function setStatusFilter(next: StatusFilter) {
    const params = new URLSearchParams(searchParams);
    if (next === 'all') params.delete('status');
    else params.set('status', next);
    setSearchParams(params, { replace: true });
  }

  function clearFilters() {
    setSearchText('');
    setSearchParams({}, { replace: true });
  }

  async function act(user: ManagedUser, action: 'approve' | 'reject') {
    setBusy(user.id);
    setError(null);
    setNotice(null);
    try {
      await post(`/api/users/${user.id}/${action}`);
      await load();
    } catch (err) {
      setError(friendlyError(err, `Unable to ${action} ${user.fullName}`));
    } finally {
      setBusy(null);
    }
  }

  function closeAndReload() {
    setDialog(null);
    void load();
  }

  /** After a confirmed status change or deletion: close, say so, refresh. */
  function doneWith(message: string) {
    setDialog(null);
    setError(null);
    setNotice(message);
    void load();
  }

  function openDialog(next: Exclude<Dialog, null>) {
    setNotice(null);
    setDialog(next);
  }

  // URL filters (notifications deep link, Facilities screen) shown above the table.
  const STATUS_TEXT: Record<string, string> = { pending: 'pending accounts', active: 'active accounts', disabled: 'inactive accounts' };
  const what = status === 'pending' && accountType === 'staff' ? 'pending access requests' : (STATUS_TEXT[status] ?? 'accounts');
  const filterText = status || facility ? `${what}${facility ? ` at ${facility}` : ''}` : '';

  const total = data?.total ?? 0;
  const first = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const last = Math.min(page * PAGE_SIZE, total);

  return (
    <>
      <PageTop
        crumb="People / Users"
        title="User Management"
        sub="Staff and patient portal accounts: create staff, assign roles and facilities, reset passwords, deactivate or delete accounts."
        action={
          <button className="btn" type="button" onClick={() => setDialog({ kind: 'create' })}>
            <IcPlus />
            Add user
          </button>
        }
      />

      <Panel labelledBy="h-users">
        <PanelHeader id="h-users" icon={<IcUser />} title="Accounts">
          <FilterChips label="Account type" options={ACCOUNT_TYPES} value={accountType} onChange={setAccountType} />
        </PanelHeader>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginBottom: 16 }}>
          <label style={{ position: 'relative', flex: '1 1 260px', maxWidth: 420, display: 'block' }}>
            <span style={{ position: 'absolute', left: 14, top: '50%', transform: 'translateY(-50%)', display: 'inline-flex', color: '#2C4A75' }}>
              <IcSearch />
            </span>
            <input
              className="inp"
              type="search"
              aria-label="Search accounts"
              placeholder={accountType === 'staff' ? 'Search name or email' : 'Search name, email or Patient ID'}
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              style={{ paddingLeft: 42, width: '100%' }}
            />
          </label>
          <FilterChips label="Filter by status" options={STATUS_FILTERS} value={(status || 'all') as StatusFilter} onChange={setStatusFilter} />
          {accountType === 'staff' && <FilterChips label="Filter by role" options={ROLE_FILTERS} value={role} onChange={setRole} />}
        </div>

        {accountType === 'patients' && (
          <div style={{ marginBottom: 16 }}>
            <Note tone="blue">
              Patient portal accounts only. Patients without a portal account aren't listed, and medical records are managed
              from Patients, not here.
            </Note>
          </div>
        )}
        {filterText && (
          <div style={{ marginBottom: 16 }}>
            <Note tone="blue">
              Showing {filterText}.{' '}
              <button type="button" className="more" style={{ minHeight: 0, border: 0, background: 'none', cursor: 'pointer', padding: 0 }} onClick={clearFilters}>
                Show all
              </button>
            </Note>
          </div>
        )}
        {notice && (
          <div style={{ marginBottom: 16 }}>
            <Note tone="blue" role="status" icon={<IcCheckCircle />}>
              {notice}
            </Note>
          </div>
        )}
        {error && (
          <div style={{ marginBottom: 16 }}>
            <Note role="alert">{error}</Note>
          </div>
        )}

        <DataTable
          columns={COLUMNS}
          minWidth={1040}
          headers={[
            'Name',
            'Role',
            'Facility / Patient ID',
            'Status',
            'Created',
            'Last login',
            <span key="a" style={{ display: 'block', textAlign: 'right' }}>Actions</span>,
          ]}
        >
          {!data && !error && <p className="t2" style={{ margin: '8px 18px' }}>Loading accounts…</p>}
          {data && data.users.length === 0 && <p className="t2" style={{ margin: '8px 18px' }}>No accounts match this filter.</p>}
          {data?.users.map((u) => {
            const self = u.id === me?.id;
            const patient = isPatient(u);
            const [tone, label] = statusBadge(u);
            const pendingRequest = !patient && u.status === 'pending';
            return (
              <TableRow key={u.id} columns={COLUMNS}>
                <span className="cell2">
                  <span className="av sm">{initialsOf(u.fullName)}</span>
                  <span style={{ minWidth: 0 }}>
                    <span className="t1" style={{ display: 'block' }}>
                      {u.fullName}
                    </span>
                    <span className="t2" style={{ display: 'block' }}>
                      {u.email}
                    </span>
                  </span>
                </span>
                <span style={{ minWidth: 0 }}>
                  {u.role === 'healthworker' ? (
                    <>
                      {isUnassignedHealthWorker(u) ? (
                        <Badge tone="warn">Role not assigned</Badge>
                      ) : (
                        <Badge tone="neu">{subroleLabel(u.subrole)}</Badge>
                      )}
                      <span className="t2" style={{ display: 'block', marginTop: 4 }}>
                        Health Worker{titleLabel(u.professionalTitle) ? ` · ${titleLabel(u.professionalTitle)}` : ''}
                      </span>
                    </>
                  ) : (
                    <Badge tone="neu">{roleLabel(u.role)}</Badge>
                  )}
                </span>
                <span className="t2">
                  {patient ? (u.patientCode ?? 'No Patient ID') : (u.facilityName ?? (u.role === 'superadmin' ? 'All facilities' : '—'))}
                </span>
                <span>
                  <Badge tone={tone}>{label}</Badge>
                </span>
                <span className="t2">{u.createdAt ? formatDate(u.createdAt) : '—'}</span>
                <span className="t2">{formatLastLogin(u.lastLoginAt)}</span>
                <span className="acts">
                  {!patient && (
                    <button className="kb" type="button" aria-label={`Edit ${u.fullName}`} onClick={() => setDialog({ kind: 'edit', user: u })}>
                      <IcEdit />
                    </button>
                  )}
                  {pendingRequest ? (
                    <>
                      <button
                        className="kb"
                        type="button"
                        aria-label={`Approve ${u.fullName}`}
                        disabled={busy === u.id}
                        onClick={() =>
                          u.role === 'healthworker' ? openDialog({ kind: 'clinicRole', user: u, approve: true }) : void act(u, 'approve')
                        }
                      >
                        <IcCheckCircle />
                      </button>
                      <button
                        className="kb"
                        type="button"
                        aria-label={`Reject ${u.fullName}`}
                        disabled={busy === u.id}
                        onClick={() => void act(u, 'reject')}
                      >
                        <IcClose />
                      </button>
                    </>
                  ) : (
                    <>
                      {u.role === 'healthworker' && !u.rejected && (
                        <button
                          className="kb"
                          type="button"
                          aria-label={`Clinic role for ${u.fullName}`}
                          title="Assign or change the clinic role"
                          onClick={() => openDialog({ kind: 'clinicRole', user: u, approve: false })}
                        >
                          <IcShield />
                        </button>
                      )}
                      {!patient && !u.rejected && (
                        <button
                          className="kb"
                          type="button"
                          aria-label={`Reset password for ${u.fullName}`}
                          disabled={self}
                          title={self ? 'Change your own password in Settings' : undefined}
                          onClick={() => setDialog({ kind: 'reset', user: u })}
                        >
                          <IcKey />
                        </button>
                      )}
                      {u.rejected ? (
                        <button
                          className="kb"
                          type="button"
                          aria-label={`Approve ${u.fullName}`}
                          title="Rejected request: approve to grant access"
                          disabled={busy === u.id}
                          onClick={() =>
                            u.role === 'healthworker' ? openDialog({ kind: 'clinicRole', user: u, approve: true }) : void act(u, 'approve')
                          }
                        >
                          <IcCheckCircle />
                        </button>
                      ) : u.status === 'disabled' ? (
                        <button
                          className="kb"
                          type="button"
                          aria-label={`Reactivate ${u.fullName}`}
                          title="Reactivate account"
                          onClick={() => openDialog({ kind: 'reactivate', user: u })}
                        >
                          <IcCheckCircle />
                        </button>
                      ) : (
                        canDeactivate(u) && (
                          <button
                            className="kb"
                            type="button"
                            aria-label={`Deactivate ${u.fullName}`}
                            disabled={self}
                            title={self ? "You can't deactivate your own account" : 'Deactivate account (keeps the account and its records)'}
                            onClick={() => openDialog({ kind: 'deactivate', user: u })}
                          >
                            <IcBan />
                          </button>
                        )
                      )}
                      <button
                        className="kb danger"
                        type="button"
                        aria-label={`Delete ${u.fullName}`}
                        disabled={self}
                        title={self ? "You can't delete your own account" : 'Delete permanently'}
                        onClick={() => openDialog({ kind: 'delete', user: u })}
                      >
                        <IcTrash />
                      </button>
                    </>
                  )}
                </span>
              </TableRow>
            );
          })}
        </DataTable>

        {data && total > PAGE_SIZE && (
          <nav
            aria-label="Pages"
            style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'flex-end', marginTop: 16 }}
          >
            <span className="t2">
              Showing {first}–{last} of {total}
            </span>
            <button className="btn2" type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              Previous
            </button>
            <button className="btn2" type="button" disabled={last >= total} onClick={() => setPage(page + 1)}>
              Next
            </button>
          </nav>
        )}
      </Panel>

      <Note tone="blue">
        Only accounts that were never used can be deleted. Accounts with activity history, a linked patient profile,
        screenings or other records are kept (audit logs are append-only); deactivate them instead.
      </Note>

      {dialog?.kind === 'create' && <CreateUserModal onClose={() => setDialog(null)} onCreated={closeAndReload} />}
      {dialog?.kind === 'clinicRole' && (
        <ClinicRoleModal user={dialog.user} approve={dialog.approve} onClose={() => setDialog(null)} onDone={doneWith} />
      )}
      {dialog?.kind === 'edit' && <EditUserModal user={dialog.user} onClose={() => setDialog(null)} onSaved={closeAndReload} />}
      {dialog?.kind === 'reset' && <ResetPasswordModal user={dialog.user} onClose={closeAndReload} />}
      {dialog?.kind === 'deactivate' && (
        <DeactivateModal
          user={dialog.user}
          onClose={() => setDialog(null)}
          onDone={() => doneWith(`${dialog.user.fullName} was deactivated and signed out.`)}
        />
      )}
      {dialog?.kind === 'reactivate' && (
        <ReactivateModal
          user={dialog.user}
          onClose={() => setDialog(null)}
          onDone={(updated) =>
            doneWith(
              updated.status === 'pending'
                ? `${dialog.user.fullName} was reactivated. They still need to verify their email before signing in.`
                : `${dialog.user.fullName} was reactivated.`,
            )
          }
        />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteModal
          user={dialog.user}
          onClose={() => setDialog(null)}
          onDone={(removed) => {
            const parts = Object.entries(removed)
              .filter(([, n]) => n > 0)
              .map(([table, n]) => `${n} ${REMOVED_LABELS[table] ?? table.replace(/_/g, ' ')}`);
            doneWith(
              `${dialog.user.fullName} was permanently deleted from the database${parts.length ? ` (also removed: ${parts.join(', ')})` : ''}.`,
            );
          }}
          onDeactivateInstead={() => setDialog({ kind: 'deactivate', user: dialog.user })}
        />
      )}
    </>
  );
}

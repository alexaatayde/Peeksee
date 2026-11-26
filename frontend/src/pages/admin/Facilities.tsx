import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { IcBuilding, IcEdit, IcPlus } from '../../components/admin/icons';
import {
  Badge,
  DataTable,
  Field,
  fieldErrorsOf,
  initialsOf,
  Modal,
  Note,
  PageTop,
  PanelHeader,
  roleLabel,
  SwitchRow,
  TableRow,
} from '../../components/admin/ui';
import { ApiError, get, patch, post } from '../../lib/api';
import type { AdminFacility, ManagedUser, UserListResponse } from '../../lib/types';

const COLUMNS = '2fr .8fr .8fr .9fr .9fr 52px';
const CODE_HINT = "2–8 letters or digits. Can't change once staff or patients belong to it.";

interface FormState {
  name: string;
  code: string;
  address: string;
  phone: string;
}
const EMPTY: FormState = { name: '', code: '', address: '', phone: '' };

function errorState(err: unknown, fallback: string): { message: string | null; fields: Record<string, string> } {
  if (err instanceof ApiError && err.code === 'VALIDATION') return { message: null, fields: fieldErrorsOf(err.details) };
  return { message: err instanceof ApiError ? err.message : fallback, fields: {} };
}

function AddFacility({ onAdded }: { onAdded: () => void }) {
  const [form, setForm] = useState<FormState>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFields({});
    setSaved(null);
    try {
      const res = await post<{ facility: AdminFacility }>('/api/facilities', form);
      setForm(EMPTY);
      setSaved(`${res.facility.name} added.`);
      onAdded();
    } catch (err) {
      const s = errorState(err, 'Unable to save the facility');
      setError(s.message);
      setFields(s.fields);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" style={{ flex: '1 1 320px', minWidth: 0 }} aria-labelledby="h-add">
      <PanelHeader id="h-add" icon={<IcPlus />} orange title="Add facility" />
      <form style={{ display: 'flex', flexDirection: 'column', gap: 16 }} onSubmit={(e) => void submit(e)}>
        <Field label="Facility name" htmlFor="f-name" error={fields.name}>
          <input className="inp" id="f-name" placeholder="e.g. Rural Health Unit 3" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="Facility code" htmlFor="f-code" hint={CODE_HINT} error={fields.code}>
          <input
            className="inp"
            id="f-code"
            placeholder="RHU3"
            value={form.code}
            onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
          />
        </Field>
        <Field label="Address" htmlFor="f-addr" error={fields.address}>
          <input className="inp" id="f-addr" placeholder="Barangay, Municipality, Province" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
        </Field>
        <Field label="Contact number" htmlFor="f-tel" error={fields.phone}>
          <input className="inp" id="f-tel" type="tel" placeholder="e.g. (043) 123 4567" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </Field>
        {error && <Note role="alert">{error}</Note>}
        {saved && (
          <Note tone="blue" role="status">
            {saved}
          </Note>
        )}
        <button className="btn" type="submit" style={{ alignSelf: 'flex-start' }} disabled={busy}>
          {busy ? 'Saving…' : 'Save facility'}
        </button>
      </form>
    </section>
  );
}

function EditFacilityModal({ facility, onClose, onSaved }: { facility: AdminFacility; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: facility.name,
    code: facility.code,
    type: facility.type,
    address: facility.address ?? '',
    phone: facility.phone ?? '',
    active: facility.status === 'active',
  });
  const [staff, setStaff] = useState<ManagedUser[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const codeLocked = facility.users > 0 || facility.patients > 0;

  useEffect(() => {
    get<UserListResponse>(`/api/users?scope=staff&pageSize=100&facility=${encodeURIComponent(facility.code)}`)
      .then((res) => setStaff(res.users))
      .catch(() => setStaff([]));
  }, [facility.code]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFields({});
    try {
      const { active, code, ...rest } = form;
      await patch(`/api/facilities/${facility.id}`, {
        ...rest,
        ...(codeLocked ? {} : { code }),
        status: active ? 'active' : 'inactive',
      });
      onSaved();
    } catch (err) {
      const s = errorState(err, 'Unable to save changes');
      setError(s.message);
      setFields(s.fields);
      setBusy(false);
    }
  }

  return (
    <Modal title={`Edit ${facility.name}`} icon={<IcEdit />} onClose={onClose}>
      <form className="form" onSubmit={(e) => void submit(e)}>
        <Field label="Facility name" htmlFor="e-name" error={fields.name} full>
          <input className="inp" id="e-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="Facility code" htmlFor="e-code" error={fields.code} hint={codeLocked ? 'Locked: staff or patients already belong to this facility.' : CODE_HINT}>
          <input
            className="inp mono"
            id="e-code"
            value={form.code}
            disabled={codeLocked}
            onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
          />
        </Field>
        <Field label="Type" htmlFor="e-type">
          <select className="inp" id="e-type" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as AdminFacility['type'] })}>
            <option value="rhu">Rural Health Unit</option>
            <option value="bhs">Barangay Health Station</option>
          </select>
        </Field>
        <Field label="Address" htmlFor="e-addr" error={fields.address} full>
          <input className="inp" id="e-addr" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
        </Field>
        <Field label="Contact number" htmlFor="e-tel" error={fields.phone} full>
          <input className="inp" id="e-tel" type="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </Field>
        <div className="full">
          <SwitchRow
            title="Active"
            hint="Inactive facilities are hidden from sign-up and new staff assignments."
            on={form.active}
            onChange={(active) => setForm({ ...form, active })}
          />
        </div>
        <div className="fld full">
          <label>Assigned staff</label>
          {staff === null && <span className="t2">Loading…</span>}
          {staff?.length === 0 && <span className="t2">No staff assigned yet.</span>}
          {staff && staff.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {staff.map((u) => (
                <div key={u.id} className="cell2" style={{ padding: '8px 12px', borderRadius: 14, background: '#F0F5FB' }}>
                  <span className="av sm">{initialsOf(u.fullName)}</span>
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="t1" style={{ display: 'block' }}>
                      {u.fullName}
                    </span>
                    <span className="t2">{roleLabel(u.role)}</span>
                  </span>
                  <Badge tone={u.status === 'active' ? 'on' : u.status === 'pending' ? 'warn' : 'off'}>
                    {u.status === 'active' ? 'Active' : u.status === 'pending' ? 'Pending' : 'Inactive'}
                  </Badge>
                </div>
              ))}
            </div>
          )}
          <span className="hint">
            Assign or move staff from <Link to={`/admin/users?facility=${encodeURIComponent(facility.code)}`}>Users</Link> (Edit → Facility).
          </span>
        </div>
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

/** SuperAdmin Facilities (screens/Facilities.html): list, add, edit / deactivate. */
export function Facilities() {
  const [rows, setRows] = useState<AdminFacility[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<AdminFacility | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows((await get<{ facilities: AdminFacility[] }>('/api/facilities')).facilities);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load facilities');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <PageTop crumb="People / Facilities" title="Facilities" sub="Rural Health Units using PeekSee. Every user and patient belongs to one." />

      <div className="row">
        <section className="panel" style={{ flex: '999 1 560px', minWidth: 0 }} aria-labelledby="h-fac">
          <PanelHeader id="h-fac" icon={<IcBuilding />} title="All facilities">
            {rows && <span className="chip">{rows.length === 1 ? '1 facility' : `${rows.length} facilities`}</span>}
          </PanelHeader>
          {error && (
            <div style={{ marginBottom: 16 }}>
              <Note role="alert">{error}</Note>
            </div>
          )}
          <DataTable columns={COLUMNS} minWidth={640} headers={['Facility', 'Code', 'Users', 'Patients', 'Status', '']}>
            {!rows && !error && <p className="t2" style={{ margin: '8px 18px' }}>Loading facilities…</p>}
            {rows?.length === 0 && <p className="t2" style={{ margin: '8px 18px' }}>No facilities yet. Add the first one.</p>}
            {rows?.map((f) => (
              <TableRow key={f.id} columns={COLUMNS}>
                <span style={{ minWidth: 0 }}>
                  <span className="t1" style={{ display: 'block' }}>
                    {f.name}
                  </span>
                  <span className="t2" style={{ display: 'block' }}>
                    {f.address ?? '—'}
                  </span>
                </span>
                <span className="mono">{f.code}</span>
                <span>{f.users}</span>
                <span>{f.patients}</span>
                <span>
                  <Badge tone={f.status === 'active' ? 'on' : 'off'}>{f.status === 'active' ? 'Active' : 'Inactive'}</Badge>
                </span>
                <button className="kb" type="button" aria-label={`Edit ${f.name}`} onClick={() => setEditing(f)}>
                  <IcEdit />
                </button>
              </TableRow>
            ))}
          </DataTable>
        </section>

        <AddFacility onAdded={() => void load()} />
      </div>

      {editing && (
        <EditFacilityModal
          facility={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
    </>
  );
}

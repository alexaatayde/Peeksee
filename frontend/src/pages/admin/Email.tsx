import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { IcMailBold, IcSend } from '../../components/admin/icons';
import { Badge, DataTable, fieldErrorsOf, formatDateTime, formatLogTime, Note, PageTop, PanelHeader, TableRow, type BadgeTone } from '../../components/admin/ui';
import { ApiError, api, get, post } from '../../lib/api';
import type { OutboxEmail, SmtpAdmin } from '../../lib/types';

const COLUMNS = '1.6fr 1.3fr .9fr .7fr 1fr 110px';

interface FormState {
  host: string;
  port: string;
  user: string;
  password: string;
  from: string;
  appBaseUrl: string;
}

function formFrom(s: SmtpAdmin): FormState {
  return { host: s.host ?? '', port: s.port ? String(s.port) : '587', user: s.user ?? '', password: '', from: s.from ?? '', appBaseUrl: s.appBaseUrl ?? '' };
}

function statusBadge(s: SmtpAdmin): [BadgeTone, string] {
  if (!s.configured) return ['off', 'Not configured'];
  if (!s.lastCheck) return ['neu', 'Not tested'];
  return s.lastCheck.ok ? ['on', 'Connected'] : ['off', 'Connection failed'];
}

const STATUS: Record<OutboxEmail['status'], [BadgeTone, string]> = {
  sent: ['on', 'Sent'],
  queued: ['warn', 'Queued'],
  failed: ['off', 'Failed'],
  // Never sent (P5): the link ran out, or it was replaced or revoked.
  expired: ['neu', 'Expired'],
  cancelled: ['neu', 'Cancelled'],
};

type Msg = { tone: 'blue' | 'orange'; text: string } | null;

/** SuperAdmin Email / SMTP (screens/Email.html): relay settings, tests, outbox. */
export function Email() {
  const [smtp, setSmtp] = useState<SmtpAdmin | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<Msg>(null);
  const [failedSave, setFailedSave] = useState(false);
  const [busy, setBusy] = useState<'save' | 'connection' | 'email' | null>(null);
  const [outbox, setOutbox] = useState<{ emails: OutboxEmail[]; failed: number } | null>(null);
  const [outboxMsg, setOutboxMsg] = useState<Msg>(null);
  const [error, setError] = useState<string | null>(null);

  const loadOutbox = useCallback(async () => {
    try {
      setOutbox(await get<{ emails: OutboxEmail[]; failed: number }>('/api/email-outbox'));
    } catch (err) {
      setOutboxMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'Unable to load the outbox' });
    }
  }, []);

  useEffect(() => {
    get<SmtpAdmin>('/api/system/smtp')
      .then((s) => {
        setSmtp(s);
        setForm(formFrom(s));
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'Unable to load the SMTP settings'));
    void loadOutbox();
  }, [loadOutbox]);

  async function save(e: FormEvent | null, saveWithoutTest = false) {
    e?.preventDefault();
    if (!form) return;
    setBusy('save');
    setMsg(null);
    setFields({});
    try {
      const res = await api<SmtpAdmin>('/api/system/smtp', {
        method: 'PUT',
        body: JSON.stringify({
          host: form.host.trim(),
          port: Number(form.port),
          user: form.user.trim(),
          ...(form.password ? { password: form.password } : {}),
          from: form.from.trim(),
          appBaseUrl: form.appBaseUrl.trim(),
          ...(saveWithoutTest ? { saveWithoutTest: true } : {}),
        }),
      });
      setSmtp(res);
      setForm(formFrom(res));
      setFailedSave(false);
      setMsg({
        tone: saveWithoutTest ? 'orange' : 'blue',
        text: saveWithoutTest
          ? 'Saved without a successful login test. Verification emails will queue until the server accepts these settings.'
          : 'Saved. The server accepted the login; verification emails use these settings from now on.',
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VALIDATION') setFields(fieldErrorsOf(err.details));
      setFailedSave(err instanceof ApiError && err.code === 'SMTP_TEST_FAILED');
      setMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'Unable to save the settings' });
      // A failed login test is recorded; refresh the badge.
      void get<SmtpAdmin>('/api/system/smtp').then(setSmtp).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  }

  async function test(mode: 'connection' | 'email') {
    setBusy(mode);
    setMsg(null);
    try {
      if (mode === 'connection') {
        const r = await post<{ ok: boolean; hint: string | null }>('/api/system/smtp/test', { mode });
        setMsg(
          r.ok
            ? { tone: 'blue', text: `Connected and logged in to ${smtp?.host}. No email was sent.` }
            : { tone: 'orange', text: `Connection failed: ${r.hint ?? 'see Activity Logs'}` },
        );
        setSmtp(await get<SmtpAdmin>('/api/system/smtp'));
      } else {
        const r = await post<{ delivery: 'sent' | 'queued' | 'unavailable'; to: string; hint: string | null }>('/api/system/smtp/test', { mode });
        setMsg(
          r.delivery === 'sent'
            ? { tone: 'blue', text: `The mail server accepted the test email for ${r.to}. Check that inbox — acceptance by the server isn't proof it arrived.` }
            : r.delivery === 'queued'
              ? { tone: 'orange', text: `Not sent yet — the test email is queued for retry${r.hint ? ` (${r.hint})` : ''}.` }
              : { tone: 'orange', text: "Not sent — SMTP isn't configured. The test email is waiting in the outbox." },
        );
        void loadOutbox();
      }
    } catch (err) {
      setMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'The test failed' });
    } finally {
      setBusy(null);
    }
  }

  async function retry(m: OutboxEmail) {
    setOutboxMsg(null);
    try {
      const r = await post<{ delivery: string; hint: string | null }>(`/api/email-outbox/${m.id}/retry`);
      setOutboxMsg(
        r.delivery === 'sent'
          ? { tone: 'blue', text: `Sent to ${m.to} (accepted by the mail server).` }
          : { tone: 'orange', text: `Still not sent to ${m.to} — back in the queue${r.hint ? ` (${r.hint})` : ''}.` },
      );
    } catch (err) {
      setOutboxMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'Retry failed' });
    } finally {
      void loadOutbox();
    }
  }

  const set = (k: keyof FormState) => (e: { target: { value: string } }) => form && setForm({ ...form, [k]: e.target.value });
  const localBase = form && /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(form.appBaseUrl.trim());
  const [tone, label] = smtp ? statusBadge(smtp) : (['neu', '…'] as [BadgeTone, string]);

  return (
    <>
      <PageTop crumb="System / Email" title="Email / SMTP" sub="Mail server for patient verification emails, plus the outbox queue." />
      {error && <Note role="alert">{error}</Note>}

      <section className="panel" aria-labelledby="h-smtp">
        <PanelHeader id="h-smtp" icon={<IcMailBold />} title="SMTP settings">
          <Badge tone={tone}>{label}</Badge>
        </PanelHeader>
        {smtp && (
          <p className="ps">
            {smtp.source === 'settings'
              ? `Saved here ${smtp.savedAt ? formatDateTime(smtp.savedAt) : ''}${smtp.savedBy ? ` by ${smtp.savedBy}` : ''}.`
              : smtp.source === 'env'
                ? 'Using the SMTP_* settings from the environment. Saving here replaces them.'
                : 'No mail server is set up — verification emails wait in the outbox.'}
            {smtp.lastCheck && ` Last login test: ${smtp.lastCheck.ok ? 'passed' : 'failed'} ${formatDateTime(smtp.lastCheck.at)}.`}
          </p>
        )}
        {form && (
          <form onSubmit={(e) => void save(e)}>
            <div className="form">
              <div className="fld">
                <label htmlFor="s-host">SMTP host</label>
                <input className="inp" id="s-host" placeholder="smtp.gmail.com" value={form.host} onChange={set('host')} />
                {fields.host && <span className="hint" style={{ color: '#9E3A0C' }}>{fields.host}</span>}
              </div>
              <div className="fld">
                <label htmlFor="s-port">Port</label>
                <input className="inp" id="s-port" inputMode="numeric" value={form.port} onChange={set('port')} />
                <span className="hint">{Number(form.port) === 465 ? 'TLS (465)' : 'STARTTLS (587)'}</span>
              </div>
              <div className="fld">
                <label htmlFor="s-user">Username</label>
                <input className="inp" id="s-user" autoComplete="off" placeholder="SMTP username" value={form.user} onChange={set('user')} />
              </div>
              <div className="fld">
                <label htmlFor="s-pass">App password</label>
                <input
                  className="inp"
                  id="s-pass"
                  type="password"
                  autoComplete="new-password"
                  placeholder={smtp?.passwordSet ? '•••••••••••• (saved)' : 'App password'}
                  value={form.password}
                  onChange={set('password')}
                />
                <span className="hint">{smtp?.passwordSet ? 'Leave blank to keep the saved password. It is never shown.' : 'Stored encrypted. It is never shown.'}</span>
              </div>
              <div className="fld">
                <label htmlFor="s-from">From address</label>
                <input className="inp" id="s-from" placeholder="PeekSee <no-reply@…>" value={form.from} onChange={set('from')} />
                {fields.from && <span className="hint" style={{ color: '#9E3A0C' }}>{fields.from}</span>}
              </div>
              <div className="fld">
                <label htmlFor="s-base">APP_BASE_URL</label>
                <input className="inp" id="s-base" placeholder="http://192.168.1.50:5173" value={form.appBaseUrl} onChange={set('appBaseUrl')} />
                <span className="hint" style={localBase ? { color: '#9E3A0C' } : undefined}>
                  {localBase
                    ? "localhost only works on this machine — patients' phones can't open these links."
                    : "Used in verification links. Must be reachable from patients' phones."}
                </span>
              </div>
            </div>
            {msg && (
              <div style={{ marginTop: 16 }}>
                <Note tone={msg.tone} role={msg.tone === 'orange' ? 'alert' : 'status'}>
                  {msg.text}
                </Note>
              </div>
            )}
            {failedSave && (
              <div style={{ marginTop: 12 }}>
                <Note>
                  Saving anyway replaces the current settings even though the server refused the login — verification emails will stop going
                  out until that is fixed. Only do this if the unit is offline right now.{' '}
                  <button type="button" className="btn2 danger" style={{ minHeight: 32, marginLeft: 8 }} onClick={() => void save(null, true)} disabled={busy !== null}>
                    Save anyway
                  </button>
                </Note>
              </div>
            )}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 20 }}>
              <button className="btn" type="submit" disabled={busy !== null}>
                {busy === 'save' ? 'Testing & saving…' : 'Save settings'}
              </button>
              <button className="btn2" type="button" onClick={() => void test('connection')} disabled={busy !== null || !smtp?.configured}>
                {busy === 'connection' ? 'Testing…' : 'Test connection'}
              </button>
              <button className="btn2" type="button" onClick={() => void test('email')} disabled={busy !== null}>
                {busy === 'email' ? 'Sending…' : 'Send test email'}
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="panel" aria-labelledby="h-out">
        <PanelHeader id="h-out" icon={<IcSend />} orange title="Outbox">
          {outbox && <span className="chip">{outbox.failed} failed</span>}
        </PanelHeader>
        {outboxMsg && (
          <div style={{ marginBottom: 16 }}>
            <Note tone={outboxMsg.tone} role={outboxMsg.tone === 'orange' ? 'alert' : 'status'}>
              {outboxMsg.text}
            </Note>
          </div>
        )}
        <DataTable columns={COLUMNS} minWidth={780} headers={['Recipient', 'Type', 'Status', 'Tries', 'Queued', '']}>
          {outbox?.emails.length === 0 && <p className="t2" style={{ margin: '8px 18px' }}>No emails yet.</p>}
          {outbox?.emails.map((m) => (
            <TableRow key={m.id} columns={COLUMNS}>
              <span className="mono">{m.to}</span>
              <span>{m.type}</span>
              <span style={{ minWidth: 0 }}>
                <Badge tone={STATUS[m.status][0]}>{STATUS[m.status][1]}</Badge>
                {m.reason && (
                  <span className="t2" style={{ display: 'block', marginTop: 2 }}>
                    {m.reason}
                  </span>
                )}
              </span>
              <span>{m.tries}</span>
              <span className="t2">{formatLogTime(m.queuedAt)}</span>
              <span style={{ display: 'flex', justifyContent: 'flex-end' }}>
                {m.canRetry && (
                  <button className="btn2" type="button" onClick={() => void retry(m)} aria-label={`Retry email to ${m.to}`}>
                    Retry
                  </button>
                )}
              </span>
            </TableRow>
          ))}
        </DataTable>
      </section>
    </>
  );
}

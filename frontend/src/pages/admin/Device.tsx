import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { IcBoard, IcBulb, IcCameraBold, IcPrinter } from '../../components/admin/icons';
import { Badge, formatDateTime, Note, PageTop, PanelHeader, type BadgeTone } from '../../components/admin/ui';
import { ApiError, api, get, post } from '../../lib/api';
import type { DeviceStatus, ImagePayload, ServiceState } from '../../lib/types';

const fill: CSSProperties = { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' };

const SERVICE: Record<ServiceState, [BadgeTone, string]> = {
  active: ['on', 'Running'],
  activating: ['warn', 'Starting'],
  inactive: ['off', 'Stopped'],
  failed: ['off', 'Failed'],
  unavailable: ['neu', 'Not available (no systemd)'],
};

function cameraBadge(d: DeviceStatus, streaming: boolean): [BadgeTone, string] {
  if (d.camera.mode === 'mock') return ['warn', streaming ? 'Streaming (simulated)' : 'Mock camera'];
  if (streaming) return ['on', 'Streaming'];
  return d.camera.status === 'ready' ? ['on', 'Ready'] : ['off', 'Not connected'];
}

function ledBadge(d: DeviceStatus): [BadgeTone, string] {
  if (d.leds.provider === 'mock') return ['warn', 'Mock LEDs'];
  return d.leds.available ? ['on', 'Ready'] : ['off', 'Not connected'];
}

function printerBadge(d: DeviceStatus): [BadgeTone, string] {
  const p = d.printer;
  if (p.mode === 'mock') return ['warn', 'Mock printer'];
  if (!p.available) return ['off', 'Not connected'];
  if (!p.lastTest || p.lastTest.provider !== 'cups') return ['neu', 'Not tested'];
  return p.lastTest.ok ? ['on', 'Test page printed'] : ['off', 'Last test failed'];
}

/** IR camera: live preview (existing MJPEG stream) and a one-off test frame. */
function CameraPanel({ d, onError }: { d: DeviceStatus; onError: (msg: string | null) => void }) {
  const [streaming, setStreaming] = useState(false);
  const [frame, setFrame] = useState<{ image: ImagePayload; provider: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function captureFrame() {
    setBusy(true);
    onError(null);
    try {
      setStreaming(false);
      setFrame(await post<{ image: ImagePayload; provider: string }>('/api/system/device/camera/test-frame', {}));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'Unable to capture a test frame');
    } finally {
      setBusy(false);
    }
  }

  const [tone, label] = cameraBadge(d, streaming);
  const simulated = d.camera.mode === 'mock';
  return (
    <section className="panel" aria-labelledby="h-cam">
      <PanelHeader id="h-cam" icon={<IcCameraBold />} title="IR camera">
        <Badge tone={tone}>{label}</Badge>
      </PanelHeader>
      <div className="prev">
        {streaming ? (
          <img
            src="/api/camera/preview"
            alt="Live camera preview"
            style={fill}
            onError={() => {
              setStreaming(false);
              onError('The camera preview stopped or could not start.');
            }}
          />
        ) : frame ? (
          <img src={`data:${frame.image.mime};base64,${frame.image.b64}`} alt="Camera test frame" style={fill} />
        ) : (
          <span className="ring" />
        )}
        <span style={{ position: 'absolute', bottom: 12 }}>
          {streaming
            ? simulated ? 'Simulated preview (HARDWARE_MODE=mock)' : 'Live preview'
            : frame
              ? `Test frame${frame.provider === 'mock' ? ' · simulated' : ''} · not saved`
              : 'Camera off'}
        </span>
      </div>
      {d.camera.details && d.camera.status !== 'ready' && (
        <p className="t2" style={{ margin: '10px 0 0' }}>
          {d.camera.details}
        </p>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 16 }}>
        <button
          className="btn3"
          type="button"
          onClick={() => {
            onError(null);
            setFrame(null);
            setStreaming((v) => !v);
          }}
        >
          {streaming ? 'Stop preview' : 'Start preview'}
        </button>
        <button className="btn2" type="button" onClick={() => void captureFrame()} disabled={busy || d.busy}>
          {busy ? 'Capturing…' : 'Capture test frame'}
        </button>
      </div>
    </section>
  );
}

function LedPanel({ d, onSaved }: { d: DeviceStatus; onSaved: () => void }) {
  const start = d.leds.defaults ?? d.leds.levels;
  const [ir, setIr] = useState(start.ir);
  const [wl, setWl] = useState(start.white);
  const [busy, setBusy] = useState<'flash' | 'save' | null>(null);
  const [msg, setMsg] = useState<{ tone: 'blue' | 'orange'; text: string } | null>(null);
  const simulated = d.leds.provider === 'mock';
  const unavailable = d.leds.provider === 'raspberrypi' && !d.leds.available;

  async function run(kind: 'flash' | 'save') {
    setBusy(kind);
    setMsg(null);
    try {
      if (kind === 'flash') {
        await post('/api/system/device/leds/flash', { ir, white: wl });
        setMsg({ tone: 'blue', text: simulated ? 'Flash sequence ran on the mock LEDs — no light turned on.' : 'Flashed IR, then white, and restored the LEDs.' });
      } else {
        await api('/api/system/device/leds', { method: 'PUT', body: JSON.stringify({ ir, white: wl }) });
        setMsg({ tone: 'blue', text: 'Saved. Captures use these levels from now on.' });
        onSaved();
      }
    } catch (err) {
      setMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'The LED request failed' });
    } finally {
      setBusy(null);
    }
  }

  const [tone, label] = ledBadge(d);
  return (
    <section className="panel" aria-labelledby="h-led">
      <PanelHeader id="h-led" icon={<IcBulb />} orange title="LED illumination (GPIO PWM)">
        <Badge tone={tone}>{label}</Badge>
      </PanelHeader>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div className="fld">
          <label htmlFor="ir">IR LED brightness · {ir}%</label>
          <input id="ir" type="range" min={0} max={100} value={ir} onChange={(e) => setIr(Number(e.target.value))} />
        </div>
        <div className="fld">
          <label htmlFor="wl">White LED (fixation) · {wl}%</label>
          <input id="wl" type="range" min={0} max={100} value={wl} onChange={(e) => setWl(Number(e.target.value))} />
        </div>
        {simulated && <Note>Simulated LEDs (GPIO_MODE=mock): the controls work against the mock, no light turns on.</Note>}
        {unavailable && <Note role="alert">LED control unavailable{d.leds.details ? `: ${d.leds.details}` : ''}.</Note>}
        {msg && (
          <Note tone={msg.tone} role={msg.tone === 'orange' ? 'alert' : 'status'}>
            {msg.text}
          </Note>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          <button className="btn2" type="button" onClick={() => void run('flash')} disabled={busy !== null || unavailable || d.busy}>
            {busy === 'flash' ? 'Flashing…' : 'Flash test'}
          </button>
          <button className="btn2" type="button" onClick={() => void run('save')} disabled={busy !== null}>
            {busy === 'save' ? 'Saving…' : 'Save as default'}
          </button>
        </div>
      </div>
    </section>
  );
}

function PrinterPanel({ d, onChange }: { d: DeviceStatus; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'blue' | 'orange'; text: string } | null>(null);
  const p = d.printer;
  const isMock = p.mode === 'mock';

  async function choose(name: string) {
    setMsg(null);
    try {
      await api('/api/system/device/printer', { method: 'PUT', body: JSON.stringify({ printer: name }) });
      onChange();
    } catch (err) {
      setMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'Unable to set the printer' });
    }
  }

  async function testPage() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await post<{ printer: string; jobId: string; provider: string }>('/api/system/device/printer/test', {});
      setMsg({
        tone: 'blue',
        text: res.provider === 'mock' ? 'The mock printer accepted the test page — nothing was printed.' : `Sent to ${res.printer} (job ${res.jobId}).`,
      });
    } catch (err) {
      setMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'The test page failed' });
    } finally {
      setBusy(false);
      onChange();
    }
  }

  const [tone, label] = printerBadge(d);
  return (
    <section className="panel" aria-labelledby="h-prt">
      <PanelHeader id="h-prt" icon={<IcPrinter />} title="Printer (CUPS)">
        <Badge tone={tone}>{label}</Badge>
      </PanelHeader>
      <div className="fld" style={{ marginBottom: 14 }}>
        <label htmlFor="p-sel">Default printer</label>
        <select className="inp" id="p-sel" value={p.defaultPrinter ?? ''} disabled={isMock || p.printers.length === 0} onChange={(e) => void choose(e.target.value)}>
          <option value="" disabled>
            {isMock ? 'mock-printer (simulated)' : p.printers.length === 0 ? 'No printers found in CUPS' : 'Select printer'}
          </option>
          {!isMock && p.printers.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        {!isMock && p.listError && <span className="hint">{p.details ?? p.listError}</span>}
      </div>
      <div className="kv">
        <span>Print jobs today</span>
        <span>{p.jobsToday}</span>
      </div>
      <div className="kv">
        <span>Failed jobs</span>
        <span>{p.failedToday}</span>
      </div>
      {p.lastTest && (
        <div className="kv">
          <span>Last test page</span>
          <span>
            {p.lastTest.ok ? 'Sent' : 'Failed'} · {formatDateTime(p.lastTest.at)}
          </span>
        </div>
      )}
      {msg && (
        <div style={{ marginTop: 14 }}>
          <Note tone={msg.tone} role={msg.tone === 'orange' ? 'alert' : 'status'}>
            {msg.text}
          </Note>
        </div>
      )}
      <button className="btn2" type="button" style={{ marginTop: 14 }} onClick={() => void testPage()} disabled={busy}>
        {busy ? 'Printing…' : 'Print test page'}
      </button>
    </section>
  );
}

function PiPanel({ d }: { d: DeviceStatus }) {
  const done = d.pi.checklist.filter((c) => c.done).length;
  const missing = d.pi.checklist.filter((c) => !c.done);
  const svc = (s: ServiceState) => <Badge tone={SERVICE[s][0]}>{SERVICE[s][1]}</Badge>;
  return (
    <section className="panel" aria-labelledby="h-pi">
      <PanelHeader id="h-pi" icon={<IcBoard />} title="Raspberry Pi 5" />
      <div className="kv">
        <span>Board</span>
        <span>{d.pi.board ?? 'Not a Raspberry Pi'}</span>
      </div>
      <div className="kv">
        <span>Kiosk mode</span>
        <span>{d.pi.kiosk === 'active' ? <Badge tone="on">Pi browser signed in</Badge> : <Badge tone="neu">Not detected</Badge>}</span>
      </div>
      <div className="kv">
        <span>API service (systemd)</span>
        <span>{svc(d.pi.services.backend)}</span>
      </div>
      <div className="kv">
        <span>Sidecar service (systemd)</span>
        <span>{svc(d.pi.services.sidecar)}</span>
      </div>
      <div className="kv">
        <span>CPU temperature</span>
        <span>{d.pi.cpuTemperatureC === null ? '—' : `${d.pi.cpuTemperatureC} °C`}</span>
      </div>
      <div className="kv">
        <span>Setup checklist</span>
        <span>
          {done} of {d.pi.checklist.length} done
        </span>
      </div>
      {missing.length > 0 && (
        <p className="t2" style={{ margin: '4px 0 0' }}>
          Still to do: {missing.map((c) => c.label).join(' · ')}
        </p>
      )}
    </section>
  );
}

/** SuperAdmin Device & Hardware (screens/Device.html), backed by the real providers. */
export function Device() {
  const [d, setD] = useState<DeviceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setD(await get<DeviceStatus>('/api/system/device'));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load the device status');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <PageTop crumb="System / Device & Hardware" title="Device & Hardware" sub="Test the Raspberry Pi camera, LEDs and printer before screening day." />
      {error && <Note role="alert">{error}</Note>}
      {d?.busy && <Note>A screening is in progress on this unit — the flash test and test frame are paused until it finishes.</Note>}
      {actionError && <Note role="alert">{actionError}</Note>}
      {!d && !error && <p className="t2">Checking the hardware…</p>}
      {d && (
        <div className="grid2">
          <CameraPanel d={d} onError={setActionError} />
          <LedPanel d={d} onSaved={() => void load()} />
          <PrinterPanel d={d} onChange={() => void load()} />
          <PiPanel d={d} />
        </div>
      )}
    </>
  );
}

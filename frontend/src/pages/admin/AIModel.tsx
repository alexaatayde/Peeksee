import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { IcChipSmall, IcEye, IcFile, IcUpload } from '../../components/admin/icons';
import { Badge, DropZone, formatBytes, formatDateTime, Note, PageTop, PanelHeader } from '../../components/admin/ui';
import { ApiError, api, get, post } from '../../lib/api';
import type { AiTestResult, ImagePayload, SystemAi } from '../../lib/types';
import { useMeta } from '../../stores/meta';

const CLASS_LABELS: Record<string, string> = { normal: 'Normal', referral: 'Referral Needed', inconclusive: 'Inconclusive' };

const dataUrl = (img: ImagePayload) => `data:${img.mime};base64,${img.b64}`;
const fill: CSSProperties = { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' };

function outputClasses(outputs: number | null | undefined): string {
  if (outputs === 3) return 'Normal · Referral Needed · Inconclusive';
  if (outputs === 1 || outputs === 2) return 'Normal · Referral Needed';
  return 'Checked on each run';
}

function UploadPanel({ maxBytes, onInstalled }: { maxBytes: number; onInstalled: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [versionLabel, setVersionLabel] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  function pick(f: File) {
    setDone(null);
    if (!f.name.toLowerCase().endsWith('.onnx')) return setError('Choose an .onnx file.');
    if (f.size > maxBytes) return setError(`That file is ${formatBytes(f.size)}; the limit is ${formatBytes(maxBytes)}.`);
    setError(null);
    setFile(f);
  }

  async function upload() {
    if (!file) return setError('Choose an .onnx file first.');
    if (!versionLabel.trim()) return setError('Enter a version label.');
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const q = new URLSearchParams({ versionLabel: versionLabel.trim(), ...(notes.trim() ? { notes: notes.trim() } : {}) });
      const res = await api<SystemAi & { dryRunMs: number }>(`/api/system/ai/model?${q}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      setDone(
        `Installed ${res.model?.version ?? versionLabel} — it loaded and completed a test run (${res.dryRunMs} ms). ${
          res.mode === 'mock' ? 'Switch the inference mode to ONNX to use it.' : 'Screenings use it from now on.'
        }`,
      );
      setFile(null);
      setVersionLabel('');
      setNotes('');
      onInstalled();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="h-up">
      <PanelHeader id="h-up" icon={<IcUpload />} orange title="Upload new model" />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <DropZone
          accept=".onnx"
          icon={<IcFile />}
          title={file ? file.name : 'Drop a .onnx file or browse'}
          hint={file ? formatBytes(file.size) : `INT8 quantized · max ${formatBytes(maxBytes)}`}
          onFile={pick}
          disabled={busy}
        />
        <div className="fld">
          <label htmlFor="m-ver">Version label</label>
          <input className="inp" id="m-ver" placeholder="e.g. v1.0-effnet-b0" value={versionLabel} onChange={(e) => setVersionLabel(e.target.value)} />
        </div>
        <div className="fld">
          <label htmlFor="m-notes">Release notes</label>
          <input className="inp" id="m-notes" placeholder="Dataset, cross-validation result" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {error && <Note role="alert">{error}</Note>}
        {done && (
          <Note tone="blue" role="status">
            {done}
          </Note>
        )}
        <button className="btn" type="button" style={{ alignSelf: 'flex-start' }} onClick={() => void upload()} disabled={busy}>
          {busy ? 'Uploading & validating…' : 'Upload & validate'}
        </button>
      </div>
    </section>
  );
}

/**
 * SuperAdmin AI Model (screens/AIModel.html). Everything shown about the
 * model is what the sidecar reports after loading the file; this screen never
 * claims accuracy or clinical validation.
 */
export function AIModel() {
  const [data, setData] = useState<SystemAi | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [test, setTest] = useState<AiTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await get<SystemAi>('/api/system/ai'));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load the AI model status');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function setMode(mode: 'mock' | 'onnx') {
    if (!data || data.mode === mode) return;
    setSwitching(true);
    setModeError(null);
    try {
      setData(await api<SystemAi>('/api/system/ai/mode', { method: 'PUT', body: JSON.stringify({ mode }) }));
      setTest(null);
      void useMeta.getState().fetchMeta(); // app-wide mock labels follow the switch
    } catch (err) {
      setModeError(err instanceof ApiError ? err.message : 'Unable to change the inference mode');
    } finally {
      setSwitching(false);
    }
  }

  async function runTest() {
    setTesting(true);
    setTestError(null);
    try {
      setTest(await post<AiTestResult>('/api/system/ai/test', {}));
    } catch (err) {
      setTestError(err instanceof ApiError ? err.message : 'The test run failed');
    } finally {
      setTesting(false);
    }
  }

  const model = data?.model;
  const loaded = Boolean(model?.loaded);

  return (
    <>
      <PageTop crumb="System / AI Model" title="AI Model" sub="The EfficientNet classifier behind every screening result." />

      {error && <Note role="alert">{error}</Note>}
      {data?.mode === 'mock' && (
        <Note>
          Running in <b>mock mode</b>.{' '}
          {loaded ? 'A model is installed but not in use, so results' : 'No .onnx model is installed, so results'} are simulated and must not
          be released to patients.
        </Note>
      )}
      {data?.mode === 'onnx' && !loaded && (
        <Note role="alert">
          ONNX mode is on, but the model is not available ({data.sidecar.reachable ? (model?.error ?? 'not loaded') : 'the vision sidecar is not reachable'}). Analyses will fail
          until it is fixed.
        </Note>
      )}

      <div className="grid2">
        <section className="panel" aria-labelledby="h-cur">
          <PanelHeader id="h-cur" icon={<IcChipSmall />} title="Current model" />
          <div className="kv">
            <span>Model file</span>
            <span className="mono">{loaded ? (model?.fileName ?? '—') : '—'}</span>
          </div>
          <div className="kv">
            <span>Model version</span>
            <span>{loaded ? model?.version : '—'}</span>
          </div>
          <div className="kv">
            <span>Model input</span>
            <span>{loaded ? `${model?.inputLayout} · 224 × 224 · RGB` : '—'}</span>
          </div>
          <div className="kv">
            <span>Output classes</span>
            <span>{loaded ? outputClasses(model?.outputs) : '—'}</span>
          </div>
          <div className="kv">
            <span>Grad-CAM</span>
            <span>
              {loaded && model?.gradCam === false ? (
                <Badge tone="off">Not supported by this model</Badge>
              ) : loaded ? (
                <Badge tone="neu">Supported · unverified</Badge>
              ) : (
                <Badge tone="neu">Unverified</Badge>
              )}
            </span>
          </div>
          <div className="kv">
            <span>Accuracy target</span>
            <span>≥ 75% (target, not measured here)</span>
          </div>
          {data?.installed && (
            <div className="kv">
              <span>Last upload</span>
              <span>
                {data.installed.versionLabel} · {formatDateTime(data.installed.uploadedAt)}
              </span>
            </div>
          )}
          {data && !data.sidecar.reachable && (
            <div className="kv">
              <span>Vision sidecar</span>
              <span>
                <Badge tone="off">Not reachable</Badge>
              </span>
            </div>
          )}
          <div style={{ marginTop: 18 }}>
            <p className="t1" style={{ margin: '0 0 10px' }}>
              Inference mode
            </p>
            <div className="chips" role="group" aria-label="Inference mode">
              {(['mock', 'onnx'] as const).map((m) => (
                <button
                  key={m}
                  className={data?.mode === m ? 'fchip on' : 'fchip'}
                  type="button"
                  onClick={() => void setMode(m)}
                  aria-pressed={data?.mode === m}
                  disabled={!data || switching}
                >
                  {m === 'mock' ? 'Mock' : 'ONNX'}
                </button>
              ))}
            </div>
            {modeError && (
              <p className="t2" role="alert" style={{ margin: '10px 0 0', color: '#9E3A0C' }}>
                {modeError}
              </p>
            )}
            {data?.modeSource === 'setting' && data.mode !== data.envMode && (
              <p className="t2" style={{ margin: '10px 0 0' }}>
                Set here; overrides INFERENCE_MODE={data.envMode} from the environment.
              </p>
            )}
          </div>
        </section>

        <UploadPanel maxBytes={data?.maxUploadBytes ?? 50 * 1024 * 1024} onInstalled={() => void load()} />
      </div>

      <section className="panel" aria-labelledby="h-test">
        <PanelHeader id="h-test" icon={<IcEye />} title="Test inference">
          <button className="btn3" type="button" onClick={() => void runTest()} disabled={testing || !data}>
            {testing ? 'Running…' : 'Run on sample image'}
          </button>
        </PanelHeader>
        <p className="ps">
          Runs a synthetic test frame through the current pipeline to check it works end to end. The result is not a clinical reading. Nothing is
          saved to a patient.
        </p>
        {testError && (
          <div style={{ marginBottom: 16 }}>
            <Note role="alert">{testError}</Note>
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
          <div className="prev">
            {test ? <img src={dataUrl(test.sample)} alt="Synthetic test frame" style={fill} /> : <span className="ring" />}
            <span style={{ position: 'absolute', bottom: 12 }}>Synthetic test frame</span>
          </div>
          <div className="prev">
            {test?.processedImage && <img src={dataUrl(test.processedImage)} alt="Processed image" style={fill} />}
            {test?.gradCamImage && <img src={dataUrl(test.gradCamImage)} alt="Grad-CAM overlay" style={fill} />}
            {!test && <span className="ring" />}
            <span style={{ position: 'absolute', bottom: 12 }}>
              {test && !test.gradCamImage ? 'No Grad-CAM (over budget or unsupported)' : 'Grad-CAM overlay'}
            </span>
          </div>
          <div className="fillp" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 10 }}>
            <span className="t2">Result</span>
            {test ? (
              <>
                <span style={{ fontSize: 22, fontWeight: 600 }}>{CLASS_LABELS[test.classification]}</span>
                <span className="t2">
                  Confidence {test.confidence.toFixed(2)} · {test.inferenceTimeMs} ms · {test.provider}
                </span>
                {test.provider === 'mock' && <Badge tone="warn">Simulated result</Badge>}
              </>
            ) : (
              <>
                <span style={{ fontSize: 22, fontWeight: 600, color: '#8AA0BD' }}>—</span>
                <span className="t2">Run a test to see output</span>
              </>
            )}
          </div>
        </div>
      </section>
    </>
  );
}

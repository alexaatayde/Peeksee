# PeekSee vision sidecar

Python 3.11 FastAPI service owning OpenCV preprocessing and ONNX Runtime (INT8)
inference for the PeekSee cataract screening workflow. The Express backend
reaches it over a Unix socket on the Pi and localhost TCP on Windows dev —
chosen by `SIDECAR_URL` (see the backend `.env.example`). The browser never
talks to the sidecar directly.

## Install

Python **3.11** is required (`.python-version`; Raspberry Pi OS Bookworm ships it). On macOS:
`brew install python@3.11`. On the Pi: `sudo apt install python3.11 python3.11-venv`.

```
python3.11 -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
python -m pip install --upgrade pip
pip install --require-hashes -r requirements.lock.txt
python --version                                        # must print 3.11.x
```

`requirements.lock.txt` pins every package, transitive ones included, to an exact version with
SHA-256 hashes for every platform's wheels (macOS arm64, Linux aarch64 for the Pi 5, x86-64), so
every install gets the same tested packages and nothing builds from source. `requirements.txt`
lists only the direct dependencies (also exact pins) and is the input the lock is generated from.

On any Python other than 3.11 the service still starts but logs an `UNSUPPORTED PYTHON` warning,
and `GET /health` reports `"pythonSupported": false` next to the running `"python"` version.

### Updating dependencies

1. Change the pin in `requirements.txt` (direct dependencies only).
2. Regenerate the lock with pip-tools, on Python 3.11:
   ```
   pip install pip-tools
   pip-compile --generate-hashes --strip-extras --no-emit-index-url \
     --output-file=requirements.lock.txt requirements.txt
   ```
3. Reinstall from the lock in a fresh venv, run `pytest`, then a capture → analyze on the Pi.

Keep `onnx` and `onnxruntime` in step: a model saved by a newer `onnx` (higher IR/opset) can be
rejected by an older `onnxruntime`.

## Run

```
# Pi (unix socket — matches SIDECAR_URL=http://unix:/run/peeksee/sidecar.sock:)
uvicorn app.main:app --uds /run/peeksee/sidecar.sock

# Windows dev (matches SIDECAR_URL=http://127.0.0.1:8400)
uvicorn app.main:app --host 127.0.0.1 --port 8400
```

Environment: `MODEL_PATH` (default `models/efficientnet/model_int8.onnx`),
`GRADCAM_BUDGET_MS` (500), `INCONCLUSIVE_THRESHOLD` (0.65).

**No patient data on disk.** Captures arrive as base64 bytes (`imagesB64`) that Express
decrypts in memory from its encrypted store; file paths are not accepted and the sidecar holds
no key. The preprocess → infer hand-off cache is in memory only (bounded, short-lived, and the
entry is dropped once `/infer` uses it). The processed visual and the Grad-CAM heatmap are
returned in the response (Express stores them encrypted); the Grad-CAM helper model is loaded
from memory. Nothing else is written.

## Endpoints

| Method & path | Purpose |
|---|---|
| `GET /health` | liveness, running `python` version + `pythonSupported`, model state (`loaded`, `version`, `path`) |
| `POST /preprocess` | `{imagesB64, seed?}` → full pipeline → 224×224 processed PNG visual (+ in-memory hand-off to `/infer`) |
| `POST /infer` | `{imagesB64, seed?, gradCam?, budgetMs?}` → preprocess (cache-aware) + ONNX inference + budget-gated Grad-CAM |

`/infer` contract (mirrored by the Express `inferenceResultSchema`):

```json
{
  "classification": "normal | referral | inconclusive",
  "confidence": 0.91,
  "inferenceTimeMs": 41.2,
  "modelVersion": "efficientnet-int8-v1",
  "preprocessTimeMs": 88.4,
  "gradCam": { "b64": "...", "mime": "image/png", "width": 224, "height": 224 },
  "processedImage": { "b64": "...", "mime": "image/png", "width": 224, "height": 224 }
}
```

Missing or incompatible model → `503 {"error": {"code": "MODEL_UNAVAILABLE", ...}}`;
a model that runs but returns unusable output (NaN, wrong size) → `500 INFERENCE_FAILED`.
Express surfaces both verbatim; the UI shows the unavailable/failed state, never a fake
result. The model and the Grad-CAM graph are loaded once (cached, reloaded when the file
changes) and warmed at startup.

### Model contract (for the trained EfficientNet-B0)

Checked when the model loads — anything else is `MODEL_UNAVAILABLE`:

- **Input:** one float tensor, NCHW `(1, 3, 224, 224)` or NHWC `(1, 224, 224, 3)`,
  **RGB**, ImageNet mean/std — exactly what `app/preprocess` produces. Dynamic
  batch/height/width dims are fine; a fixed size other than 224 is rejected.
- **Output:** 1, 2 or 3 values per image:
  - 1 → referral score (sigmoid) → Normal / Referral Needed
  - 2 → `[normal, referral]` (softmax)
  - 3 → `[normal, referral, inconclusive]` (softmax)
- With no inconclusive output, a top probability below `INCONCLUSIVE_THRESHOLD`
  (0.65) is reported as `inconclusive`. `confidence` is the real probability of
  the reported class.
- Optional ONNX metadata (`metadata_props`):
  `model_version` (shown on results/reports), `output_type` = `logits` (default)
  or `probabilities` (graph already ends in softmax/sigmoid), `class_labels`
  (e.g. `referral,normal` if the training class order differs).

Put the file at `sidecar/models/efficientnet/model_int8.onnx` (or set
`MODEL_PATH`), then check it with `curl http://127.0.0.1:8400/health` →
`model.loaded`, `inputLayout`, `outputs`, `outputType`.

## Preprocessing module (`app/preprocess/`)

The pipeline lives in `app/preprocess/pipeline.py` and is **importable by
training scripts unchanged**, so training and inference preprocess identically.

**Color: RGB everywhere.** OpenCV decodes BGR; the one BGR → RGB conversion
happens in `load_image` / `load_image_file`. Every stage takes and returns
uint8 RGB, and the ImageNet mean/std are applied in RGB order. Training must
load images with the same helper (not raw `cv2.imread`):

```python
import sys
sys.path.insert(0, "sidecar/app")
from preprocess.pipeline import load_image_file, preprocess, MEAN, STD, INPUT_SIZE

frames = [load_image_file(p) for p in paths]   # uint8 RGB (BGR→RGB once, here)
tensor, visual = preprocess(frames)
# tensor: float32 (1, 3, 224, 224) NCHW, RGB, ImageNet-normalized
# visual: uint8 RGB (224, 224, 3) processed visual for display/reports
```

Locked stage order: **triple-exposure temporal average → CLAHE (LAB luminance,
clip 2.0, 8×8) → bilateral filter (9, 75, 75) → artifact suppression
(saturated-region mask + inpainting) → resize 224×224 (INTER_AREA) →
normalize (ImageNet mean/std, NCHW float32)**. Each stage is a standalone,
unit-tested function.

## Grad-CAM

`app/inference/gradcam.py` computes Grad-CAM **exactly without gradients**:
for a GlobalAveragePool → linear head, the class weights are the classifier's
weight row, so the heatmap is a weighted sum of the last conv activations,
produced with a truncated ONNX graph. It is generated only when it fits the
per-request `budgetMs` (default 500 ms); otherwise it is omitted and the UI
hides the heatmap section (policy).

## Tests

```
pytest tests/            # per-stage unit tests (shape + dtype) + API contract
```

The API tests build a tiny stub ONNX model (Conv→GAP→MatMul) in `conftest.py`
— no real model weights are required.

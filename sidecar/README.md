# PeekSee vision sidecar

Python 3.11 FastAPI service owning OpenCV preprocessing and ONNX Runtime (INT8)
inference for the PeekSee cataract screening workflow. The Express backend
reaches it over a Unix socket on the Pi and localhost TCP on Windows dev —
chosen by `SIDECAR_URL` (see the backend `.env.example`). The browser never
talks to the sidecar directly.

## Install

```
python3.11 -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

## Run

```
# Pi (unix socket — matches SIDECAR_URL=http://unix:/run/peeksee/sidecar.sock:)
uvicorn app.main:app --uds /run/peeksee/sidecar.sock

# Windows dev (matches SIDECAR_URL=http://127.0.0.1:8400)
uvicorn app.main:app --host 127.0.0.1 --port 8400
```

Environment: `MODEL_PATH` (default `models/efficientnet/model_int8.onnx`),
`GRADCAM_BUDGET_MS` (500), `TENSOR_CACHE_DIR`, `INCONCLUSIVE_THRESHOLD` (0.65).

## Endpoints

| Method & path | Purpose |
|---|---|
| `GET /health` | liveness + model state (`loaded`, `version`, `path`) |
| `POST /preprocess` | full pipeline over capture file paths → 224×224 processed PNG visual + cached tensor |
| `POST /infer` | preprocess (cache-aware) + ONNX inference + budget-gated Grad-CAM |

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

Missing model → `503 {"error": {"code": "MODEL_UNAVAILABLE", ...}}`. Express
surfaces that verbatim; the UI shows a model-unavailable state, never a fake
result. Class convention: 3 logits → `[normal, referral, inconclusive]`;
2 logits → `[normal, referral]` with `inconclusive` when the top probability
is below `INCONCLUSIVE_THRESHOLD`.

## Preprocessing module (`app/preprocess/`)

The pipeline lives in `app/preprocess/pipeline.py` and is **importable by
training scripts unchanged**, so training and inference preprocess identically:

```python
import sys
sys.path.insert(0, "sidecar/app")
from preprocess.pipeline import preprocess, MEAN, STD, INPUT_SIZE

tensor, visual = preprocess([img1, img2, img3])  # uint8 BGR frames
# tensor: float32 (1, 3, 224, 224) NCHW, ImageNet-normalized
# visual: uint8 (224, 224, 3) processed visual for display/reports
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

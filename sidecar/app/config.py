"""Sidecar configuration (environment variables).

The Express backend reaches the sidecar through SIDECAR_URL. On the Pi the
sidecar runs on a Unix socket; on Windows dev it runs on localhost TCP. Both
are launch choices in how uvicorn is started (see README) — this module only
holds the service's own settings.
"""

import os
from pathlib import Path

SIDECAR_DIR = Path(__file__).resolve().parent.parent

MODEL_PATH = Path(os.environ.get("MODEL_PATH", str(SIDECAR_DIR / "models" / "efficientnet" / "model_int8.onnx")))

# Grad-CAM is generated only when it fits this per-request latency budget (ms).
GRADCAM_BUDGET_MS = int(os.environ.get("GRADCAM_BUDGET_MS", "500"))

# Cache directory for preprocessed tensors (keyed by request cacheKey).
TENSOR_CACHE_DIR = Path(os.environ.get("TENSOR_CACHE_DIR", str(SIDECAR_DIR / ".tensor-cache")))

# When the model outputs 2 logits (normal/referral), a top probability below
# this threshold is reported as `inconclusive`.
INCONCLUSIVE_THRESHOLD = float(os.environ.get("INCONCLUSIVE_THRESHOLD", "0.65"))

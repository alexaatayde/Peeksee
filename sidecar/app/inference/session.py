"""ONNX Runtime inference session (CPU) for the trained EfficientNet-B0 model.

Output contract (mirrored by Express's inferenceService zod schema):
    { classification: normal|referral|inconclusive, confidence, inferenceTimeMs, modelVersion }

Model contract — what the trained model must look like (checked at load;
anything else is MODEL_UNAVAILABLE, never a guessed result):
  - one float input, NCHW (1, 3, 224, 224) or NHWC (1, 224, 224, 3), RGB,
    ImageNet-normalized by app/preprocess (dynamic batch/size dims allowed);
  - one output with 1, 2 or 3 values per image:
        1 → referral score (sigmoid)          → [normal, referral]
        2 → [normal, referral]                (softmax)
        3 → [normal, referral, inconclusive]  (softmax)
  - optional ONNX metadata (metadata_props):
        model_version  — shown on results and reports (default: file name)
        output_type    — "logits" (default; softmax/sigmoid applied here) or
                         "probabilities" (the graph already ends in softmax/sigmoid)
        class_labels   — comma-separated label per output index, e.g.
                         "referral,normal" if the training order differs
  - with no inconclusive output, a top probability below INCONCLUSIVE_THRESHOLD
    is reported as `inconclusive`.

Sessions are cached per model file (path + size + mtime), so the model loads
once, and a replaced model file is picked up on the next request.
"""

import threading
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort

from .. import config

LABELS = ("normal", "referral", "inconclusive")
DEFAULT_LABELS = {1: ("referral",), 2: ("normal", "referral"), 3: ("normal", "referral", "inconclusive")}
INPUT_SIZE = 224


class ModelUnavailableError(RuntimeError):
    """The ONNX model cannot be used (missing file, corrupt weights, unsupported
    ops or an incompatible input/output shape). Express surfaces this as
    MODEL_UNAVAILABLE — the UI shows a model-unavailable state, never a
    fabricated result."""


class InferenceError(RuntimeError):
    """The model ran but produced unusable output (NaN/inf, wrong shape)."""


def _softmax(x: np.ndarray) -> np.ndarray:
    z = x - np.max(x)
    e = np.exp(z)
    return e / np.sum(e)


def _sigmoid(x: float) -> float:
    return float(1.0 / (1.0 + np.exp(-x)))


class InferenceSession:
    def __init__(self, model_path: str | Path):
        self.model_path = Path(model_path)
        if not self.model_path.is_file():
            raise ModelUnavailableError(f"Model file not found: {self.model_path}")
        try:
            self.session = ort.InferenceSession(str(self.model_path), providers=["CPUExecutionProvider"])
        except Exception as exc:  # noqa: BLE001 — surfaced as a clear 503, not a crash
            raise ModelUnavailableError(f"Failed to load model {self.model_path.name}: {exc}") from exc

        inputs = self.session.get_inputs()
        outputs = self.session.get_outputs()
        if len(inputs) != 1:
            raise ModelUnavailableError(f"Model must have exactly one input, found {len(inputs)}")
        self.input_name = inputs[0].name
        self.output_name = outputs[0].name
        self.input_type = inputs[0].type
        if self.input_type not in ("tensor(float)", "tensor(float16)"):
            raise ModelUnavailableError(f"Model input must be float, found {self.input_type}")
        self.layout = self._detect_layout(inputs[0].shape)

        meta = self.session.get_modelmeta().custom_metadata_map
        self.model_version = meta.get("model_version") or self.model_path.name
        self.output_type = meta.get("output_type", "logits").strip().lower()
        if self.output_type not in ("logits", "probabilities"):
            raise ModelUnavailableError(f"Unsupported output_type metadata: {self.output_type!r}")
        last = outputs[0].shape[-1] if outputs[0].shape else None
        self.num_outputs = last if isinstance(last, int) else None  # None: dynamic, checked per run
        if self.num_outputs is not None and self.num_outputs not in DEFAULT_LABELS:
            raise ModelUnavailableError(f"Model must output 1, 2 or 3 values per image, found {self.num_outputs}")
        self._custom_labels = self._parse_labels(meta.get("class_labels"))

    @staticmethod
    def _detect_layout(shape: list) -> str:
        if len(shape) != 4:
            raise ModelUnavailableError(f"Model input must be 4-D (image batch), found shape {shape}")
        if shape[1] == 3:
            layout, spatial = "NCHW", shape[2:4]
        elif shape[3] == 3:
            layout, spatial = "NHWC", shape[1:3]
        else:
            raise ModelUnavailableError(f"Model input must have 3 color channels (NCHW or NHWC), found shape {shape}")
        for dim in spatial:
            if isinstance(dim, int) and dim != INPUT_SIZE:
                raise ModelUnavailableError(
                    f"Model expects {spatial[0]}x{spatial[1]} input; the approved pipeline produces {INPUT_SIZE}x{INPUT_SIZE}"
                )
        return layout

    def _parse_labels(self, raw: str | None) -> tuple[str, ...] | None:
        if not raw:
            return None
        labels = tuple(part.strip().lower() for part in raw.split(","))
        if any(label not in LABELS for label in labels) or len(set(labels)) != len(labels):
            raise ModelUnavailableError(f"class_labels metadata must use {', '.join(LABELS)}; found {raw!r}")
        if self.num_outputs is not None and len(labels) != self.num_outputs:
            raise ModelUnavailableError(f"class_labels lists {len(labels)} labels but the model outputs {self.num_outputs}")
        return labels

    def labels_for(self, n: int) -> tuple[str, ...]:
        labels = self._custom_labels or DEFAULT_LABELS.get(n)
        if labels is None or len(labels) != n:
            raise InferenceError(f"model produced {n} outputs per image; expected 1, 2 or 3")
        if n >= 2 and not {"normal", "referral"} <= set(labels):
            raise ModelUnavailableError("class_labels must include both normal and referral")
        return labels

    def prepare_input(self, tensor: np.ndarray) -> np.ndarray:
        """Pipeline tensor (1, 3, 224, 224) float32 → the model's layout/dtype."""
        x = np.transpose(tensor, (0, 2, 3, 1)) if self.layout == "NHWC" else tensor
        return np.ascontiguousarray(x.astype(np.float16 if self.input_type == "tensor(float16)" else np.float32))

    def predict(self, tensor: np.ndarray) -> dict:
        """One model run → the output contract plus what Grad-CAM needs.

        Returns classification/confidence/inferenceTimeMs/modelVersion and
        `camIndex` (head weight row for the reported class) / `camSign`."""
        feed = {self.input_name: self.prepare_input(tensor)}
        started = time.perf_counter()
        raw = self.session.run([self.output_name], feed)[0]
        elapsed_ms = (time.perf_counter() - started) * 1000.0

        out = np.asarray(raw, dtype=np.float64).reshape(-1)
        if out.size == 0 or not np.all(np.isfinite(out)):
            raise InferenceError("model produced non-finite output")
        labels = self.labels_for(out.size)

        if out.size == 1:
            p = float(out[0]) if self.output_type == "probabilities" else _sigmoid(float(out[0]))
            if not 0.0 <= p <= 1.0:
                raise InferenceError("model probability outside [0, 1]")
            p_referral = p if labels[0] == "referral" else 1.0 - p
            probs = {"normal": 1.0 - p_referral, "referral": p_referral}
            top = max(probs, key=probs.get)
            cam_index, cam_sign = 0, (1.0 if top == labels[0] else -1.0)
        else:
            vec = out if self.output_type == "probabilities" else _softmax(out)
            if np.any(vec < -1e-6) or abs(float(np.sum(vec)) - 1.0) > 1e-3:
                raise InferenceError("model probabilities do not sum to 1 (check output_type metadata)")
            probs = {label: float(vec[i]) for i, label in enumerate(labels)}
            top = max(probs, key=probs.get)
            cam_index, cam_sign = labels.index(top), 1.0

        confidence = probs[top]
        classification = top
        if "inconclusive" not in labels and confidence < config.INCONCLUSIVE_THRESHOLD:
            classification = "inconclusive"
        return {
            "classification": classification,
            "confidence": float(np.clip(confidence, 0.0, 1.0)),
            "inferenceTimeMs": elapsed_ms,
            "modelVersion": self.model_version,
            "camIndex": cam_index,
            "camSign": cam_sign,
        }

    def classify(self, tensor: np.ndarray) -> dict:
        """The output contract only (no Grad-CAM fields)."""
        result = self.predict(tensor)
        result.pop("camIndex")
        result.pop("camSign")
        return result


_sessions: dict[str, tuple[tuple[int, int], InferenceSession]] = {}
_lock = threading.Lock()


def model_fingerprint(model_path: str | Path) -> tuple[int, int]:
    try:
        stat = Path(model_path).stat()
    except OSError as exc:
        raise ModelUnavailableError(f"Model file not found: {model_path}") from exc
    return stat.st_size, stat.st_mtime_ns


def get_session(model_path: str | Path) -> InferenceSession:
    """Cached session for the model file (reloaded when the file changes)."""
    key = str(model_path)
    fingerprint = model_fingerprint(model_path)
    with _lock:
        cached = _sessions.get(key)
        if cached and cached[0] == fingerprint:
            return cached[1]
    session = InferenceSession(model_path)
    with _lock:
        _sessions[key] = (fingerprint, session)
    return session


def clear_session_cache() -> None:
    with _lock:
        _sessions.clear()

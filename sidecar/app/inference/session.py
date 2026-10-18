"""ONNX Runtime INT8 inference session (CPU, efficientnet model).

Output contract (mirrored by Express's inferenceService zod schema):
    { classification: normal|referral|inconclusive, confidence, inferenceTimeMs, modelVersion }
"""

import time
from pathlib import Path

import numpy as np
import onnxruntime as ort

from ..config import INCONCLUSIVE_THRESHOLD

# Output-class convention, documented for model training:
#   3 logits → [normal, referral, inconclusive]
#   2 logits → [normal, referral]; `inconclusive` when max prob < threshold.
CLASSES_3 = ["normal", "referral", "inconclusive"]
CLASSES_2 = ["normal", "referral"]


class ModelUnavailableError(RuntimeError):
    """Raised when the ONNX model cannot be loaded (missing file, corrupt
    weights, unsupported ops). Express surfaces this as MODEL_UNAVAILABLE —
    the UI shows a model-unavailable state, never a fabricated result."""


def _softmax(logits: np.ndarray) -> np.ndarray:
    z = logits - np.max(logits, axis=-1, keepdims=True)
    e = np.exp(z)
    return e / np.sum(e, axis=-1, keepdims=True)


class InferenceSession:
    def __init__(self, model_path: str | Path):
        self.model_path = Path(model_path)
        if not self.model_path.is_file():
            raise ModelUnavailableError(f"Model file not found: {self.model_path}")
        try:
            self.session = ort.InferenceSession(str(self.model_path), providers=["CPUExecutionProvider"])
        except Exception as exc:  # noqa: BLE001 — surfaced as a clear 503, not a crash
            raise ModelUnavailableError(f"Failed to load model {self.model_path.name}: {exc}") from exc
        self.input_name = self.session.get_inputs()[0].name
        self.output_name = self.session.get_outputs()[0].name
        self.num_classes = self.session.get_outputs()[0].shape[-1]

    @property
    def model_version(self) -> str:
        meta = self.session.get_modelmeta()
        for key, value in meta.custom_metadata_map.items():
            if key == "model_version":
                return value
        return self.model_path.name

    def classify(self, tensor: np.ndarray) -> dict:
        """Runs the model and maps logits to the output contract."""
        started = time.perf_counter()
        logits = self.session.run([self.output_name], {self.input_name: tensor})[0]
        elapsed_ms = (time.perf_counter() - started) * 1000.0

        probs = _softmax(np.asarray(logits, dtype=np.float32))[0]
        if self.num_classes == 3:
            labels = CLASSES_3
            idx = int(np.argmax(probs))
            return {
                "classification": labels[idx],
                "confidence": float(probs[idx]),
                "inferenceTimeMs": elapsed_ms,
                "modelVersion": self.model_version,
            }
        labels = CLASSES_2
        idx = int(np.argmax(probs))
        if float(probs[idx]) < INCONCLUSIVE_THRESHOLD:
            return {
                "classification": "inconclusive",
                "confidence": float(probs[idx]),
                "inferenceTimeMs": elapsed_ms,
                "modelVersion": self.model_version,
            }
        return {
            "classification": labels[idx],
            "confidence": float(probs[idx]),
            "inferenceTimeMs": elapsed_ms,
            "modelVersion": self.model_version,
        }

    def run_raw(self, tensor: np.ndarray) -> tuple[np.ndarray, float]:
        """Raw logits + elapsed ms (used by Grad-CAM to pick the class)."""
        started = time.perf_counter()
        logits = self.session.run([self.output_name], {self.input_name: tensor})[0]
        return np.asarray(logits, dtype=np.float32), (time.perf_counter() - started) * 1000.0

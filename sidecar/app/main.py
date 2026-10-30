"""PeekSee vision sidecar — FastAPI over a Unix socket (Pi) or localhost TCP
(Windows dev, chosen by SIDECAR_URL on the Express side).

Endpoints:
    GET  /health      — liveness + model state
    POST /preprocess  — full pipeline over the capture exposures → processed visual
    POST /infer       — preprocess (cached) + ONNX inference + budget-gated Grad-CAM

Patient images never touch this service's disk:
    - captures arrive as base64 bytes (`imagesB64`) — Express decrypts them in
      memory from the encrypted store; the sidecar has no key and reads no files;
    - the preprocess → infer hand-off cache lives in memory only, is bounded,
      expires, and the entry is removed as soon as /infer has used it;
    - the processed visual and the Grad-CAM heatmap go back in the response
      (Express stores them encrypted); nothing else is written.

Run (from sidecar/):
    # Pi (unix socket)
    uvicorn app.main:app --uds /run/peeksee/sidecar.sock
    # Windows dev / local TCP
    uvicorn app.main:app --host 127.0.0.1 --port 8400
"""

import base64
import binascii
import hashlib
import logging
import threading
import time
from collections import OrderedDict

import cv2
import numpy as np
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from . import config
from .inference import InferenceSession, ModelUnavailableError
from .inference.gradcam import compute_gradcam
from .preprocess.pipeline import MEAN, STD, preprocess
from .schemas import ImageInput, InferRequest

logger = logging.getLogger("peeksee.sidecar")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")

app = FastAPI(title="PeekSee vision sidecar", version="0.2.0")


def decode_images(images_b64: list[str]) -> list[np.ndarray]:
    """Decodes base64 image bytes in memory (no files)."""
    images = []
    for i, item in enumerate(images_b64):
        try:
            raw = base64.b64decode(item, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError(f"image {i}: not valid base64") from exc
        image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f"image {i}: unreadable image data")
        images.append(image)
    return images


def _cache_key(seed: str | None, images_b64: list[str]) -> str:
    if seed:
        return seed
    digest = hashlib.sha256()
    for item in images_b64:
        digest.update(hashlib.sha256(item.encode("ascii")).digest())
    return digest.hexdigest()


class PipelineCache:
    """In-memory hand-off of (tensor, visual) from /preprocess to /infer.

    Bounded and short-lived: patient-derived data must not linger. take()
    removes the entry, so a result is used at most once; clear() empties it.
    """

    def __init__(self, max_entries: int = 8, ttl_seconds: float = 120.0):
        self._items: OrderedDict[str, tuple[float, np.ndarray, np.ndarray]] = OrderedDict()
        self._lock = threading.Lock()
        self.max_entries = max_entries
        self.ttl_seconds = ttl_seconds

    def _expire(self) -> None:
        now = time.monotonic()
        for key in [k for k, (t, _, _) in self._items.items() if now - t > self.ttl_seconds]:
            del self._items[key]

    def put(self, key: str, tensor: np.ndarray, visual: np.ndarray) -> None:
        with self._lock:
            self._expire()
            self._items[key] = (time.monotonic(), tensor, visual)
            self._items.move_to_end(key)
            while len(self._items) > self.max_entries:
                self._items.popitem(last=False)

    def take(self, key: str) -> tuple[np.ndarray, np.ndarray] | None:
        with self._lock:
            self._expire()
            item = self._items.pop(key, None)
        return None if item is None else (item[1], item[2])

    def clear(self) -> None:
        with self._lock:
            self._items.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._items)


pipeline_cache = PipelineCache()


def _encode_png(image_bgr: np.ndarray) -> dict:
    ok, encoded = cv2.imencode(".png", image_bgr)
    if not ok:
        raise ValueError("png encoding failed")
    return {
        "b64": base64.b64encode(encoded.tobytes()).decode("ascii"),
        "mime": "image/png",
        "width": int(image_bgr.shape[1]),
        "height": int(image_bgr.shape[0]),
    }


def _bad_image(exc: Exception) -> JSONResponse:
    return JSONResponse(status_code=400, content={"error": {"code": "BAD_IMAGE", "message": str(exc)}})


@app.get("/health")
def health() -> dict:
    state = {"ok": True, "python": "3.11", "onnxruntime": True, "model": {}, "cachedPipelines": len(pipeline_cache)}
    try:
        session = InferenceSession(config.MODEL_PATH)
        state["model"] = {"loaded": True, "version": session.model_version, "path": str(config.MODEL_PATH)}
    except ModelUnavailableError as exc:
        state["model"] = {"loaded": False, "error": str(exc), "path": str(config.MODEL_PATH)}
    return state


@app.post("/preprocess")
def preprocess_endpoint(body: ImageInput):
    started = time.perf_counter()
    try:
        images = decode_images(body.imagesB64)
    except ValueError as exc:
        return _bad_image(exc)

    tensor, visual = preprocess(images)
    elapsed_ms = (time.perf_counter() - started) * 1000.0

    # Keep tensor + visual IN MEMORY under the seed so the follow-up /infer
    # call (same seed from Express) skips the duplicate pipeline run.
    if body.seed or body.cacheKey:
        pipeline_cache.put(body.cacheKey or body.seed, tensor, visual)

    return {
        "processedImage": _encode_png(visual),
        "elapsedMs": elapsed_ms,
        "meta": {
            "shape": list(tensor.shape),
            "dtype": str(tensor.dtype),
            "mean": [float(m) for m in MEAN],
            "std": [float(s) for s in STD],
        },
        "tensorPath": None,  # tensors are no longer written to disk
    }


@app.post("/infer")
def infer_endpoint(body: InferRequest):
    try:
        session = InferenceSession(config.MODEL_PATH)
    except ModelUnavailableError as exc:
        return JSONResponse(status_code=503, content={"error": {"code": "MODEL_UNAVAILABLE", "message": str(exc)}})

    preprocess_started = time.perf_counter()
    try:
        images = decode_images(body.imagesB64)
    except ValueError as exc:
        return _bad_image(exc)

    # Reuse (and remove) the in-memory result of the /preprocess call Express
    # makes with the same seed, so the pipeline does not run twice per eye.
    key = body.cacheKey or body.seed or _cache_key(body.seed, body.imagesB64)
    cached = pipeline_cache.take(key) if (body.seed or body.cacheKey) else None
    if cached is not None:
        tensor, visual = cached
        logger.info("infer: reused cached pipeline")
    else:
        tensor, visual = preprocess(images)
    preprocess_ms = (time.perf_counter() - preprocess_started) * 1000.0

    result = session.classify(tensor)

    logits, _ = session.run_raw(tensor)
    probs = np.exp(logits - np.max(logits, axis=-1, keepdims=True))
    probs = probs / np.sum(probs, axis=-1, keepdims=True)
    predicted = int(np.argmax(np.asarray(probs, dtype=np.float32)[0]))
    result["preprocessTimeMs"] = preprocess_ms

    # Budget-gated Grad-CAM (policy: omit when it would blow the latency budget).
    # Computed and returned in memory; Express stores it encrypted.
    if body.gradCam:
        budget = body.budgetMs if body.budgetMs is not None else config.GRADCAM_BUDGET_MS
        grad = compute_gradcam(session, tensor, visual, config.MODEL_PATH, predicted, budget)
        if grad:
            result["gradCam"] = grad

    result["processedImage"] = _encode_png(visual)
    return result

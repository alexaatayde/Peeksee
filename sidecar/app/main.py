"""PeekSee vision sidecar — FastAPI over a Unix socket (Pi) or localhost TCP
(Windows dev, chosen by SIDECAR_URL on the Express side).

Endpoints:
    GET  /health      — liveness + model state
    POST /preprocess  — full pipeline over the capture exposures → processed visual
    POST /infer       — preprocess (cached) + ONNX inference + budget-gated Grad-CAM
    POST /model       — validate and install a new ONNX model (previous one kept as .prev)
    POST /pupil       — pupil centre/ellipse in one live-preview frame (alignment
                        guidance only; stateless, nothing kept or written)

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
import os
import platform
import sys
import threading
import uuid
import time
from collections import OrderedDict

from contextlib import asynccontextmanager

import cv2
import numpy as np
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from . import config
from .inference import InferenceError, InferenceSession, ModelUnavailableError, clear_session_cache, get_session
from .inference.gradcam import GradCamUnavailable, compute_gradcam, get_truncated
from .pupil import detect_pupil
from .preprocess.pipeline import MEAN, STD, InvalidImageError, encode_png_rgb, load_image, preprocess, validate_exposures
from .schemas import MAX_MODEL_BYTES, ImageInput, InferRequest, ModelUpload, PupilRequest

logger = logging.getLogger("peeksee.sidecar")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")

# The pinned dependencies (requirements.lock.txt) are tested on this Python
# minor version only (Raspberry Pi OS Bookworm ships 3.11; see .python-version).
SUPPORTED_PYTHON = (3, 11)


def python_supported(version_info=sys.version_info) -> bool:
    return tuple(version_info[:2]) == SUPPORTED_PYTHON


def warn_if_unsupported_python(version_info=sys.version_info) -> bool:
    """Logs a warning when the running Python is not the tested version.
    The service still starts; returns True when a warning was logged."""
    if python_supported(version_info):
        return False
    logger.warning(
        "UNSUPPORTED PYTHON %d.%d: the sidecar's pinned dependencies are tested on Python %d.%d only. "
        "Recreate the virtualenv with python%d.%d (see sidecar/README.md).",
        version_info[0], version_info[1], *SUPPORTED_PYTHON, *SUPPORTED_PYTHON,
    )
    return True


warn_if_unsupported_python()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Warm the model and the Grad-CAM graph once at startup, so the first
    # screening is not slowed down (or its heatmap dropped by the budget).
    try:
        get_session(config.MODEL_PATH)
        try:
            get_truncated(config.MODEL_PATH)
        except GradCamUnavailable as exc:
            logger.info("Grad-CAM not available for this model: %s", exc)
        logger.info("model loaded: %s", config.MODEL_PATH.name)
    except ModelUnavailableError as exc:
        logger.warning("model unavailable — /infer will return MODEL_UNAVAILABLE: %s", exc)
    yield


app = FastAPI(title="PeekSee vision sidecar", version="0.3.0", lifespan=lifespan)


def decode_images(images_b64: list[str]) -> list[np.ndarray]:
    """Decodes base64 image bytes in memory (no files) to uint8 RGB — the
    pipeline's single BGR → RGB conversion happens in load_image."""
    images = []
    for i, item in enumerate(images_b64):
        try:
            raw = base64.b64decode(item, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise InvalidImageError(f"image {i}: not valid base64") from exc
        try:
            images.append(load_image(raw))
        except InvalidImageError as exc:
            raise InvalidImageError(f"image {i}: {exc}") from exc
    validate_exposures(images)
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


def _encode_png(image_rgb: np.ndarray) -> dict:
    return {
        "b64": base64.b64encode(encode_png_rgb(image_rgb)).decode("ascii"),
        "mime": "image/png",
        "width": int(image_rgb.shape[1]),
        "height": int(image_rgb.shape[0]),
    }


def _bad_image(exc: Exception) -> JSONResponse:
    return JSONResponse(status_code=400, content={"error": {"code": "BAD_IMAGE", "message": str(exc)}})


@app.post("/pupil")
def pupil(body: PupilRequest):
    """Alignment guidance: where is the pupil in this preview frame?

    Decoded straight to grayscale in memory; the frame is neither cached nor
    written. Not a clinical measurement — the operator still confirms alignment
    and starts every capture.
    """
    try:
        raw = base64.b64decode(body.imageB64, validate=True)
    except (binascii.Error, ValueError):
        return _bad_image(InvalidImageError("frame is not valid base64"))
    gray = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_GRAYSCALE) if raw else None
    if gray is None or gray.size == 0:
        return _bad_image(InvalidImageError("frame is not a decodable image"))
    if gray.shape[0] > 2464 or gray.shape[1] > 3280:
        return _bad_image(InvalidImageError("frame is larger than the camera sensor"))
    return detect_pupil(gray)


@app.get("/health")
def health() -> dict:
    state = {
        "ok": True,
        # The interpreter actually running (it used to be a hard-coded "3.11").
        "python": platform.python_version(),
        "pythonSupported": python_supported(),
        "onnxruntime": True,
        "model": {},
        "cachedPipelines": len(pipeline_cache),
    }
    try:
        session = get_session(config.MODEL_PATH)
        state["model"] = {
            "loaded": True,
            "version": session.model_version,
            "path": str(config.MODEL_PATH),
            "inputLayout": session.layout,
            "outputs": session.num_outputs,
            "outputType": session.output_type,
            "gradCam": _gradcam_supported(config.MODEL_PATH),
        }
    except ModelUnavailableError as exc:
        state["model"] = {"loaded": False, "error": str(exc), "path": str(config.MODEL_PATH)}
    return state


def _gradcam_supported(model_path) -> bool:
    """True when the graph has the GAP → linear head Grad-CAM needs (cached per file)."""
    try:
        get_truncated(model_path)
        return True
    except Exception:  # noqa: BLE001 — a probe (GradCamUnavailable or a load error), never an error
        return False


_install_lock = threading.Lock()


@app.post("/model")
def install_model(body: ModelUpload):
    """Validate an uploaded ONNX model, then install it at MODEL_PATH.

    Validation runs on a temporary file next to MODEL_PATH: it must load in
    ONNX Runtime, meet the model contract (InferenceSession) and complete one
    dry run on a blank 224x224 tensor. Only then is it moved into place
    (atomic rename); the previous model is kept as <name>.prev. A rejected
    file leaves the installed model untouched. This checks the file works with
    the pipeline — it says nothing about clinical accuracy.
    """
    try:
        data = base64.b64decode(body.modelB64, validate=True)
    except (binascii.Error, ValueError):
        return JSONResponse(status_code=400, content={"error": {"code": "BAD_MODEL", "message": "Model is not valid base64"}})
    if not data:
        return JSONResponse(status_code=400, content={"error": {"code": "BAD_MODEL", "message": "Model file is empty"}})
    if len(data) > MAX_MODEL_BYTES:
        return JSONResponse(status_code=413, content={"error": {"code": "MODEL_TOO_LARGE", "message": "Model file is over 50 MB"}})

    target = config.MODEL_PATH
    with _install_lock:
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.parent / f".upload-{uuid.uuid4().hex}.onnx"
        try:
            temp.write_bytes(data)
            try:
                candidate = InferenceSession(temp)
                blank = np.zeros((1, 3, 224, 224), dtype=np.float32)
                dry = candidate.classify(blank)
            except (ModelUnavailableError, InferenceError) as exc:
                return JSONResponse(status_code=422, content={"error": {"code": "MODEL_INVALID", "message": str(exc)}})
            grad_cam = _gradcam_supported(temp)
            if target.exists():
                os.replace(target, target.with_name(target.name + ".prev"))
            os.replace(temp, target)
        finally:
            if temp.exists():
                temp.unlink()
        clear_session_cache()
        session = get_session(target)  # warm the new model
    logger.info("model installed: %s (%s)", target.name, session.model_version)
    return {
        "installed": True,
        "sha256": hashlib.sha256(data).hexdigest(),
        "sizeBytes": len(data),
        "model": {
            "version": session.model_version,
            "path": str(target),
            "inputLayout": session.layout,
            "outputs": session.num_outputs,
            "outputType": session.output_type,
            "gradCam": grad_cam,
        },
        "dryRunMs": round(float(dry["inferenceTimeMs"]), 1),
    }


@app.post("/preprocess")
def preprocess_endpoint(body: ImageInput):
    started = time.perf_counter()
    try:
        images = decode_images(body.imagesB64)
    except InvalidImageError as exc:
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
        session = get_session(config.MODEL_PATH)
    except ModelUnavailableError as exc:
        return JSONResponse(status_code=503, content={"error": {"code": "MODEL_UNAVAILABLE", "message": str(exc)}})

    preprocess_started = time.perf_counter()
    try:
        images = decode_images(body.imagesB64)
    except InvalidImageError as exc:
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

    # One model run: the reported class, its real probability and timing.
    try:
        result = session.predict(tensor)
    except ModelUnavailableError as exc:
        return JSONResponse(status_code=503, content={"error": {"code": "MODEL_UNAVAILABLE", "message": str(exc)}})
    except InferenceError as exc:
        logger.error("inference failed: %s", exc)
        return JSONResponse(status_code=500, content={"error": {"code": "INFERENCE_FAILED", "message": str(exc)}})
    except Exception as exc:  # noqa: BLE001 — onnxruntime runtime errors: no fabricated fallback
        logger.error("inference failed: %s", type(exc).__name__)
        return JSONResponse(status_code=500, content={"error": {"code": "INFERENCE_FAILED", "message": "Model inference failed"}})
    cam_index = result.pop("camIndex")
    cam_sign = result.pop("camSign")
    result["preprocessTimeMs"] = preprocess_ms

    # Budget-gated Grad-CAM (policy: omit when it would blow the latency budget).
    # Computed and returned in memory; Express stores it encrypted. A Grad-CAM
    # failure never fails the screening — the heatmap is simply omitted.
    if body.gradCam:
        budget = body.budgetMs if body.budgetMs is not None else config.GRADCAM_BUDGET_MS
        try:
            grad = compute_gradcam(session, tensor, visual, config.MODEL_PATH, cam_index, budget, cam_sign)
        except Exception as exc:  # noqa: BLE001
            logger.warning("grad-cam skipped: %s", type(exc).__name__)
            grad = None
        if grad:
            result["gradCam"] = grad

    result["processedImage"] = _encode_png(visual)
    return result

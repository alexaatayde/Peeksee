"""PeekSee vision sidecar — FastAPI over a Unix socket (Pi) or localhost TCP
(Windows dev, chosen by SIDECAR_URL on the Express side).

Endpoints:
    GET  /health      — liveness + model state
    POST /preprocess  — full pipeline over capture paths → processed visual + tensor cache
    POST /infer       — preprocess (cached) + ONNX inference + budget-gated Grad-CAM

Run (from sidecar/):
    # Pi (unix socket)
    uvicorn app.main:app --uds /run/peeksee/sidecar.sock
    # Windows dev / local TCP
    uvicorn app.main:app --host 127.0.0.1 --port 8400
"""

import base64
import hashlib
import logging
import time
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from .config import GRADCAM_BUDGET_MS, MODEL_PATH, TENSOR_CACHE_DIR
from .inference import InferenceSession, ModelUnavailableError
from .inference.gradcam import compute_gradcam
from .preprocess.pipeline import MEAN, STD, preprocess
from .schemas import ImageInput, InferRequest

logger = logging.getLogger("peeksee.sidecar")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")

app = FastAPI(title="PeekSee vision sidecar", version="0.1.0")


def load_images(paths: list[str]) -> list[np.ndarray]:
    images = []
    for path in paths:
        if not Path(path).is_file():
            raise FileNotFoundError(path)
        image = cv2.imread(path, cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f"unreadable image: {path}")
        images.append(image)
    return images


def _cache_key(seed: str | None, images: list[str]) -> str:
    if seed:
        return seed
    digest = hashlib.sha256()
    for path in sorted(images):
        digest.update(path.encode())
        digest.update(str(Path(path).stat().st_mtime_ns).encode())
    return digest.hexdigest()


def _tensor_path(key: str) -> Path:
    TENSOR_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    return TENSOR_CACHE_DIR / f"{key}.npy"


def _visual_path(key: str) -> Path:
    TENSOR_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    return TENSOR_CACHE_DIR / f"{key}.visual.npy"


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


@app.get("/health")
def health() -> dict:
    state = {"ok": True, "python": "3.11", "onnxruntime": True, "model": {}}
    try:
        session = InferenceSession(MODEL_PATH)
        state["model"] = {"loaded": True, "version": session.model_version, "path": str(MODEL_PATH)}
    except ModelUnavailableError as exc:
        state["model"] = {"loaded": False, "error": str(exc), "path": str(MODEL_PATH)}
    return state


@app.post("/preprocess")
def preprocess_endpoint(body: ImageInput):
    started = time.perf_counter()
    try:
        images = load_images(body.images)
    except (FileNotFoundError, ValueError) as exc:
        return JSONResponse(status_code=400, content={"error": {"code": "BAD_IMAGE", "message": str(exc)}})

    tensor, visual = preprocess(images)
    elapsed_ms = (time.perf_counter() - started) * 1000.0

    # Cache tensor + visual under the seed so the follow-up /infer call (same
    # seed from Express) skips the duplicate pipeline run.
    key = body.cacheKey or body.seed or _cache_key(body.seed, body.images)
    tensor_path = None
    if body.seed or body.cacheKey:
        path = _tensor_path(key)
        np.save(path, tensor)
        np.save(_visual_path(key), visual)
        tensor_path = str(path)

    return {
        "processedImage": _encode_png(visual),
        "elapsedMs": elapsed_ms,
        "meta": {
            "shape": list(tensor.shape),
            "dtype": str(tensor.dtype),
            "mean": [float(m) for m in MEAN],
            "std": [float(s) for s in STD],
        },
        "tensorPath": tensor_path,
    }


@app.post("/infer")
def infer_endpoint(body: InferRequest):
    try:
        session = InferenceSession(MODEL_PATH)
    except ModelUnavailableError as exc:
        return JSONResponse(status_code=503, content={"error": {"code": "MODEL_UNAVAILABLE", "message": str(exc)}})

    preprocess_started = time.perf_counter()
    try:
        images = load_images(body.images)
    except (FileNotFoundError, ValueError) as exc:
        return JSONResponse(status_code=400, content={"error": {"code": "BAD_IMAGE", "message": str(exc)}})

    # Reuse the tensor + visual written by the /preprocess call Express makes
    # with the same seed, so the pipeline does not run twice per eye.
    key = body.cacheKey or body.seed or _cache_key(body.seed, body.images)
    tensor_path = _tensor_path(key)
    visual_path = _visual_path(key)
    if body.seed and tensor_path.is_file() and visual_path.is_file():
        tensor = np.load(tensor_path)
        visual = np.load(visual_path)
        logger.info("infer: reused cached pipeline for %s", key)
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
    if body.gradCam:
        budget = body.budgetMs if body.budgetMs is not None else GRADCAM_BUDGET_MS
        grad = compute_gradcam(session, tensor, visual, MODEL_PATH, predicted, budget)
        if grad:
            result["gradCam"] = grad

    result["processedImage"] = _encode_png(visual)
    return result

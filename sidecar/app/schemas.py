"""Pydantic request/response models — the sidecar's half of the contract
that Express's inferenceService/imageProcessingService consume."""

from typing import Literal, Optional

from pydantic import BaseModel, Field

Classification = Literal["normal", "referral", "inconclusive"]


class ImageInput(BaseModel):
    # Image BYTES (base64), decrypted in memory by Express. File paths are no
    # longer accepted: captures are encrypted at rest and the sidecar has no key.
    imagesB64: list[str] = Field(min_length=1, max_length=5, description="Base64-encoded capture exposures (PNG/JPEG)")
    seed: Optional[str] = Field(default=None, description="Determinism seed / tensor-cache key")
    cacheKey: Optional[str] = Field(default=None, description="Preprocessed-tensor cache key")


class PreprocessResponse(BaseModel):
    processedImage: dict = Field(description="{b64, mime, width, height}")
    elapsedMs: float
    meta: dict = Field(description="{shape, dtype, mean, std}")
    tensorPath: Optional[str] = None


class InferRequest(ImageInput):
    gradCam: bool = True
    budgetMs: Optional[int] = Field(default=None, description="Grad-CAM latency budget (ms)")


class InferResponse(BaseModel):
    classification: Classification
    confidence: float
    inferenceTimeMs: float
    modelVersion: str
    preprocessTimeMs: float
    gradCam: Optional[dict] = None
    processedImage: Optional[dict] = None


class ErrorResponse(BaseModel):
    error: dict = Field(description="{code, message}")


# Models arrive base64-encoded inside JSON: 50 MB of ONNX is ~67 MB of base64.
MAX_MODEL_BYTES = 50 * 1024 * 1024


class ModelUpload(BaseModel):
    """POST /model — install a new ONNX model (SuperAdmin → Express → sidecar)."""

    modelB64: str = Field(min_length=1, max_length=(MAX_MODEL_BYTES * 4) // 3 + 8, description="Base64 ONNX file")


# One live-preview JPEG (640x480 ≈ 10–60 KB); generous cap, still small.
MAX_PUPIL_FRAME_B64 = 2 * 1024 * 1024


class PupilRequest(BaseModel):
    """POST /pupil — one live-preview frame for alignment guidance (never stored)."""

    imageB64: str = Field(min_length=1, max_length=MAX_PUPIL_FRAME_B64, description="Base64 JPEG/PNG frame")

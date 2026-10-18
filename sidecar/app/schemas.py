"""Pydantic request/response models — the sidecar's half of the contract
that Express's inferenceService/imageProcessingService consume."""

from typing import Literal, Optional

from pydantic import BaseModel, Field

Classification = Literal["normal", "referral", "inconclusive"]


class ImageInput(BaseModel):
    images: list[str] = Field(min_length=1, max_length=5, description="Absolute paths to the capture exposures")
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

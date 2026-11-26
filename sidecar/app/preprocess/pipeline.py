"""Preprocessing pipeline — the single source of truth shared by the sidecar
API and training scripts.

Color convention: **RGB everywhere.** OpenCV decodes to BGR, so the only
BGR → RGB conversion happens once, in `load_image` / `load_image_file`, when
an image enters the pipeline. Every stage below takes and returns uint8 RGB,
and `normalize` applies the ImageNet mean/std in RGB order. (Writing a PNG
with OpenCV converts back at the output edge — see `encode_png_rgb`.)

Locked order (Increment 3):
  1. temporal_average     — triple-exposure temporal average (denoise)
  2. clahe_enhance        — CLAHE on the luminance channel (LAB space)
  3. bilateral_denoise    — bilateral filter
  4. suppress_artifacts   — saturated-region artifact suppression (inpainting)
  5. resize_224           — resize to 224x224
  6. normalize            — 0..1 + ImageNet mean/std, NCHW float32

Training imports this module unchanged (e.g. add `sidecar/app` to sys.path,
`from preprocess.pipeline import load_image_file, preprocess`), so what the
model sees at inference time is exactly what it saw at training time.
"""

from pathlib import Path

import numpy as np
import cv2

MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)  # ImageNet, RGB order
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
INPUT_SIZE = 224
IMAGE_DTYPE = np.uint8
MAX_EXPOSURES = 5


class InvalidImageError(ValueError):
    """Input that cannot enter the pipeline (unreadable, wrong shape, mixed sizes)."""


# ------------------------------------------------------------ loading ---


def load_image(raw: bytes) -> np.ndarray:
    """Decodes encoded image bytes (JPEG/PNG/WebP) to uint8 RGB (H, W, 3).
    The pipeline's one and only BGR → RGB conversion."""
    bgr = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if bgr is None:
        raise InvalidImageError("unreadable image data")
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def load_image_file(path: str | Path) -> np.ndarray:
    """Training helper: reads an image file and returns uint8 RGB, exactly as
    the sidecar loads capture bytes."""
    return load_image(Path(path).read_bytes())


def encode_png_rgb(image_rgb: np.ndarray) -> bytes:
    """Encodes an RGB image as PNG bytes (OpenCV writes BGR, so convert at the output edge)."""
    ok, encoded = cv2.imencode(".png", cv2.cvtColor(image_rgb, cv2.COLOR_RGB2BGR))
    if not ok:
        raise ValueError("png encoding failed")
    return encoded.tobytes()


def validate_exposures(images: list[np.ndarray]) -> None:
    """Exposures must be 1..5 uint8 3-channel frames of one size (temporal averaging)."""
    if not 1 <= len(images) <= MAX_EXPOSURES:
        raise InvalidImageError(f"expected 1-{MAX_EXPOSURES} exposures, got {len(images)}")
    for i, img in enumerate(images):
        if img.dtype != IMAGE_DTYPE or img.ndim != 3 or img.shape[2] != 3:
            raise InvalidImageError(f"image {i}: expected uint8 (H, W, 3)")
    if any(img.shape != images[0].shape for img in images):
        raise InvalidImageError("all exposures of one capture must have the same dimensions")


# ------------------------------------------------------------- stages ---


def temporal_average(images: list[np.ndarray]) -> np.ndarray:
    """Mean over exposures. Input: list of uint8 RGB (H, W, 3) — 1..5 images
    (a single exposure is averaged trivially). Output: uint8 RGB (H, W, 3)."""
    if len(images) == 1:
        return images[0].copy()
    stack = np.stack([img.astype(np.float32) for img in images], axis=0)
    return np.clip(np.mean(stack, axis=0), 0, 255).astype(IMAGE_DTYPE)


def clahe_enhance(image: np.ndarray) -> np.ndarray:
    """Contrast-limited adaptive histogram equalization on the L channel of
    LAB space (color-preserving). uint8 RGB in, uint8 RGB out."""
    lab = cv2.cvtColor(image, cv2.COLOR_RGB2LAB)
    l_channel, a_channel, b_channel = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    enhanced = clahe.apply(l_channel)
    return cv2.cvtColor(cv2.merge((enhanced, a_channel, b_channel)), cv2.COLOR_LAB2RGB)


def bilateral_denoise(image: np.ndarray) -> np.ndarray:
    """Edge-preserving bilateral smoothing. uint8 RGB in, uint8 RGB out."""
    return cv2.bilateralFilter(image, d=9, sigmaColor=75, sigmaSpace=75)


def suppress_artifacts(image: np.ndarray) -> np.ndarray:
    """Suppress saturated specular artifacts: near-white pixels are masked,
    dilated, and inpainted from the local neighborhood. uint8 RGB in/out."""
    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    mask = (gray > 245).astype(np.uint8) * 255
    if int(mask.max()) == 0:
        return image.copy()
    mask = cv2.dilate(mask, np.ones((5, 5), np.uint8), iterations=1)
    return cv2.inpaint(image, mask, 3, cv2.INPAINT_TELEA)


def resize_224(image: np.ndarray) -> np.ndarray:
    """Resize to the model input size. uint8 RGB (H, W, 3) → (224, 224, 3)."""
    return cv2.resize(image, (INPUT_SIZE, INPUT_SIZE), interpolation=cv2.INTER_AREA)


def normalize(image: np.ndarray) -> np.ndarray:
    """Scale to [0, 1] and standardize with ImageNet statistics (RGB order).
    uint8 RGB (224, 224, 3) → float32 NCHW (1, 3, 224, 224)."""
    x = image.astype(np.float32) / 255.0
    x = (x - MEAN) / STD
    return np.transpose(x, (2, 0, 1))[None, ...].astype(np.float32)


def preprocess(images: list[np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
    """Full pipeline in the locked order over uint8 RGB exposures.

    Returns (tensor, visual): the normalized float32 NCHW tensor for the model
    and the uint8 RGB 224x224 processed visual for the results page / reports."""
    validate_exposures(images)
    image = temporal_average(images)
    image = clahe_enhance(image)
    image = bilateral_denoise(image)
    image = suppress_artifacts(image)
    image = resize_224(image)
    tensor = normalize(image)
    return tensor, image

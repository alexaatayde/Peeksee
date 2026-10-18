"""Preprocessing pipeline — the single source of truth shared by the sidecar
API and training scripts.

Locked order (Increment 3):
  1. temporal_average     — triple-exposure temporal average (denoise)
  2. clahe_enhance        — CLAHE on the luminance channel (LAB space)
  3. bilateral_denoise    — bilateral filter
  4. suppress_artifacts   — saturated-region artifact suppression (inpainting)
  5. resize_224           — resize to 224x224
  6. normalize            — 0..1 + ImageNet mean/std, NCHW float32

Training imports this module unchanged (e.g. add `sidecar/app` to sys.path,
`from preprocess.pipeline import preprocess`), so what the model sees at
inference time is exactly what it saw at training time.
"""

import numpy as np
import cv2

MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
INPUT_SIZE = 224
IMAGE_DTYPE = np.uint8


def temporal_average(images: list[np.ndarray]) -> np.ndarray:
    """Mean over exposures. Input: list of uint8 BGR (H, W, 3) — 1..5 images
    (a single exposure is averaged trivially). Output: uint8 BGR (H, W, 3)."""
    if len(images) == 1:
        return images[0].copy()
    stack = np.stack([img.astype(np.float32) for img in images], axis=0)
    return np.clip(np.mean(stack, axis=0), 0, 255).astype(IMAGE_DTYPE)


def clahe_enhance(image: np.ndarray) -> np.ndarray:
    """Contrast-limited adaptive histogram equalization on the L channel of
    LAB space (color-preserving). uint8 BGR in, uint8 BGR out."""
    lab = cv2.cvtColor(image, cv2.COLOR_BGR2LAB)
    l_channel, a_channel, b_channel = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    enhanced = clahe.apply(l_channel)
    return cv2.cvtColor(cv2.merge((enhanced, a_channel, b_channel)), cv2.COLOR_LAB2BGR)


def bilateral_denoise(image: np.ndarray) -> np.ndarray:
    """Edge-preserving bilateral smoothing. uint8 BGR in, uint8 BGR out."""
    return cv2.bilateralFilter(image, d=9, sigmaColor=75, sigmaSpace=75)


def suppress_artifacts(image: np.ndarray) -> np.ndarray:
    """Suppress saturated specular artifacts: near-white pixels are masked,
    dilated, and inpainted from the local neighborhood. uint8 in/out."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    mask = (gray > 245).astype(np.uint8) * 255
    if int(mask.max()) == 0:
        return image.copy()
    mask = cv2.dilate(mask, np.ones((5, 5), np.uint8), iterations=1)
    return cv2.inpaint(image, mask, 3, cv2.INPAINT_TELEA)


def resize_224(image: np.ndarray) -> np.ndarray:
    """Resize to the model input size. uint8 BGR (H, W, 3) → (224, 224, 3)."""
    return cv2.resize(image, (INPUT_SIZE, INPUT_SIZE), interpolation=cv2.INTER_AREA)


def normalize(image: np.ndarray) -> np.ndarray:
    """Scale to [0, 1] and standardize with ImageNet statistics.
    uint8 BGR (224, 224, 3) → float32 NCHW (1, 3, 224, 224)."""
    x = image.astype(np.float32) / 255.0
    x = (x - MEAN) / STD
    return np.transpose(x, (2, 0, 1))[None, ...].astype(np.float32)


def preprocess(images: list[np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
    """Full pipeline in the locked order.

    Returns (tensor, visual): the normalized float32 NCHW tensor for the model
    and the uint8 224x224 processed visual for the results page / reports."""
    image = temporal_average(images)
    image = clahe_enhance(image)
    image = bilateral_denoise(image)
    image = suppress_artifacts(image)
    image = resize_224(image)
    tensor = normalize(image)
    return tensor, image

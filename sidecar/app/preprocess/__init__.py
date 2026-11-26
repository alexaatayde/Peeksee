"""Preprocessing module — importable by training scripts for exact parity.

Usage from training code (add `sidecar/app` to sys.path):
    from preprocess.pipeline import load_image_file, preprocess, MEAN, STD, INPUT_SIZE
    frames = [load_image_file(p) for p in paths]   # RGB, converted once here
"""

from .pipeline import (
    InvalidImageError,
    encode_png_rgb,
    load_image,
    load_image_file,
    validate_exposures,
    MEAN,
    STD,
    INPUT_SIZE,
    temporal_average,
    clahe_enhance,
    bilateral_denoise,
    suppress_artifacts,
    resize_224,
    normalize,
    preprocess,
)

__all__ = [
    "InvalidImageError",
    "encode_png_rgb",
    "load_image",
    "load_image_file",
    "validate_exposures",
    "MEAN",
    "STD",
    "INPUT_SIZE",
    "temporal_average",
    "clahe_enhance",
    "bilateral_denoise",
    "suppress_artifacts",
    "resize_224",
    "normalize",
    "preprocess",
]

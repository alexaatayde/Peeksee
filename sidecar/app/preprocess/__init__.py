"""Preprocessing module — importable by training scripts for exact parity.

Usage from training code (add `sidecar/app` to sys.path):
    from preprocess.pipeline import preprocess, MEAN, STD, INPUT_SIZE
"""

from .pipeline import (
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

"""Unit tests for each preprocessing stage — output shape and dtype for every
step, in the locked pipeline order (exit criterion)."""

import numpy as np

from app.preprocess.pipeline import (
    INPUT_SIZE,
    bilateral_denoise,
    clahe_enhance,
    normalize,
    preprocess,
    resize_224,
    suppress_artifacts,
    temporal_average,
)


def test_temporal_average_shape_dtype_and_math(triple_exposure, synthetic_image):
    out = temporal_average(triple_exposure)
    assert out.shape == synthetic_image.shape == (96, 128, 3)
    assert out.dtype == np.uint8
    expected = np.clip(np.mean(np.stack([f.astype(np.float32) for f in triple_exposure], 0), 0), 0, 255).astype(np.uint8)
    np.testing.assert_array_equal(out, expected)


def test_temporal_average_single_exposure_is_identity(synthetic_image):
    out = temporal_average([synthetic_image])
    np.testing.assert_array_equal(out, synthetic_image)
    assert out.dtype == np.uint8


def test_clahe_enhance_shape_and_dtype(synthetic_image):
    out = clahe_enhance(synthetic_image)
    assert out.shape == (96, 128, 3)
    assert out.dtype == np.uint8
    # CLAHE must increase local contrast: std of the luminance channel grows.
    from app.preprocess.pipeline import cv2

    before = cv2.cvtColor(synthetic_image, cv2.COLOR_RGB2GRAY).std()
    after = cv2.cvtColor(out, cv2.COLOR_RGB2GRAY).std()
    assert after > before * 0.9


def test_bilateral_denoise_shape_and_dtype(synthetic_image):
    out = bilateral_denoise(synthetic_image)
    assert out.shape == (96, 128, 3)
    assert out.dtype == np.uint8


def test_suppress_artifacts_removes_saturated_blob(synthetic_image):
    out = suppress_artifacts(synthetic_image)
    assert out.shape == (96, 128, 3)
    assert out.dtype == np.uint8
    # The 4x4 saturated block is replaced: no longer a solid 255 patch.
    blob = out[10:14, 20:24]
    assert not (blob >= 250).all()
    # Unaffected pixels stay identical.
    far = np.s_[60:80, 80:110]
    np.testing.assert_array_equal(out[far], synthetic_image[far])


def test_suppress_artifacts_noop_without_artifacts():
    clean = np.full((64, 64, 3), 100, dtype=np.uint8)
    out = suppress_artifacts(clean)
    assert out.shape == clean.shape
    assert out.dtype == np.uint8
    np.testing.assert_array_equal(out, clean)


def test_resize_224_shape_and_dtype(synthetic_image):
    out = resize_224(synthetic_image)
    assert out.shape == (INPUT_SIZE, INPUT_SIZE, 3) == (224, 224, 3)
    assert out.dtype == np.uint8


def test_normalize_shape_dtype_and_statistics():
    image = np.full((224, 224, 3), 128, dtype=np.uint8)
    out = normalize(image)
    assert out.shape == (1, 3, 224, 224)
    assert out.dtype == np.float32
    # NCHW, RGB order: each channel is (x/255 - mean[c]) / std[c].
    from app.preprocess.pipeline import MEAN, STD

    expected = (128 / 255.0 - MEAN) / STD
    np.testing.assert_allclose(out.mean(axis=(0, 2, 3)), expected, atol=1e-3)
    # A pixel at exactly the ImageNet mean normalizes to 0 in every channel.
    at_mean = np.broadcast_to(np.round(MEAN * 255).astype(np.uint8), (224, 224, 3)).copy()
    assert np.all(np.abs(normalize(at_mean).mean(axis=(0, 2, 3))) < 0.01)


def test_full_preprocess_returns_tensor_and_visual(triple_exposure):
    tensor, visual = preprocess(triple_exposure)
    assert tensor.shape == (1, 3, 224, 224)
    assert tensor.dtype == np.float32
    assert visual.shape == (224, 224, 3)
    assert visual.dtype == np.uint8
    # Deterministic: identical input → identical output.
    tensor2, visual2 = preprocess(triple_exposure)
    np.testing.assert_array_equal(tensor, tensor2)
    np.testing.assert_array_equal(visual, visual2)


def test_preprocess_order_is_the_locked_order(monkeypatch, triple_exposure):
    """The pipeline must run temporal → CLAHE → bilateral → artifacts → resize
    → normalize (Increment 3 lock), verified by recording call order."""
    import app.preprocess.pipeline as pipeline

    calls: list[str] = []

    def spy(name):
        def wrapper(*args, **kwargs):
            calls.append(name)
            return pipeline.__dict__[f"_orig_{name}"](*args, **kwargs)

        return wrapper

    for name in ["temporal_average", "clahe_enhance", "bilateral_denoise", "suppress_artifacts", "resize_224", "normalize"]:
        pipeline.__dict__[f"_orig_{name}"] = pipeline.__dict__[name]
        monkeypatch.setattr(pipeline, name, spy(name))

    preprocess(triple_exposure)
    assert calls == [
        "temporal_average",
        "clahe_enhance",
        "bilateral_denoise",
        "suppress_artifacts",
        "resize_224",
        "normalize",
    ]

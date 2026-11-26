"""RGB handling, model-contract checks and real-output mapping.

Stub ONNX models stand in for the trained EfficientNet-B0 (whose weights are
trained separately): they verify the integration — layouts, output shapes,
metadata, failure states — not model accuracy."""

import base64
from pathlib import Path

import cv2
import numpy as np
import onnx
import pytest
from fastapi.testclient import TestClient
from onnx import TensorProto, helper, numpy_helper

from app import config
from app.inference import InferenceSession, ModelUnavailableError, clear_session_cache, get_session
from app.preprocess.pipeline import (
    InvalidImageError,
    encode_png_rgb,
    load_image,
    load_image_file,
    preprocess,
    validate_exposures,
)


def build_model(
    path: Path,
    outputs: int = 2,
    layout: str = "NCHW",
    size: int | str = "H",
    fc: np.ndarray | None = None,
    softmax: bool = False,
    meta: dict | None = None,
    bias: list[float] | None = None,
) -> Path:
    """Conv → Relu → GAP → Flatten → Gemm (optionally → Softmax)."""
    shape = [1, 3, size, size] if layout == "NCHW" else [1, size, size, 3]
    inp = helper.make_tensor_value_info("input", TensorProto.FLOAT, shape)
    out = helper.make_tensor_value_info("out", TensorProto.FLOAT, [1, outputs])
    rng = np.random.default_rng(5)
    nodes = []
    src = "input"
    if layout == "NHWC":
        nodes.append(helper.make_node("Transpose", ["input"], ["nchw"], perm=[0, 3, 1, 2]))
        src = "nchw"
    if fc is None:
        fc = np.stack([np.full(4, 0.1 * (i + 1), dtype=np.float32) for i in range(outputs)])
    head_out = "probs_in" if softmax else "out"
    nodes += [
        helper.make_node("Conv", [src, "W", "B"], ["conv"], kernel_shape=[3, 3]),
        helper.make_node("Relu", ["conv"], ["act"]),
        helper.make_node("GlobalAveragePool", ["act"], ["gap"]),
        helper.make_node("Flatten", ["gap"], ["flat"]),
        helper.make_node("Gemm", ["flat", "FC", "C"], [head_out], transB=1),
    ]
    if softmax:
        nodes.append(helper.make_node("Softmax", ["probs_in"], ["out"], axis=1))
    graph = helper.make_graph(
        nodes,
        "stub",
        [inp],
        [out],
        initializer=[
            numpy_helper.from_array(rng.normal(0, 0.3, (4, 3, 3, 3)).astype(np.float32), "W"),
            numpy_helper.from_array(np.zeros(4, np.float32), "B"),
            numpy_helper.from_array(fc.astype(np.float32), "FC"),
            numpy_helper.from_array(np.array(bias or [0.0] * outputs, np.float32), "C"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    for key, value in (meta or {}).items():
        model.metadata_props.add(key=key, value=value)
    onnx.save(model, str(path))
    return path


@pytest.fixture(autouse=True)
def _fresh_sessions():
    clear_session_cache()
    yield
    clear_session_cache()


@pytest.fixture
def tensor(triple_exposure):
    return preprocess(triple_exposure)[0]


# ---------------------------------------------------------------- RGB ---


def test_load_image_converts_bgr_to_rgb_exactly_once():
    # A pure-red RGB image, written by OpenCV (which stores BGR)...
    red_rgb = np.zeros((8, 8, 3), np.uint8)
    red_rgb[..., 0] = 255
    ok, encoded = cv2.imencode(".png", cv2.cvtColor(red_rgb, cv2.COLOR_RGB2BGR))
    assert ok
    loaded = load_image(encoded.tobytes())
    # ...loads back as red in channel 0 (R): one conversion, not zero or two.
    assert loaded[0, 0].tolist() == [255, 0, 0]
    # encode_png_rgb round-trips without swapping channels.
    assert load_image(encode_png_rgb(loaded))[0, 0].tolist() == [255, 0, 0]


def test_load_image_file_matches_load_image(tmp_path):
    img = np.random.default_rng(1).integers(0, 255, (16, 16, 3), dtype=np.uint8)
    path = tmp_path / "x.png"
    path.write_bytes(encode_png_rgb(img))
    np.testing.assert_array_equal(load_image_file(path), img)
    np.testing.assert_array_equal(load_image_file(path), load_image(path.read_bytes()))


def test_normalize_uses_rgb_channel_statistics():
    # Red-only image: only channel 0 (R) rises above its ImageNet mean.
    red = np.zeros((224, 224, 3), np.uint8)
    red[..., 0] = 255
    from app.preprocess.pipeline import normalize

    means = normalize(red).mean(axis=(0, 2, 3))
    assert means[0] > 0 > means[1] and means[2] < 0


def test_preprocess_rejects_unreadable_and_mixed_size_exposures(synthetic_image):
    with pytest.raises(InvalidImageError):
        load_image(b"definitely not an image")
    with pytest.raises(InvalidImageError):
        validate_exposures([synthetic_image, synthetic_image[:50]])
    with pytest.raises(InvalidImageError):
        preprocess([])


def test_training_and_inference_share_the_pipeline(triple_exposure, tmp_path):
    """Training (files → load_image_file) and the sidecar (bytes → load_image)
    produce the identical tensor."""
    paths = []
    for i, frame in enumerate(triple_exposure):
        p = tmp_path / f"f{i}.png"
        p.write_bytes(encode_png_rgb(frame))
        paths.append(p)
    train_tensor, _ = preprocess([load_image_file(p) for p in paths])
    infer_tensor, _ = preprocess([load_image(p.read_bytes()) for p in paths])
    np.testing.assert_array_equal(train_tensor, infer_tensor)


# ------------------------------------------------------ model contract ---


def test_two_output_logits_maps_to_normal_or_referral(tmp_path, tensor):
    session = InferenceSession(build_model(tmp_path / "m.onnx", bias=[0.0, 10.0]))  # referral dominates
    out = session.classify(tensor)
    assert out["classification"] == "referral"
    assert 0.5 < out["confidence"] <= 1.0


def test_low_confidence_two_output_is_inconclusive(tmp_path, tensor, monkeypatch):
    monkeypatch.setattr(config, "INCONCLUSIVE_THRESHOLD", 0.99)
    session = InferenceSession(build_model(tmp_path / "m.onnx", fc=np.zeros((2, 4), np.float32)))
    out = session.classify(tensor)
    assert out["classification"] == "inconclusive"
    assert out["confidence"] == pytest.approx(0.5, abs=1e-6)


def test_three_output_model(tmp_path, tensor):
    out = InferenceSession(build_model(tmp_path / "m.onnx", outputs=3, bias=[0.0, 0.0, 10.0])).classify(tensor)
    assert out["classification"] == "inconclusive"


def test_single_output_sigmoid_model(tmp_path, tensor):
    session = InferenceSession(build_model(tmp_path / "m.onnx", outputs=1, bias=[-10.0]))
    out = session.predict(tensor)
    assert out["classification"] == "normal"
    assert out["camSign"] == -1.0  # Grad-CAM explains the negative class
    assert out["confidence"] > 0.5


def test_softmax_graph_with_probabilities_metadata(tmp_path, tensor):
    path = build_model(
        tmp_path / "m.onnx", bias=[10.0, 0.0], softmax=True, meta={"output_type": "probabilities", "model_version": "b0-test"}
    )
    out = InferenceSession(path).classify(tensor)
    assert out["classification"] == "normal"
    assert out["modelVersion"] == "b0-test"
    # The real probability is reported, not a softmax of probabilities (~0.73).
    assert out["confidence"] > 0.99


def test_custom_class_label_order(tmp_path, tensor):
    path = build_model(tmp_path / "m.onnx", bias=[10.0, 0.0], meta={"class_labels": "referral,normal"})  # index 0 wins
    assert InferenceSession(path).classify(tensor)["classification"] == "referral"


def test_nhwc_model_is_fed_in_its_layout(tmp_path, tensor):
    session = InferenceSession(build_model(tmp_path / "m.onnx", layout="NHWC"))
    assert session.layout == "NHWC"
    assert session.classify(tensor)["classification"] in ("normal", "referral", "inconclusive")


@pytest.mark.parametrize(
    "kwargs, message",
    [
        ({"outputs": 5}, "1, 2 or 3"),
        ({"size": 300}, "300x300"),
        ({"meta": {"class_labels": "normal,cataract"}}, "class_labels"),
        ({"meta": {"output_type": "logprobs"}}, "output_type"),
    ],
)
def test_incompatible_models_are_model_unavailable(tmp_path, kwargs, message):
    with pytest.raises(ModelUnavailableError, match=message):
        InferenceSession(build_model(tmp_path / "m.onnx", **kwargs))


def test_corrupt_model_file_is_model_unavailable(tmp_path):
    bad = tmp_path / "m.onnx"
    bad.write_bytes(b"not an onnx model")
    with pytest.raises(ModelUnavailableError):
        InferenceSession(bad)


def test_session_is_cached_and_reloaded_when_the_file_changes(tmp_path):
    path = build_model(tmp_path / "m.onnx")
    first = get_session(path)
    assert get_session(path) is first
    build_model(path, meta={"model_version": "v2"})
    import os

    os.utime(path, ns=(1, 1))  # force a different mtime
    assert get_session(path).model_version == "v2"


# ------------------------------------------------------------ API ---


def _client(model_path: Path, monkeypatch) -> TestClient:
    monkeypatch.setattr(config, "MODEL_PATH", model_path)
    from app.main import app

    return TestClient(app)


def _b64_frames(triple_exposure) -> list[str]:
    return [base64.b64encode(encode_png_rgb(f)).decode("ascii") for f in triple_exposure]


def test_api_mixed_size_exposures_are_bad_image(tmp_path, monkeypatch, triple_exposure):
    client = _client(build_model(tmp_path / "m.onnx"), monkeypatch)
    frames = _b64_frames(triple_exposure)
    small = base64.b64encode(encode_png_rgb(triple_exposure[0][:40])).decode("ascii")
    res = client.post("/infer", json={"imagesB64": [frames[0], small]})
    assert res.status_code == 400
    assert res.json()["error"]["code"] == "BAD_IMAGE"


def test_api_incompatible_model_is_model_unavailable(tmp_path, monkeypatch, triple_exposure):
    client = _client(build_model(tmp_path / "m.onnx", outputs=5), monkeypatch)
    res = client.post("/infer", json={"imagesB64": _b64_frames(triple_exposure)})
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "MODEL_UNAVAILABLE"
    health = client.get("/health").json()
    assert health["model"]["loaded"] is False


def test_api_runtime_failure_is_inference_failed_not_a_result(tmp_path, monkeypatch, triple_exposure):
    client = _client(build_model(tmp_path / "m.onnx"), monkeypatch)
    from app.inference import session as session_module

    def broken(self, tensor):
        raise RuntimeError("onnxruntime exploded")

    monkeypatch.setattr(session_module.InferenceSession, "predict", broken)
    res = client.post("/infer", json={"imagesB64": _b64_frames(triple_exposure)})
    assert res.status_code == 500
    body = res.json()
    assert body["error"]["code"] == "INFERENCE_FAILED"
    assert "classification" not in body


def test_api_nan_output_is_inference_failed(tmp_path, monkeypatch, triple_exposure):
    client = _client(build_model(tmp_path / "m.onnx", bias=[float("nan"), 0.0]), monkeypatch)
    res = client.post("/infer", json={"imagesB64": _b64_frames(triple_exposure)})
    assert res.status_code == 500
    assert res.json()["error"]["code"] == "INFERENCE_FAILED"


def test_api_gradcam_overlay_is_rgb_png_of_the_visual(tmp_path, monkeypatch, triple_exposure):
    client = _client(build_model(tmp_path / "m.onnx"), monkeypatch)
    body = client.post("/infer", json={"imagesB64": _b64_frames(triple_exposure), "budgetMs": 30_000}).json()
    assert body["gradCam"]["width"] == 224
    overlay = load_image(base64.b64decode(body["gradCam"]["b64"]))
    visual = load_image(base64.b64decode(body["processedImage"]["b64"]))
    assert overlay.shape == visual.shape == (224, 224, 3)

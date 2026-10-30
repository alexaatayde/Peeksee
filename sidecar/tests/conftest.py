"""Shared fixtures: synthetic fundus-like frames and a tiny stub ONNX model
with a GAP→linear head (so Grad-CAM structure detection is exercised too)."""

from pathlib import Path

import numpy as np
import onnx
import pytest
from onnx import TensorProto, helper, numpy_helper


@pytest.fixture
def synthetic_image() -> np.ndarray:
    """Deterministic 96x128 uint8 BGR 'fundus-like' frame with a saturated
    specular blob (to exercise artifact suppression)."""
    rng = np.random.default_rng(7)
    image = rng.integers(10, 40, (96, 128, 3), dtype=np.uint8)
    yy, xx = np.mgrid[0:96, 0:128]
    disc = np.sqrt((xx - 64) ** 2 + (yy - 48) ** 2) < 34
    image[disc] = (60, 30, 20)
    # saturated artifact: 4x4 white block
    image[10:14, 20:24] = (255, 255, 255)
    return image


@pytest.fixture
def triple_exposure(synthetic_image) -> list[np.ndarray]:
    """Three noisy exposures of the same scene (temporal averaging input)."""
    rng = np.random.default_rng(3)
    frames = []
    for _ in range(3):
        noise = rng.integers(0, 16, synthetic_image.shape, dtype=np.uint8).astype(np.int16)
        frames.append(np.clip(synthetic_image.astype(np.int16) + noise, 0, 255).astype(np.uint8))
    return frames


@pytest.fixture(scope="session")
def stub_model_path(tmp_path_factory) -> Path:
    """Tiny Conv→GlobalAveragePool→Flatten→Gemm ONNX model: 3x8x8 input, 8 conv
    channels, 2 output classes. Deterministic weights favor class 1."""
    # Symbolic height/width: the pipeline feeds 224x224; GAP makes the head size-independent.
    input_tensor = helper.make_tensor_value_info("input", TensorProto.FLOAT, [1, 3, "H", "W"])
    gap_out = helper.make_tensor_value_info("gap_out", TensorProto.FLOAT, [1, 8, 1, 1])
    output_tensor = helper.make_tensor_value_info("logits", TensorProto.FLOAT, [1, 2])

    rng = np.random.default_rng(11)
    conv_weight = rng.normal(0, 0.1, (8, 3, 3, 3)).astype(np.float32)
    conv_bias = np.zeros(8, dtype=np.float32)
    fc_weight = np.array([[0.0] * 8, [0.8] * 8], dtype=np.float32)  # class 1 wins everywhere

    nodes = [
        helper.make_node("Conv", ["input", "W", "B"], ["conv_out"], kernel_shape=[3, 3]),
        helper.make_node("Relu", ["conv_out"], ["relu_out"]),
        helper.make_node("GlobalAveragePool", ["relu_out"], ["gap_out"]),
        helper.make_node("Flatten", ["gap_out"], ["flat_out"]),
        # Same head shape as a PyTorch Linear export: GAP → Flatten → Gemm(transB=1),
        # weights stored (classes, channels).
        helper.make_node("Gemm", ["flat_out", "FC"], ["logits"], transB=1),
    ]
    graph = helper.make_graph(
        nodes,
        "stub-efficientnet",
        [input_tensor],
        [output_tensor],
        initializer=[
            numpy_helper.from_array(conv_weight, name="W"),
            numpy_helper.from_array(conv_bias, name="B"),
            numpy_helper.from_array(fc_weight, name="FC"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    # Pin the file format: newer onnx releases default to an IR version that
    # older onnxruntime builds (e.g. the Pi's) cannot load. Opset 13 needs IR 7+.
    model.ir_version = 8
    model.metadata_props.add(key="model_version", value="stub-v1")
    path = tmp_path_factory.mktemp("model") / "model_stub.onnx"
    onnx.save(model, str(path))
    return path

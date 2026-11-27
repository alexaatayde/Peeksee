"""Grad-CAM for EfficientNet-style models, computed exactly without gradients.

For a head of GlobalAveragePool → Linear/MatMul, the Grad-CAM class weights
are exactly the classifier's weight row for the predicted class (the gradient
of the GAP output w.r.t. the last conv activation is constant). So the
heatmap is ReLU(sum_k A_k * W[c, k]) over the last conv activations — no
autograd needed, and ONNX Runtime can produce A with a truncated graph.

Budget-gated: the caller passes a millisecond budget; when the truncated
run + overlay would exceed it, no heatmap is produced and the UI hides the
section (per the locked heatmap policy).
"""

import threading
import time
from pathlib import Path

import cv2
import numpy as np
import onnx
import onnxruntime as ort

from ..preprocess.pipeline import encode_png_rgb

_HEATMAP_CMAP = cv2.COLORMAP_JET


class GradCamUnavailable(RuntimeError):
    """Model structure does not support Grad-CAM (no GAP→linear head)."""


def _find_gap_head(model: onnx.ModelProto) -> tuple[str, np.ndarray, str]:
    """Finds GlobalAveragePool and the linear head after it.

    Returns (last_conv_output_name, weight_matrix, gap_output_name).
    """
    graph = model.graph
    by_output = {out: node for node in graph.node for out in node.output}
    gap = next((n for n in graph.node if n.op_type == "GlobalAveragePool"), None)
    if gap is None:
        raise GradCamUnavailable("no GlobalAveragePool node")
    # The tensor feeding GAP holds the final feature maps (Grad-CAM's input).
    # Real networks put an activation between the last conv and GAP (ReLU;
    # SiLU in EfficientNet), so only require that the graph is convolutional.
    gap_input = gap.input[0]
    if by_output.get(gap_input) is None or not any(n.op_type in ("Conv", "ConvInteger") for n in graph.node):
        raise GradCamUnavailable("GAP input is not produced by a convolutional feature extractor")

    # Linear head consuming the GAP output: MatMul/Gemm with a weight initializer.
    # Exports usually put a Flatten (or Reshape/Squeeze) between GAP and the
    # head (PyTorch: avgpool → flatten → Linear), so follow those through.
    pooled = gap.output[0]
    passthrough = ("Flatten", "Reshape", "Squeeze")
    for _ in range(4):
        nxt = next((n for n in graph.node if n.op_type in passthrough and n.input and n.input[0] == pooled), None)
        if nxt is None:
            break
        pooled = nxt.output[0]
    head = next((n for n in graph.node if n.op_type in ("MatMul", "Gemm") and pooled in n.input), None)
    if head is None:
        raise GradCamUnavailable("no linear head after GAP")
    weight_name = head.input[1]
    weight = next((init for init in graph.initializer if init.name == weight_name), None)
    if weight is None:
        raise GradCamUnavailable("head weight is not an initializer")
    matrix = onnx.numpy_helper.to_array(weight)
    # Gemm(transB=1) stores (classes, channels); MatMul / Gemm(transB=0) store
    # (channels, classes). Normalize to (classes, channels).
    trans_b = next((a.i for a in head.attribute if a.name == "transB"), 0) if head.op_type == "Gemm" else 0
    if not trans_b:
        matrix = matrix.T
    return gap_input, matrix, gap.output[0]


def build_truncated_model(model_path: Path) -> tuple[bytes, np.ndarray, str, str]:
    """Truncates the ONNX graph at the last conv output.

    Returns (truncated_model_bytes, fc_weights, conv_output_name, input_name).
    """
    model = onnx.load(str(model_path))
    conv_output, weights, _ = _find_gap_head(model)
    input_name = model.graph.input[0].name
    truncated = onnx.ModelProto()
    truncated.CopyFrom(model)
    truncated.graph.ClearField("output")
    value_info = onnx.helper.ValueInfoProto()
    value_info.name = conv_output
    truncated.graph.output.extend([value_info])
    return truncated.SerializeToString(), weights, conv_output, input_name


_truncated_cache: dict[str, tuple[tuple[int, int], tuple[ort.InferenceSession, np.ndarray, str, str]]] = {}
_truncated_lock = threading.Lock()


def get_truncated(model_path: Path) -> tuple[ort.InferenceSession, np.ndarray, str, str]:
    """Cached (truncated session, head weights, conv output, input name) per
    model file — built once (in memory), rebuilt when the file changes.
    Raises GradCamUnavailable when the model has no GAP→linear head."""
    stat = Path(model_path).stat()
    fingerprint = (stat.st_size, stat.st_mtime_ns)
    key = str(model_path)
    with _truncated_lock:
        cached = _truncated_cache.get(key)
        if cached and cached[0] == fingerprint:
            return cached[1]
    model_bytes, weights, conv_output, input_name = build_truncated_model(Path(model_path))
    # Loaded from memory: nothing is written to disk (no temp model file).
    truncated = ort.InferenceSession(model_bytes, providers=["CPUExecutionProvider"])
    entry = (truncated, weights, conv_output, input_name)
    with _truncated_lock:
        _truncated_cache[key] = (fingerprint, entry)
    return entry


def _overlay(original_rgb: np.ndarray, heat: np.ndarray, alpha: float = 0.4) -> np.ndarray:
    """Resizes the heatmap to the original frame and overlays it (RGB in/out)."""
    heat_u8 = np.uint8(255 * heat)
    colored = cv2.cvtColor(cv2.applyColorMap(heat_u8, _HEATMAP_CMAP), cv2.COLOR_BGR2RGB)
    colored = cv2.resize(colored, (original_rgb.shape[1], original_rgb.shape[0]))
    return cv2.addWeighted(original_rgb, 1.0 - alpha, colored, alpha, 0)


def compute_gradcam(
    session: "object",  # InferenceSession (prepare_input)
    tensor: np.ndarray,
    original_rgb: np.ndarray,
    model_path: Path,
    predicted_class_idx: int,
    budget_ms: float,
    sign: float = 1.0,
) -> dict | None:
    """Returns {b64, mime, width, height} when Grad-CAM fits the budget,
    else None (the UI hides the heatmap section). `sign` = -1 explains the
    negative class of a single-output (sigmoid) head."""
    started = time.perf_counter()
    try:
        truncated, weights, conv_output, input_name = get_truncated(model_path)
    except (GradCamUnavailable, OSError):
        return None

    feed = session.prepare_input(tensor) if hasattr(session, "prepare_input") else tensor
    activations = np.asarray(truncated.run([conv_output], {input_name: feed})[0], dtype=np.float32)

    spent = (time.perf_counter() - started) * 1000.0
    if spent >= budget_ms:
        return None  # over budget — omit (policy)

    if activations.ndim != 4 or predicted_class_idx >= weights.shape[0]:
        return None
    channels = weights.shape[1]
    if activations.shape[1] == channels:
        acts = activations[0]  # (C, h, w)
    elif activations.shape[3] == channels:
        acts = np.transpose(activations[0], (2, 0, 1))  # NHWC feature maps
    else:
        return None
    class_weights = weights[predicted_class_idx] * sign  # (C,)
    heat = np.tensordot(class_weights, acts, axes=(0, 0))  # (h, w)
    heat = np.maximum(heat, 0)
    if float(heat.max()) <= 1e-9:
        return None
    heat = heat / heat.max()
    heat = cv2.resize(heat, (224, 224))

    overlay = _overlay(original_rgb, heat)
    import base64

    return {
        "b64": base64.b64encode(encode_png_rgb(overlay)).decode("ascii"),
        "mime": "image/png",
        "width": int(original_rgb.shape[1]),
        "height": int(original_rgb.shape[0]),
    }

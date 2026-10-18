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

import tempfile
import time
from pathlib import Path

import cv2
import numpy as np
import onnx
import onnxruntime as ort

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
    # The tensor feeding GAP is the final conv output.
    gap_input = gap.input[0]
    conv = by_output.get(gap_input)
    if conv is None or conv.op_type not in ("Conv", "ConvInteger"):
        raise GradCamUnavailable("GAP input is not a convolution output")

    # Linear head consuming the GAP output: MatMul/Gemm with a weight initializer.
    head = next((n for n in graph.node if n.op_type in ("MatMul", "Gemm") and gap.output[0] in n.input), None)
    if head is None:
        raise GradCamUnavailable("no linear head after GAP")
    weight_name = head.input[1] if head.op_type == "MatMul" else head.input[1]
    weight = next((init for init in graph.initializer if init.name == weight_name), None)
    if weight is None:
        raise GradCamUnavailable("head weight is not an initializer")
    matrix = onnx.numpy_helper.to_array(weight)  # (classes, channels)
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


def _overlay(original_bgr: np.ndarray, heat: np.ndarray, alpha: float = 0.4) -> np.ndarray:
    """Resizes the heatmap to the original frame and overlays it."""
    heat_u8 = np.uint8(255 * heat)
    colored = cv2.applyColorMap(heat_u8, _HEATMAP_CMAP)
    colored = cv2.resize(colored, (original_bgr.shape[1], original_bgr.shape[0]))
    return cv2.addWeighted(original_bgr, 1.0 - alpha, colored, alpha, 0)


def compute_gradcam(
    session: "object",  # InferenceSession-like (run_raw)
    tensor: np.ndarray,
    original_bgr: np.ndarray,
    model_path: Path,
    predicted_class_idx: int,
    budget_ms: float,
) -> dict | None:
    """Returns {b64, mime, width, height} when Grad-CAM fits the budget,
    else None (the UI hides the heatmap section)."""
    started = time.perf_counter()
    try:
        model_bytes, weights, conv_output, input_name = build_truncated_model(model_path)
    except GradCamUnavailable:
        return None

    with tempfile.NamedTemporaryFile(suffix=".onnx", delete=False) as tmp:
        tmp.write(model_bytes)
        truncated_path = Path(tmp.name)
    try:
        truncated = ort.InferenceSession(str(truncated_path), providers=["CPUExecutionProvider"])
        activations = truncated.run([conv_output], {input_name: tensor})[0]  # (1, C, h, w)
    finally:
        truncated_path.unlink(missing_ok=True)

    spent = (time.perf_counter() - started) * 1000.0
    if spent >= budget_ms:
        return None  # over budget — omit (policy)

    acts = np.asarray(activations, dtype=np.float32)[0]  # (C, h, w)
    class_weights = weights[predicted_class_idx]  # (C,)
    heat = np.tensordot(class_weights, acts, axes=(0, 0))  # (h, w)
    heat = np.maximum(heat, 0)
    if float(heat.max()) <= 1e-9:
        return None
    heat = heat / heat.max()
    heat = cv2.resize(heat, (224, 224))

    overlay = _overlay(original_bgr, heat)
    ok, encoded = cv2.imencode(".png", overlay)
    if not ok:
        return None
    import base64

    return {
        "b64": base64.b64encode(encoded.tobytes()).decode("ascii"),
        "mime": "image/png",
        "width": int(original_bgr.shape[1]),
        "height": int(original_bgr.shape[0]),
    }

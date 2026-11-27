# Model artifacts

The sidecar does **not** read this folder. Put the trained EfficientNet-B0
INT8 ONNX model at `sidecar/models/efficientnet/model_int8.onnx` (the sidecar
default; on the Pi `/opt/peeksee/sidecar/models/efficientnet/model_int8.onnx`),
or point `MODEL_PATH` at it. Used in `INFERENCE_MODE=onnx`. The model contract
(input layout, outputs, metadata) is in `sidecar/README.md`.

"""API tests: /health, /preprocess, /infer (stub ONNX model), determinism,
model-missing error contract, budget-gated Grad-CAM."""

import base64
from pathlib import Path

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import config


@pytest.fixture
def capture_files(tmp_path, triple_exposure) -> list[str]:
    paths = []
    for i, frame in enumerate(triple_exposure):
        p = tmp_path / f"shot{i}.png"
        assert cv2.imwrite(str(p), frame)
        paths.append(str(p))
    return paths


@pytest.fixture
def client(stub_model_path, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "MODEL_PATH", Path(stub_model_path))
    monkeypatch.setattr(config, "TENSOR_CACHE_DIR", tmp_path / "cache")
    from app.main import app

    return TestClient(app)


def test_health_reports_model_state(client):
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["model"]["loaded"] is True
    assert body["model"]["version"] == "stub-v1"


def test_health_model_missing(client, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "MODEL_PATH", tmp_path / "nope.onnx")
    res = client.get("/health")
    assert res.status_code == 200
    assert res.json()["model"]["loaded"] is False


def test_preprocess_returns_contract(client, capture_files):
    res = client.post("/preprocess", json={"images": capture_files, "seed": "seed-1"})
    assert res.status_code == 200
    body = res.json()
    assert body["processedImage"]["width"] == 224
    assert body["processedImage"]["height"] == 224
    assert body["processedImage"]["mime"] == "image/png"
    raw = base64.b64decode(body["processedImage"]["b64"])
    assert raw[:8] == b"\x89PNG\r\n\x1a\n"
    assert body["meta"]["shape"] == [1, 3, 224, 224]
    assert body["meta"]["dtype"] == "float32"
    assert body["elapsedMs"] >= 0
    assert body["tensorPath"]  # cached under the seed


def test_preprocess_bad_image(client, tmp_path):
    res = client.post("/preprocess", json={"images": [str(tmp_path / "missing.png")]})
    assert res.status_code == 400
    assert res.json()["error"]["code"] == "BAD_IMAGE"


def test_infer_returns_the_output_contract(client, capture_files):
    res = client.post("/infer", json={"images": capture_files, "seed": "seed-a"})
    assert res.status_code == 200
    body = res.json()
    assert body["classification"] in ("normal", "referral", "inconclusive")
    assert 0 <= body["confidence"] <= 1
    assert body["inferenceTimeMs"] >= 0
    assert body["modelVersion"] == "stub-v1"
    assert body["preprocessTimeMs"] >= 0
    assert body["processedImage"]["width"] == 224


def test_infer_is_deterministic_across_100_runs(client, capture_files):
    first = client.post("/infer", json={"images": capture_files, "seed": "det"}).json()
    for _ in range(100):
        again = client.post("/infer", json={"images": capture_files, "seed": "det"}).json()
        assert again["classification"] == first["classification"]
        assert again["confidence"] == pytest.approx(first["confidence"], abs=1e-6)


def test_infer_model_missing_returns_model_unavailable(client, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "MODEL_PATH", tmp_path / "nope.onnx")
    res = client.post("/infer", json={"images": ["whatever.png"]})
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "MODEL_UNAVAILABLE"
    assert "nope.onnx" in res.json()["error"]["message"]


def test_infer_gradcam_produced_or_budget_omitted(client, capture_files):
    # Within a generous budget the stub (Conv→GAP→MatMul) yields a Grad-CAM.
    with_budget = client.post(
        "/infer", json={"images": capture_files, "seed": "grad", "gradCam": True, "budgetMs": 30_000}
    ).json()
    assert with_budget.get("gradCam") is not None
    assert with_budget["gradCam"]["mime"] == "image/png"
    # A zero budget forces omission (UI hides the heatmap section).
    zero_budget = client.post(
        "/infer", json={"images": capture_files, "seed": "grad", "gradCam": True, "budgetMs": 0}
    ).json()
    assert zero_budget.get("gradCam") is None


def test_infer_disabled_gradcam_omits_it(client, capture_files):
    body = client.post("/infer", json={"images": capture_files, "seed": "nograd", "gradCam": False}).json()
    assert body.get("gradCam") is None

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
def capture_files(triple_exposure) -> list[str]:
    """The exposures as base64 PNG bytes, the way Express sends them (in memory)."""
    from app.preprocess.pipeline import encode_png_rgb

    return [base64.b64encode(encode_png_rgb(frame)).decode("ascii") for frame in triple_exposure]


@pytest.fixture
def client(stub_model_path, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "MODEL_PATH", Path(stub_model_path))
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
    res = client.post("/preprocess", json={"imagesB64": capture_files, "seed": "seed-1"})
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
    # Cached under the seed IN MEMORY only: no tensor file path any more.
    assert body["tensorPath"] is None
    from app.main import pipeline_cache

    assert len(pipeline_cache) >= 1


def test_preprocess_bad_image(client, tmp_path):
    res = client.post("/preprocess", json={"imagesB64": [base64.b64encode(b"not an image").decode()]})
    assert res.status_code == 400
    assert res.json()["error"]["code"] == "BAD_IMAGE"


def test_infer_returns_the_output_contract(client, capture_files):
    res = client.post("/infer", json={"imagesB64": capture_files, "seed": "seed-a"})
    assert res.status_code == 200
    body = res.json()
    assert body["classification"] in ("normal", "referral", "inconclusive")
    assert 0 <= body["confidence"] <= 1
    assert body["inferenceTimeMs"] >= 0
    assert body["modelVersion"] == "stub-v1"
    assert body["preprocessTimeMs"] >= 0
    assert body["processedImage"]["width"] == 224


def test_infer_is_deterministic_across_100_runs(client, capture_files):
    first = client.post("/infer", json={"imagesB64": capture_files, "seed": "det"}).json()
    for _ in range(100):
        again = client.post("/infer", json={"imagesB64": capture_files, "seed": "det"}).json()
        assert again["classification"] == first["classification"]
        assert again["confidence"] == pytest.approx(first["confidence"], abs=1e-6)


def test_infer_model_missing_returns_model_unavailable(client, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "MODEL_PATH", tmp_path / "nope.onnx")
    res = client.post("/infer", json={"imagesB64": [base64.b64encode(b"x").decode()]})
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "MODEL_UNAVAILABLE"
    assert "nope.onnx" in res.json()["error"]["message"]


def test_infer_gradcam_produced_or_budget_omitted(client, capture_files):
    # Within a generous budget the stub (Conv→GAP→MatMul) yields a Grad-CAM.
    with_budget = client.post(
        "/infer", json={"imagesB64": capture_files, "seed": "grad", "gradCam": True, "budgetMs": 30_000}
    ).json()
    assert with_budget.get("gradCam") is not None
    assert with_budget["gradCam"]["mime"] == "image/png"
    # A zero budget forces omission (UI hides the heatmap section).
    zero_budget = client.post(
        "/infer", json={"imagesB64": capture_files, "seed": "grad", "gradCam": True, "budgetMs": 0}
    ).json()
    assert zero_budget.get("gradCam") is None


def test_infer_disabled_gradcam_omits_it(client, capture_files):
    body = client.post("/infer", json={"imagesB64": capture_files, "seed": "nograd", "gradCam": False}).json()
    assert body.get("gradCam") is None


def test_file_paths_are_rejected(client):
    # Captures are encrypted at rest; the sidecar only takes bytes.
    res = client.post("/preprocess", json={"images": ["/data/captures/x.png"]})
    assert res.status_code == 422


def test_pipeline_cache_is_cleared_after_infer(client, capture_files):
    from app.main import pipeline_cache

    pipeline_cache.clear()
    client.post("/preprocess", json={"imagesB64": capture_files, "seed": "once"})
    assert len(pipeline_cache) == 1
    client.post("/infer", json={"imagesB64": capture_files, "seed": "once", "gradCam": False})
    assert len(pipeline_cache) == 0  # used once, then dropped


def test_pipeline_cache_is_bounded_and_expires():
    from app.main import PipelineCache

    cache = PipelineCache(max_entries=2, ttl_seconds=0.0)
    t = np.zeros((1, 3, 2, 2), dtype=np.float32)
    v = np.zeros((2, 2, 3), dtype=np.uint8)
    cache.put("a", t, v)
    assert cache.take("a") is None  # ttl 0: already expired
    cache = PipelineCache(max_entries=2, ttl_seconds=60.0)
    for k in ("a", "b", "c"):
        cache.put(k, t, v)
    assert len(cache) == 2 and cache.take("a") is None


def test_no_patient_data_is_written_to_disk(client, capture_files, monkeypatch):
    """Preprocess + inference + Grad-CAM must not write any file: no tensor
    cache, no temp model, no debug image."""
    import builtins
    import tempfile

    from app.config import SIDECAR_DIR

    def forbid(name):
        def _raise(*args, **kwargs):
            raise AssertionError(f"{name} called: the sidecar must not write to disk")

        return _raise

    real_open = builtins.open

    def guarded_open(file, mode="r", *args, **kwargs):
        if any(flag in mode for flag in ("w", "a", "x", "+")):
            raise AssertionError(f"open({file!r}, {mode!r}) — the sidecar must not write to disk")
        return real_open(file, mode, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", guarded_open)
    monkeypatch.setattr(np, "save", forbid("np.save"))
    monkeypatch.setattr(cv2, "imwrite", forbid("cv2.imwrite"))
    monkeypatch.setattr(tempfile, "NamedTemporaryFile", forbid("tempfile.NamedTemporaryFile"))
    monkeypatch.setattr(tempfile, "mkstemp", forbid("tempfile.mkstemp"))

    def snapshot():
        return {p for p in SIDECAR_DIR.rglob("*") if "__pycache__" not in p.parts and ".pytest_cache" not in p.parts}

    before = snapshot()
    pre = client.post("/preprocess", json={"imagesB64": capture_files, "seed": "disk"})
    assert pre.status_code == 200
    res = client.post(
        "/infer", json={"imagesB64": capture_files, "seed": "disk", "gradCam": True, "budgetMs": 30_000}
    )
    assert res.status_code == 200
    assert res.json().get("gradCam") is not None  # Grad-CAM produced, in memory
    assert snapshot() == before


def test_health_reports_running_python_version(client):
    """/health reports the interpreter actually running, not a hard-coded value."""
    import platform

    body = client.get("/health").json()
    assert body["python"] == platform.python_version()
    assert body["pythonSupported"] is (platform.python_version_tuple()[:2] == ("3", "11"))


def test_python_version_check_accepts_only_311():
    from app.main import python_supported

    assert python_supported((3, 11, 18, "final", 0)) is True
    assert python_supported((3, 12, 0, "final", 0)) is False
    assert python_supported((3, 13, 5, "final", 0)) is False
    assert python_supported((3, 10, 14, "final", 0)) is False


def test_unsupported_python_logs_a_warning(caplog):
    from app.main import warn_if_unsupported_python

    with caplog.at_level("WARNING", logger="peeksee.sidecar"):
        assert warn_if_unsupported_python((3, 13, 5, "final", 0)) is True
    assert "UNSUPPORTED PYTHON 3.13" in caplog.text
    assert "tested on Python 3.11" in caplog.text

    caplog.clear()
    with caplog.at_level("WARNING", logger="peeksee.sidecar"):
        assert warn_if_unsupported_python((3, 11, 18, "final", 0)) is False
    assert caplog.text == ""


def test_pinned_requirements_are_exact():
    """Every dependency is pinned with ==, and the lock file covers each one with hashes."""
    root = Path(__file__).resolve().parent.parent
    direct = [
        line.strip()
        for line in (root / "requirements.txt").read_text().splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    assert direct, "requirements.txt is empty"
    lock = (root / "requirements.lock.txt").read_text()
    for req in direct:
        assert "==" in req and not any(op in req for op in (">", "<", "~", "!")), req
        name, version = req.split("==")
        normalized = name.lower().replace("_", "-")
        assert f"{normalized}=={version} \\\n    --hash=sha256:" in lock, f"{req} missing from lock"
    assert (root / ".python-version").read_text().strip() == "3.11"

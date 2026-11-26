"""POST /model: validate-then-install, previous model kept, bad files rejected
without touching the installed model."""

import base64
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import config


@pytest.fixture
def install_client(stub_model_path, tmp_path, monkeypatch):
    target = tmp_path / "efficientnet" / "model_int8.onnx"
    monkeypatch.setattr(config, "MODEL_PATH", target)
    from app.main import app

    return TestClient(app), target


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def test_installs_a_valid_model_and_reports_it(install_client, stub_model_path):
    client, target = install_client
    assert client.get("/health").json()["model"]["loaded"] is False

    res = client.post("/model", json={"modelB64": b64(Path(stub_model_path).read_bytes())})
    assert res.status_code == 200
    body = res.json()
    assert body["installed"] is True
    assert body["model"]["version"] == "stub-v1"
    assert body["model"]["inputLayout"] == "NCHW"
    assert body["model"]["gradCam"] is True
    assert len(body["sha256"]) == 64
    assert target.read_bytes() == Path(stub_model_path).read_bytes()

    health = client.get("/health").json()["model"]
    assert health["loaded"] is True and health["gradCam"] is True


def test_keeps_the_previous_model(install_client, stub_model_path):
    client, target = install_client
    target.parent.mkdir(parents=True)
    shutil.copy(stub_model_path, target)
    old = target.read_bytes()
    assert client.post("/model", json={"modelB64": b64(Path(stub_model_path).read_bytes())}).status_code == 200
    assert target.with_name(target.name + ".prev").read_bytes() == old


def test_rejects_a_file_that_is_not_a_model_and_leaves_the_installed_one(install_client, stub_model_path):
    client, target = install_client
    target.parent.mkdir(parents=True)
    shutil.copy(stub_model_path, target)

    res = client.post("/model", json={"modelB64": b64(b"definitely not onnx")})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "MODEL_INVALID"
    assert target.read_bytes() == Path(stub_model_path).read_bytes()
    assert not target.with_name(target.name + ".prev").exists()
    assert [p.name for p in target.parent.iterdir()] == [target.name]  # temp file cleaned up


def test_rejects_bad_base64_and_empty_files(install_client):
    client, _ = install_client
    assert client.post("/model", json={"modelB64": "!!!not-base64!!!"}).json()["error"]["code"] == "BAD_MODEL"
    assert client.post("/model", json={"modelB64": ""}).status_code == 422  # pydantic: min_length

"""Pupil detector (alignment guidance) — synthetic eye-like frames only."""

import base64

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.pupil import detect_pupil
from app.pupil.detector import mask_outside_square


def eye_frame(cx=320, cy=240, pupil_r=32, iris_r=95, w=640, h=480, glint=True, lashes=True, seed=1, axes_ratio=1.0):
    """Gray 'skin' + darker iris + dark pupil (+ corneal glint, eyelashes, sensor noise)."""
    rng = np.random.default_rng(seed)
    img = np.full((h, w), 165, np.uint8)
    cv2.circle(img, (cx, cy), iris_r, 95, -1)
    cv2.ellipse(img, ((cx, cy), (2 * pupil_r, 2 * pupil_r * axes_ratio), 20), 22, -1)
    if glint:
        cv2.circle(img, (cx + pupil_r // 3, cy - pupil_r // 3), 4, 250, -1)
    if lashes:
        for i in range(12):
            x = cx - iris_r + i * (2 * iris_r // 12)
            cv2.line(img, (x, cy - iris_r - 25), (x + 8, cy - iris_r + 10), 40, 2)
    noise = rng.normal(0, 4, img.shape)
    return np.clip(img.astype(np.float32) + noise, 0, 255).astype(np.uint8)


@pytest.mark.parametrize("cx,cy", [(320, 240), (200, 180), (450, 300), (130, 350)])
def test_detects_centered_and_offset_pupils(cx, cy):
    r = detect_pupil(eye_frame(cx, cy))
    assert r["detected"] is True
    assert r["confidence"] >= 0.5
    assert abs(r["ellipse"]["cx"] - cx) < 3 and abs(r["ellipse"]["cy"] - cy) < 3
    assert r["center"] == {"x": pytest.approx(cx / 640, abs=0.005), "y": pytest.approx(cy / 480, abs=0.007)}
    # closing, not dilation: the fitted size stays close to the true diameter
    assert abs(r["ellipse"]["major"] - 64) < 8


def test_works_without_glint_or_lashes_and_for_oval_pupils():
    assert detect_pupil(eye_frame(glint=False, lashes=False))["detected"]
    oval = detect_pupil(eye_frame(axes_ratio=0.75))
    assert oval["detected"] and oval["metrics"]["roundness"] < 0.85


def test_other_frame_sizes_map_back_to_their_own_coordinates():
    small = cv2.resize(eye_frame(400, 200), (320, 240), interpolation=cv2.INTER_AREA)
    r = detect_pupil(small)
    assert r["detected"] and r["frame"] == {"width": 320, "height": 240}
    assert abs(r["ellipse"]["cx"] - 200) < 3 and abs(r["ellipse"]["cy"] - 100) < 3


@pytest.mark.parametrize(
    "name",
    ["blank", "noise", "large_dark_region", "edge_shadow", "lashes_only"],
)
def test_no_pupil_is_never_reported(name):
    rng = np.random.default_rng(5)
    img = np.full((480, 640), 170, np.uint8)
    if name == "noise":
        img = rng.integers(0, 256, (480, 640), dtype=np.uint8)
    elif name == "large_dark_region":  # hair / dark background filling the frame corner
        cv2.ellipse(img, ((150, 420), (700, 520), 30), 30, -1)
    elif name == "edge_shadow":
        img[:, :140] = 25
    elif name == "lashes_only":
        for i in range(30):
            cv2.line(img, (100 + i * 15, 150), (110 + i * 15, 220), 30, 2)
    img = np.clip(img.astype(np.float32) + rng.normal(0, 3, img.shape), 0, 255).astype(np.uint8)
    r = detect_pupil(img)
    assert r["detected"] is False
    assert r["confidence"] < 0.5


def test_mask_outside_square_uses_clipped_bounds():
    """Reference bug: x was sliced top_left_x:top_left_x + size (oversized near the edge)."""
    img = np.full((100, 100), 255, np.uint8)
    out, square = mask_outside_square(img, (5, 50), 40)
    assert square == (0, 30, 25, 70)
    assert out[:, 25:].max() == 0 and out[30:70, 0:25].min() == 255


def test_rejects_non_grayscale_input():
    with pytest.raises(ValueError):
        detect_pupil(np.zeros((10, 10, 3), np.uint8))


def test_fast_enough_for_live_guidance():
    frame = eye_frame()
    detect_pupil(frame)
    assert detect_pupil(frame)["elapsedMs"] < 100


@pytest.fixture
def client():
    from app.main import app

    return TestClient(app)


def _jpeg_b64(gray):
    ok, buf = cv2.imencode(".jpg", gray, [cv2.IMWRITE_JPEG_QUALITY, 85])
    assert ok
    return base64.b64encode(buf.tobytes()).decode("ascii")


def test_pupil_endpoint_detects_from_jpeg(client):
    res = client.post("/pupil", json={"imageB64": _jpeg_b64(eye_frame(250, 260))})
    assert res.status_code == 200
    body = res.json()
    assert body["detected"] is True
    assert body["center"]["x"] == pytest.approx(250 / 640, abs=0.01)
    assert body["frame"] == {"width": 640, "height": 480}


def test_pupil_endpoint_rejects_bad_images(client):
    assert client.post("/pupil", json={"imageB64": "not base64!"}).status_code == 400
    assert client.post("/pupil", json={"imageB64": base64.b64encode(b"not a jpeg").decode()}).status_code == 400
    assert client.post("/pupil", json={}).status_code == 422


@pytest.mark.parametrize("deg", [0, 20, 70, 110, 160])
def test_ellipse_angle_is_reported_for_the_major_axis(deg):
    img = np.full((480, 640), 165, np.uint8)
    cv2.circle(img, (320, 240), 100, 95, -1)
    cv2.ellipse(img, ((320, 240), (80, 52), deg), 22, -1)  # first axis (80 px) is the major axis
    r = detect_pupil(img)
    assert r["detected"]
    diff = abs(r["ellipse"]["angle"] - deg) % 180
    assert min(diff, 180 - diff) < 4
    assert r["ellipse"]["major"] > r["ellipse"]["minor"]

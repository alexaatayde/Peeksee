"""Pupil detection for the operator's alignment guidance (NOT a clinical measurement).

Adapted from Jason Orlosky's pupil detector
(https://github.com/JEOresearch/EyeTracker, OrloskyPupilDetectorRaspberryPi.py):
darkest-area search → binary threshold just above the darkest intensity →
square mask around the dark area → morphology → contours → ellipse fit.

    MIT License
    Copyright (c) 2024 JEOresearch

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

Changes from the reference (PeekSee):
  - no camera access (cv2.VideoCapture) and no GUI (imshow/waitKey): a pure
    function over one grayscale frame the caller already has (the live preview);
  - mask_outside_square fixed: the reference sliced x with
    `top_left_x:top_left_x + size` instead of the clipped right edge;
  - a missing darkest point no longer crashes (the reference indexed None);
  - the threshold is anchored on a robust low percentile of the darkest window,
    not on one (noisy) pixel;
  - the darkest-area search is one box filter + minimum (dense, vectorised)
    instead of sparse pure-Python loops;
  - morphological closing instead of a 2x dilation (which inflated the blob and
    biased the fitted ellipse large);
  - candidates (three threshold offsets, as in Orlosky's full detector) are
    ranked by a confidence score (ellipse fill, roundness, dark-vs-surround
    contrast, truncation) instead of "largest dark blob", so hair, lashes and
    shadows are rejected rather than reported as a pupil;
  - no crop-to-aspect: results are in the input frame's own coordinates.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass

import cv2
import numpy as np

# Parameters are expressed at the reference's working width (640 px, the
# preview's own size); other widths are resized to it and mapped back.
WORK_WIDTH = 640


@dataclass(frozen=True)
class PupilParams:
    #: darkest-area search window (px) and ignored border (px)
    search_window: int = 20
    ignore_border: int = 20
    #: percentile of the darkest window used as the threshold anchor
    anchor_percentile: float = 10.0
    #: threshold offsets above the anchor (reference used 15; full detector 5/15/25)
    threshold_offsets: tuple[int, ...] = (5, 15, 25)
    #: square kept around the darkest point (reference: 250 px)
    mask_size: int = 250
    #: plausible pupil area at 640 px width (reference minimum: 1000 px)
    min_area: float = 300.0
    max_area: float = 0.6 * 250 * 250
    #: bounding-box elongation limit (reference: 3)
    max_elongation: float = 3.0
    #: candidate must reach this confidence to count as detected
    min_confidence: float = 0.5


DEFAULT_PARAMS = PupilParams()


def _clip01(v: float) -> float:
    return float(min(1.0, max(0.0, v)))


def darkest_point(gray: np.ndarray, p: PupilParams) -> tuple[int, int] | None:
    """Centre of the darkest search_window x search_window area, outside the border."""
    h, w = gray.shape
    b = p.ignore_border
    if h <= 2 * b + p.search_window or w <= 2 * b + p.search_window:
        return None
    means = cv2.boxFilter(gray, cv2.CV_32F, (p.search_window, p.search_window), normalize=True, borderType=cv2.BORDER_REPLICATE)
    inner = means[b : h - b, b : w - b]
    _, _, (mx, my), _ = cv2.minMaxLoc(inner)
    return int(mx + b), int(my + b)


def mask_outside_square(image: np.ndarray, center: tuple[int, int], size: int) -> tuple[np.ndarray, tuple[int, int, int, int]]:
    """Zeroes everything outside a size x size square around center (clipped).
    Returns the masked image and the square (x0, y0, x1, y1)."""
    x, y = center
    half = size // 2
    h, w = image.shape[:2]
    x0, y0 = max(0, x - half), max(0, y - half)
    x1, y1 = min(w, x + half), min(h, y + half)
    out = np.zeros_like(image)
    out[y0:y1, x0:x1] = image[y0:y1, x0:x1]
    return out, (x0, y0, x1, y1)


def _score_candidate(gray: np.ndarray, contour: np.ndarray, square: tuple[int, int, int, int], p: PupilParams) -> dict | None:
    area = float(cv2.contourArea(contour))
    if area < p.min_area or area > p.max_area or len(contour) < 5:
        return None
    _, _, bw, bh = cv2.boundingRect(contour)
    if bw == 0 or bh == 0 or max(bw / bh, bh / bw) > p.max_elongation:
        return None
    (cx, cy), (d1, d2), angle = cv2.fitEllipse(contour)
    major, minor = max(d1, d2), min(d1, d2)
    # OpenCV's angle rotates the FIRST axis (d1); report it for the major axis.
    major_angle = (angle if d1 >= d2 else angle + 90.0) % 180.0
    if minor <= 1 or not (math.isfinite(cx) and math.isfinite(cy)):
        return None
    h, w = gray.shape
    if not (0 <= cx < w and 0 <= cy < h):
        return None

    ellipse_area = math.pi * major * minor / 4.0
    fill = area / ellipse_area if ellipse_area > 0 else 0.0
    roundness = minor / major

    # Dark-vs-surround contrast: mean inside the ellipse vs a ring around it.
    inner = np.zeros(gray.shape, np.uint8)
    ring = np.zeros(gray.shape, np.uint8)
    box = ((cx, cy), (d1, d2), angle)
    cv2.ellipse(inner, box, 255, -1)
    cv2.ellipse(ring, ((cx, cy), (d1 * 1.8, d2 * 1.8), angle), 255, -1)
    cv2.ellipse(ring, ((cx, cy), (d1 * 1.25, d2 * 1.25), angle), 0, -1)
    if not inner.any() or not ring.any():
        return None
    mean_in = float(cv2.mean(gray, inner)[0])
    mean_ring = float(cv2.mean(gray, ring)[0])
    contrast = mean_ring - mean_in

    # Truncated by the search square or the frame edge → not a whole pupil.
    x0, y0, x1, y1 = square
    rx, ry, rw, rh = cv2.boundingRect(contour)
    touches = rx <= x0 + 1 or ry <= y0 + 1 or rx + rw >= x1 - 1 or ry + rh >= y1 - 1

    s_fill = _clip01((fill - 0.70) / 0.22)
    s_round = _clip01((roundness - 0.45) / 0.35)
    s_contrast = _clip01((contrast - 8.0) / 32.0)
    confidence = s_fill * s_round * s_contrast * (0.4 if touches else 1.0)
    return {
        "center": (float(cx), float(cy)),
        "axes": (float(major), float(minor)),
        "angle": float(major_angle),
        "area": area,
        "confidence": float(confidence),
        "metrics": {
            "fill": round(fill, 3),
            "roundness": round(roundness, 3),
            "contrast": round(contrast, 1),
            "truncated": bool(touches),
        },
    }


def detect_pupil(gray: np.ndarray, params: PupilParams = DEFAULT_PARAMS) -> dict:
    """Detects the pupil in one grayscale frame.

    Returns {detected, confidence, center:{x,y} (0..1 of the frame),
    ellipse:{cx,cy,major,minor,angle} (frame px; angle = degrees clockwise of
    the MAJOR axis from +x, image coordinates), frame:{width,height},
    metrics, elapsedMs}. `detected` is False when no candidate reaches
    params.min_confidence — a low-confidence guess is never reported as a pupil.
    """
    started = time.perf_counter()
    if gray.ndim != 2 or gray.dtype != np.uint8 or gray.size == 0:
        raise ValueError("expected a non-empty 2-D uint8 grayscale image")
    h0, w0 = gray.shape
    scale = WORK_WIDTH / w0
    work = gray if w0 == WORK_WIDTH else cv2.resize(gray, (WORK_WIDTH, max(1, round(h0 * scale))), interpolation=cv2.INTER_AREA)
    work = cv2.GaussianBlur(work, (5, 5), 0)

    best: dict | None = None
    threshold_used = None
    point = darkest_point(work, params)
    if point is not None:
        px, py = point
        half = params.search_window // 2
        window = work[max(0, py - half) : py + half, max(0, px - half) : px + half]
        anchor = float(np.percentile(window, params.anchor_percentile))
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        for offset in params.threshold_offsets:
            thr = min(254.0, anchor + offset)
            _, binary = cv2.threshold(work, thr, 255, cv2.THRESH_BINARY_INV)
            binary, square = mask_outside_square(binary, point, params.mask_size)
            binary = cv2.morphologyEx(binary, cv2.MORPH_OPEN, kernel)
            binary = cv2.morphologyEx(binary, cv2.MORPH_CLOSE, kernel, iterations=2)
            contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
            for contour in contours:
                cand = _score_candidate(work, contour, square, params)
                if cand and (best is None or cand["confidence"] > best["confidence"]):
                    best, threshold_used = cand, offset

    result: dict = {
        "detected": False,
        "confidence": 0.0,
        "center": None,
        "ellipse": None,
        "frame": {"width": int(w0), "height": int(h0)},
        "metrics": None,
    }
    if best is not None:
        inv = 1.0 / scale
        cx, cy = best["center"][0] * inv, best["center"][1] * inv
        result.update(
            confidence=round(best["confidence"], 3),
            detected=best["confidence"] >= params.min_confidence,
            center={"x": round(cx / w0, 4), "y": round(cy / h0, 4)},
            ellipse={
                "cx": round(cx, 1),
                "cy": round(cy, 1),
                "major": round(best["axes"][0] * inv, 1),
                "minor": round(best["axes"][1] * inv, 1),
                "angle": round(best["angle"], 1),
            },
            metrics={**best["metrics"], "thresholdOffset": threshold_used},
        )
    result["elapsedMs"] = round((time.perf_counter() - started) * 1000, 2)
    return result

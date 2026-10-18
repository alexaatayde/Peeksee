#!/usr/bin/env python3
"""PeekSee model evaluation — 5-fold cross-validation and held-out evaluation.

Reports accuracy, sensitivity, specificity, ROC-AUC, and the confusion
matrix for the INT8 ONNX model, using the EXACT preprocessing module the
device runs (sidecar/app/preprocess/pipeline.py).

Dataset: a CSV with the columns
    image_path,label
where `label` is one of normal|referral|inconclusive, plus one row per
exposure? No — one row per capture; when `image_2`/`image_3` columns exist
the triple-shot temporal average is used (matching the device pipeline).

Usage (from the repo root, with the sidecar venv active):
    python scripts/eval/cross_validate.py --csv data.csv --model sidecar/models/efficientnet/model_int8.onnx
    python scripts/eval/cross_validate.py --csv data.csv --model ... --held-out 0.2

Metrics printed per fold (CV) or once (held-out), plus a JSON report path.
"""

import argparse
import csv
import json
import sys
from pathlib import Path

import numpy as np
from sklearn.metrics import (
    accuracy_score,
    confusion_matrix,
    roc_auc_score,
)
from sklearn.model_selection import StratifiedKFold, train_test_split

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "sidecar" / "app"))

import cv2  # noqa: E402
import onnxruntime as ort  # noqa: E402
from preprocess.pipeline import preprocess  # noqa: E402

CLASSES = ["normal", "referral", "inconclusive"]
BINARY_CLASSES = ["normal", "referral"]


def load_rows(csv_path):
    rows = []
    with open(csv_path, newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            if not row.get("image_path"):
                continue
            label = row.get("label", "").strip().lower()
            if label not in CLASSES:
                raise ValueError(f"unknown label {label!r} in {csv_path}")
            rows.append((row["image_path"], row.get("image_2"), row.get("image_3"), label))
    return rows


def load_tensor(image_path, image_2, image_3):
    paths = [p for p in (image_path, image_2, image_3) if p]
    frames = [cv2.imread(str(p), cv2.IMREAD_COLOR) for p in paths]
    if any(f is None for f in frames):
        raise ValueError(f"unreadable image in {paths}")
    tensor, _ = preprocess(frames)
    return tensor


def predict(session, tensor, threshold):
    input_name = session.get_inputs()[0].name
    output_name = session.get_outputs()[0].name
    logits = session.run([output_name], {input_name: tensor})[0][0]
    probs = np.exp(logits - np.max(logits)) / np.exp(logits - np.max(logits)).sum()
    if len(probs) == 3:
        return CLASSES[int(np.argmax(probs))], probs
    top = float(probs.max())
    label = CLASSES[int(np.argmax(probs))] if top >= threshold else "inconclusive"
    return label, probs


def binary_metrics(y_true, y_pred_binary, y_score):
    return {
        "accuracy": float(accuracy_score(y_true, y_pred_binary)),
        "sensitivity": float(np.mean(np.asarray(y_pred_binary)[np.asarray(y_true) == 1] == 1)),
        "specificity": float(np.mean(np.asarray(y_pred_binary)[np.asarray(y_true) == 0] == 0)),
        "roc_auc": float(roc_auc_score(y_true, y_score)) if len(set(y_true)) > 1 else None,
    }


def evaluate(rows, model_path, threshold, seed):
    session = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    y_true, y_pred, y_bin_true, y_bin_pred, y_score = [], [], [], [], []
    for image_path, image_2, image_3, label in rows:
        tensor = load_tensor(image_path, image_2, image_3)
        predicted, probs = predict(session, tensor, threshold)
        y_true.append(label)
        y_pred.append(predicted)
        if label in BINARY_CLASSES and predicted in BINARY_CLASSES:
            y_bin_true.append(1 if label == "referral" else 0)
            y_bin_pred.append(1 if predicted == "referral" else 0)
            y_score.append(float(probs[1]) if len(probs) == 2 else float(probs[1]))
    metrics = binary_metrics(y_bin_true, y_bin_pred, y_score)
    metrics["confusion_matrix"] = confusion_matrix(
        y_true, y_pred, labels=CLASSES
    ).tolist()
    metrics["n"] = len(rows)
    return metrics


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--held-out", type=float, default=0.0, help="held-out fraction (e.g. 0.2)")
    parser.add_argument("--folds", type=int, default=5)
    parser.add_argument("--threshold", type=float, default=0.65)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--out", default="eval-report.json")
    args = parser.parse_args()

    rows = load_rows(args.csv)

    if args.held_out > 0:
        train, held = train_test_split(rows, test_size=args.held_out, random_state=args.seed, stratify=[r[3] for r in rows])
        report = {"mode": "held_out", "held_out_fraction": args.held_out, **evaluate(held, args.model, args.threshold, args.seed)}
    else:
        labels = [r[3] for r in rows]
        folds = []
        skf = StratifiedKFold(n_splits=args.folds, shuffle=True, random_state=args.seed)
        for fold, (_, test_idx) in enumerate(skf.split(rows, labels)):
            folds.append({"fold": fold + 1, **evaluate([rows[i] for i in test_idx], args.model, args.threshold, args.seed)})
        report = {"mode": "cv", "folds": args.folds, "per_fold": folds}
        report["mean"] = {
            key: float(np.mean([f[key] for f in folds]))
            for key in ("accuracy", "sensitivity", "specificity", "roc_auc")
        }

    print(json.dumps(report, indent=2))
    Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\nReport written to {args.out}")


if __name__ == "__main__":
    main()

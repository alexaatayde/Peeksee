#!/usr/bin/env python3
"""PeekSee concordance: device output vs ophthalmologist labels.

Compares a CSV of screenings (device classification) against the
ophthalmologist's labels and reports agreement (accuracy), sensitivity,
specificity, Cohen's kappa, and the confusion matrix.

Device CSV (one row per screened eye):
    screening_code,eye,classification      # classification: normal|referral|inconclusive

Ophthalmologist CSV:
    screening_code,eye,label               # same vocabulary (the reference)

Usage:
    python scripts/eval/concordance.py --device device.csv --expert expert.csv [--out concordance.json]
"""

import argparse
import csv
import json
from pathlib import Path

import numpy as np
from sklearn.metrics import accuracy_score, cohen_kappa_score, confusion_matrix

CLASSES = ["normal", "referral", "inconclusive"]


def load_keyed(csv_path):
    rows = {}
    with open(csv_path, newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            key = (row["screening_code"], row["eye"])
            label = row.get("classification") or row.get("label")
            rows[key] = label.strip().lower()
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", required=True)
    parser.add_argument("--expert", required=True)
    parser.add_argument("--out", default="concordance.json")
    args = parser.parse_args()

    device = load_keyed(args.device)
    expert = load_keyed(args.expert)
    common = sorted(set(device) & set(expert))
    if not common:
        raise SystemExit("no common (screening_code, eye) keys between the two files")

    y_device = [device[k] for k in common]
    y_expert = [expert[k] for k in common]

    binary_keys = [k for k in common if expert[k] in ("normal", "referral") and device[k] in ("normal", "referral")]
    y_bin_device = [1 if device[k] == "referral" else 0 for k in binary_keys]
    y_bin_expert = [1 if expert[k] == "referral" else 0 for k in binary_keys]

    report = {
        "pairs": len(common),
        "agreement": float(accuracy_score(y_device, y_expert)),
        "sensitivity": float(np.mean(np.asarray(y_bin_device)[np.asarray(y_bin_expert) == 1] == 1)) if binary_keys else None,
        "specificity": float(np.mean(np.asarray(y_bin_device)[np.asarray(y_bin_expert) == 0] == 0)) if binary_keys else None,
        "cohens_kappa": float(cohen_kappa_score(y_device, y_expert, labels=CLASSES)),
        "confusion_matrix": confusion_matrix(y_device, y_expert, labels=CLASSES).tolist(),
        "classes": CLASSES,
    }
    print(json.dumps(report, indent=2))
    Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\nReport written to {args.out}")


if __name__ == "__main__":
    main()

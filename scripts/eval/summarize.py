#!/usr/bin/env python3
"""Aggregates a PeekSee usability log (JSONL) — see usability-log-format.md.

    python scripts/eval/summarize.py usability.jsonl
"""

import json
import statistics
import sys

TARGET_SECONDS = 150


def load(path):
    rows = []
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def main():
    if len(sys.argv) != 2:
        raise SystemExit("usage: summarize.py usability.jsonl")
    rows = load(sys.argv[1])
    if not rows:
        raise SystemExit("no sessions in the log")

    times = [r["session_seconds"] for r in rows]
    first_time = [r["first_time_success"] for r in rows]
    retakes = [r.get("retakes", 0) for r in rows]
    step_totals = {}
    for row in rows:
        for step, seconds in row.get("steps", {}).items():
            step_totals.setdefault(step, []).append(seconds)

    print(f"Sessions observed:            {len(rows)}")
    print(f"Median session time:          {statistics.median(times):.0f}s")
    print(f"Mean session time:            {statistics.mean(times):.0f}s")
    print(f"Under {TARGET_SECONDS}s target:         {sum(1 for t in times if t <= TARGET_SECONDS)}/{len(times)} ({sum(1 for t in times if t <= TARGET_SECONDS) / len(times):.0%})")
    print(f"First-time success:           {sum(first_time)}/{len(rows)} ({sum(first_time) / len(rows):.0%})")
    print(f"Mean retakes per session:     {statistics.mean(retakes):.1f}")
    print("\nMean per-stage seconds:")
    for step, values in sorted(step_totals.items()):
        print(f"  {step:24s} {statistics.mean(values):6.1f}")


if __name__ == "__main__":
    main()

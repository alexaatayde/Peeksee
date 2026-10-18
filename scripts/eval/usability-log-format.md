# PeekSee usability log format (field testing)

One JSONL line per screening session, appended by the field observer or
extracted from the device. The `summarize.py` script aggregates it.

## Format (JSONL, one line per session)

```json
{
  "screening_code": "P001_20261006_1030",
  "operator_id": "HW-01",
  "site": "RHU-LIPA-01",
  "date": "2026-10-06",
  "first_time_success": true,
  "attempts": 1,
  "retakes": 0,
  "session_seconds": 96,
  "steps": {
    "patient_id_entry": 12,
    "preparation": 15,
    "alignment": 22,
    "capture": 9,
    "processing": 4,
    "report_print": 34
  },
  "notes": ""
}
```

Fields:

- `first_time_success` — the capture/analysis succeeded without a retake.
- `attempts` / `retakes` — capture attempts per session.
- `session_seconds` — total, compared against the 150 s target.
- `steps` — per-stage seconds (the device records these in
  `screenings.timings`; the field sheet transcribes them).
- `notes` — free text for failures/observations.

## Aggregating

`python scripts/eval/summarize.py usability.jsonl` prints:

- sessions observed, median/mean session time, share under the 150 s target
- first-time success rate, mean retakes
- mean per-stage seconds (patient ID entry → print)

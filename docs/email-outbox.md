# Email outbox (purpose-aware since migration 027)

Every email PeekSee sends is written to `email_outbox` first, then sent over
SMTP right away or later by the retry worker (`services/emailService.ts`).

## Purposes

| purpose | link token (`email_tokens.purpose`) | expires |
|---|---|---|
| `email_verification` | yes, `email_verification` | token TTL (`EMAIL_VERIFICATION_TTL_MINUTES`) |
| `email_change` | yes, `email_change` | token TTL (`EMAIL_VERIFICATION_TTL_MINUTES`) |
| `password_reset` | yes, `password_reset` | token TTL (`PASSWORD_RESET_TTL_MINUTES`) |
| `patient_invitation` | yes, `patient_invitation` (P6) | token TTL (`PATIENT_INVITATION_TTL_MINUTES`, 24 h) |
| `email_change_notice` | no | 7 days after queueing |
| `smtp_test` | no | 7 days after queueing |
| `unclassified` | pre-027 rows with an unknown subject only | never sent |

`send()` refuses an unknown purpose, a link purpose without its token hash and
expiry, and a token on a non-link purpose. Nothing is queued in those cases.

## Before every send, retry and re-queue

A link email is sent only while its token is live: present, unused, same
account, not expired. Verification mail also needs an unverified account, and
email-change mail needs the same pending address. Invitation mail needs a
non-revoked token, an account still without a password, at the same address,
with a live patient record (see `docs/patient-invitations.md`). Otherwise the row becomes:

- `expired`: the link or time ran out (never sent);
- `cancelled`: replaced by a newer email of the same purpose, token used or
  revoked, account already verified, change gone, or unclassified (never sent).

A new token supersedes only earlier mail of the same purpose for that account.

## Delivery

- `pending` → `sent` only when the SMTP server accepted the recipient.
- No network (DNS/connect): stays pending, no attempt used, retried every 2 minutes.
- Other errors: exponential backoff (1 min doubling to 60 min), at most 10
  attempts, then `failed`.
- A 5xx refusal of the recipient or message fails at once (`permanent:`) and
  is not re-armed on restart.
- On startup, the newest pending/failed row per account and purpose is
  re-armed, and checked again before sending.
- One send per row at a time; a row is re-read and re-checked immediately
  before the SMTP call.

Raw tokens exist only in the email body and the outbox row. Request logs
redact `token`/`code`-style query values and drop cookie/authorization
headers (`lib/logRedaction.ts`).

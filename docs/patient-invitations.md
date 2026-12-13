# Walk-in patient account invitations (P6)

A Secretary (or Admin / SuperAdmin, by the documented override) registers a
walk-in patient on **Register Patient**. With an email address and the
invitation box ticked, PeekSee:

1. checks for possible duplicates (same date of birth and the same name,
   ignoring case and spacing, or the same phone number by its last 10
   digits). Matches are shown for review; registering anyway needs an explicit
   "different person" and is audit-logged. Records are never merged;
2. refuses an email already used by any account (`ACCOUNT_EXISTS`) or another
   record, so nothing is created and nothing is sent;
3. creates the record (`registration_source = 'walk_in'`, `created_by` = the
   Secretary) and a patient account **without a password**
   (`users.password_hash = '!invited'`, status `pending`) in one transaction;
   the UNIQUE email indexes stop concurrent duplicates;
4. issues an invitation token (32 random bytes; only its SHA-256 hash is stored
   in `email_tokens`, purpose `patient_invitation`, `issued_by` = staff,
   24 h by default) and queues the email through the P5 outbox.

The registration stands even when SMTP is down: the email waits in the outbox.

## Activation

The email links to `/activate-account#token=…` (fragment: never in a request
line or Referer). The public page checks the link, and the patient chooses and
confirms their own password (the unit's password rules apply). Redemption is
one transaction: the token is marked used only if it is still unused and
unrevoked, and the account only if it still has no password. Of two racing
requests exactly one wins. Activation sets the password, verifies the email,
makes the account active, revokes every other outstanding invitation and
cancels their unsent emails. The patient then signs in to the Patient Portal.

The account stays **not identity-confirmed**: as with online sign-up, staff
link it at the screening after an ID check (link code), and only then are
released results visible.

## States the Secretary sees (patient record → Account Invitation)

- Account: not activated yet / activated / deactivated.
- Link: valid until …, expired, used, withdrawn or replaced.
- Email: queued, sent (accepted by the mail server, *not* "activated"),
  failed, or not sent (expired / cancelled).
- Actions: Send / Resend (earlier links stop working at once), Withdraw.

The token and its hash never appear in any staff response, log or audit entry.

## Guards

- Capability `patients.invite` (Secretary, Admin, SuperAdmin). Doctor and
  unassigned Health Workers get 403 on every invitation endpoint.
- Staff invitation sends: `PATIENT_INVITE_RATE_LIMIT_MAX` per staff account per
  15 minutes. Public check/accept: the per-IP password-recovery limit.
- An account awaiting activation cannot be activated any other way: the public
  verification resend and password reset answer generically and send nothing,
  the Admin "mark email verified" override is refused (`NOT_ACTIVATED`), and
  re-addressing it revokes the old links and sends a new invitation instead of
  a verification email.
- The outbox re-checks before every send: a revoked/used/expired token, an
  activated, deactivated or re-addressed account, or a deleted record cancels
  the email.

Error codes on the public endpoints: `INVALID_TOKEN`, `TOKEN_EXPIRED`,
`TOKEN_USED`, `TOKEN_REVOKED`. None reveals an email address or patient.

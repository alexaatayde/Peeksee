-- 010_patient_accounts_active.sql — patient sign-in no longer waits for email
-- verification (an offline unit may be unable to send the link). New patient
-- accounts are created 'active'; this activates existing ones that were only
-- waiting on the email link. email_verified itself is unchanged: it still
-- records whether the address was confirmed. Disabled accounts stay disabled.
UPDATE users
SET status = 'active', updated_at = datetime('now')
WHERE role = 'patient' AND status = 'pending';

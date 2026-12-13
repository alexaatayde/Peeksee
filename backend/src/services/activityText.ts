/**
 * Plain-language audit entries for the SuperAdmin portal: "Released
 * screening" + target "PK01-P0014", "Deactivated user" + "lbautista".
 * Used by the Dashboard's recent activity and the Activity Logs table.
 */

export const ACTION_LABELS: Record<string, string> = {
  'patient.created': 'Patient Registered',
  'patient.updated': 'Patient Updated',
  'patient.verified': 'Patient Verified',
  'patient.deleted': 'Patient Archived',
  'screening.started': 'Diagnostic Eye Scan',
  'screening.completed': 'Screening Completed',
  'screening.released': 'Results Released',
  'patient.account_linked': 'Account Linked',
  'patient.email_reassigned': 'Email Reassigned',
  'screening.cancelled': 'Screening Cancelled',
  'ai.inference_completed': 'AI Inference',
  'report.generated': 'Screening Report Generated',
  'report.exported': 'Report Exported',
  'report.printed': 'Report Printed',
  'auth.login': 'Sign In',
  'auth.login_failed': 'Sign In Failed',
  'auth.portal_denied': 'Portal Access Denied',
  'user.created': 'User Created',
  'user.approved': 'User Approved',
  'user.rejected': 'User Rejected',
  'user.updated': 'User Updated',
  'user.deleted': 'User Deleted',
  'user.password_reset': 'Password Reset',
  'auth.password_reset_requested': 'Password Reset Requested',
  'auth.password_reset_completed': 'Password Reset by Patient',
  'settings.email_change_requested': 'Email Change Requested',
  'settings.email_changed': 'Email Changed (Verified)',
  'settings.email_change_cancelled': 'Email Change Cancelled',
  'facility.created': 'Facility Created',
  'facility.updated': 'Facility Updated',
  'session.revoked': 'Session Ended',
  'sessions.revoked_others': 'Sessions Ended',
  // Health Worker activity (audit M6): actions already recorded by the backend.
  'auth.logout': 'Sign Out',
  'patient.created_offline': 'Patient Registered (Offline)',
  'patient.updated_offline': 'Patient Updated (Offline)',
  'patient.sync_conflict': 'Offline Edit Conflict',
  'patient.record_viewed': 'Patient Record Viewed',
  'sync.write_discarded': 'Offline Change Discarded',
  'sync.queue_purged': 'Offline Changes Removed',
  'screening.image_captured': 'Image Captured',
  'report.regenerated': 'Screening Report Regenerated',
  'report.print_failed': 'Report Print Failed',
  'consent.recorded': 'Consent Recorded',
  'consent.withdrawn': 'Consent Withdrawn',
  'appointment.booked': 'Appointment Booked',
  'appointment.updated': 'Appointment Updated',
  'appointment.rescheduled': 'Appointment Rescheduled',
  'appointment.cancelled': 'Appointment Cancelled',
  'appointment.no_show_corrected': 'No-Show Corrected',
  'settings.profile_updated': 'Profile Updated',
  'settings.password_changed': 'Password Changed',
  'settings.session_revoked': 'Device Signed Out',
  'settings.sessions_revoked': 'Other Devices Signed Out',
};

/**
 * My Activity (audit M6): a Health Worker's own recorded actions, grouped.
 * Each action belongs to one category; anything not listed is "other".
 */
export const MY_ACTIVITY_CATEGORIES: Record<string, { label: string; actions: string[] }> = {
  patients: {
    label: 'Patients',
    actions: ['patient.created', 'patient.updated', 'patient.verified', 'patient.deleted', 'patient.record_viewed'],
  },
  screenings: {
    label: 'Screenings',
    actions: ['screening.started', 'screening.image_captured', 'ai.inference_completed', 'screening.completed', 'screening.cancelled'],
  },
  results: {
    label: 'Results & reports',
    actions: ['screening.released', 'report.generated', 'report.regenerated', 'report.exported', 'report.printed', 'report.print_failed'],
  },
  consent: { label: 'Consent', actions: ['consent.recorded', 'consent.withdrawn'] },
  accounts: { label: 'Account linking', actions: ['patient.account_linked', 'patient.email_reassigned'] },
  appointments: {
    label: 'Appointments',
    actions: ['appointment.booked', 'appointment.updated', 'appointment.rescheduled', 'appointment.cancelled', 'appointment.no_show_corrected'],
  },
  sync: {
    label: 'Offline sync',
    actions: ['patient.created_offline', 'patient.updated_offline', 'patient.sync_conflict', 'sync.write_discarded', 'sync.queue_purged'],
  },
  sign_in: {
    label: 'Sign-in & settings',
    actions: [
      'auth.login',
      'auth.logout',
      'settings.profile_updated',
      'settings.password_changed',
      'settings.session_revoked',
      'settings.sessions_revoked',
    ],
  },
};

export function myActivityCategoryOf(action: string): string {
  for (const [key, c] of Object.entries(MY_ACTIVITY_CATEGORIES)) if (c.actions.includes(action)) return key;
  return 'other';
}

/** Outcome shown next to an entry, only where the action itself records one. */
export function activityOutcome(action: string): 'failed' | 'conflict' | 'cancelled' | 'withdrawn' | 'discarded' | null {
  switch (action) {
    case 'report.print_failed':
      return 'failed';
    case 'patient.sync_conflict':
      return 'conflict';
    case 'screening.cancelled':
    case 'appointment.cancelled':
      return 'cancelled';
    case 'consent.withdrawn':
      return 'withdrawn';
    case 'sync.write_discarded':
    case 'sync.queue_purged':
      return 'discarded';
    default:
      return null;
  }
}

/** Activity Logs "Action" filter → audit actions. */
export const ACTION_CATEGORIES: Record<string, string[]> = {
  auth: ['auth.login', 'auth.logout', 'auth.login_failed'],
  patient_registered: ['patient.created'],
  screening_released: ['screening.released'],
  report_printed: ['report.printed'],
  user_changed: ['user.created', 'user.approved', 'user.rejected', 'user.updated', 'user.deleted'],
  password_reset: ['user.password_reset', 'auth.password_reset_requested', 'auth.password_reset_completed'],
};

export interface ActivitySource {
  action: string;
  details: string | null;
  /** Patient display ID the entry concerns, if any. */
  patient_code: string | null;
  /** Email of the user the entry concerns (entity_type = 'user'), if any. */
  target_email: string | null;
  /** Facility code the entry concerns (entity_type = 'facility'), if any. */
  target_facility?: string | null;
}

export interface ActivityText {
  action: string;
  target: string | null;
}

function parseDetails(raw: string | null): Record<string, unknown> {
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function describeActivity(row: ActivitySource): ActivityText {
  const details = parseDetails(row.details);
  const patient = row.patient_code ?? null;
  const user = row.target_email ? row.target_email.split('@')[0] : null;
  const facility = row.target_facility ?? null;
  const t = (action: string, target: string | null): ActivityText => ({ action, target });
  switch (row.action) {
    case 'auth.login':
      return t('Logged in', null);
    case 'auth.logout':
      return t('Logged out', null);
    case 'auth.login_failed':
      return t('Failed sign-in', null);
    case 'screening.released':
      return t('Released screening', patient);
    case 'screening.started':
      return t('Started screening', patient);
    case 'screening.completed':
      return t('Completed screening', patient);
    case 'patient.created':
      return t('Registered patient', patient);
    case 'patient.verified':
      return t('Verified patient', patient);
    case 'report.printed':
      return t('Printed report', patient);
    case 'report.generated':
      return t('Generated report', patient);
    case 'user.created':
      return t('Created user', user);
    case 'user.approved':
      return t('Approved user', user);
    case 'user.rejected':
      return t('Rejected user', user);
    case 'user.password_reset':
      return t('Reset password', user);
    case 'user.deleted': {
      // The account row is gone and no name or email is kept: show the role.
      const roles: Record<string, string> = {
        superadmin: 'SuperAdmin account',
        admin: 'Admin account',
        healthworker: 'Health Worker account',
        patient: 'Patient account',
      };
      // Entries written before 2026-11-06 carried the email.
      const email = typeof details.email === 'string' ? details.email.split('@')[0] : null;
      return t('Deleted user', email ?? roles[String(details.role)] ?? null);
    }
    case 'user.updated':
      if (details.status === 'disabled') return t('Deactivated user', user);
      if (details.status === 'active') return t('Reactivated user', user);
      return t('Updated user', user);
    case 'facility.created':
      return t('Added facility', facility);
    case 'facility.updated':
      if (details.status === 'inactive') return t('Deactivated facility', facility);
      if (details.status === 'active') return t('Reactivated facility', facility);
      return t('Updated facility', facility);
    case 'session.revoked':
      return t('Ended session', user);
    case 'sessions.revoked_others':
      return t('Ended all other sessions', null);
    case 'patient.updated':
      return t('Updated patient', patient);
    case 'patient.created_offline':
      return t('Registered patient offline', patient);
    case 'patient.updated_offline':
      return t('Synced offline edit to patient', patient);
    case 'patient.sync_conflict':
      return t('Offline edit conflicted with a newer record', patient);
    case 'patient.record_viewed':
      return t('Viewed patient record', patient);
    case 'patient.account_linked':
      return t('Linked online account to patient', patient);
    case 'sync.write_discarded':
      return t('Discarded an offline change', patient);
    case 'sync.queue_purged':
      return t('Removed offline changes that could not be opened', null);
    case 'screening.cancelled':
      return t('Cancelled screening', patient);
    case 'screening.image_captured':
      return t('Captured eye image', patient);
    case 'ai.inference_completed':
      return t('Ran AI analysis', patient);
    case 'report.regenerated':
      return t('Regenerated report', patient);
    case 'report.exported':
      return t('Downloaded report', patient);
    case 'report.print_failed':
      return t('Report print failed', patient);
    case 'consent.recorded':
    case 'consent.withdrawn': {
      const kind = details.type === 'research' ? 'research' : details.type === 'care' ? 'care' : null;
      const verb = row.action === 'consent.withdrawn' || details.decision === 'withdrawn' ? 'Recorded withdrawal of' : details.decision === 'declined' ? 'Recorded refusal of' : 'Recorded';
      return t(`${verb} ${kind ? `${kind} ` : ''}consent`, patient);
    }
    case 'appointment.booked':
      return t('Booked appointment', patient);
    case 'appointment.updated':
      return t(details.to === 'no_show' ? 'Marked appointment No-Show' : 'Updated appointment', patient);
    case 'appointment.rescheduled':
      return t('Rescheduled appointment', patient);
    case 'appointment.cancelled':
      return t('Cancelled appointment', patient);
    case 'appointment.no_show_corrected':
      return t('Corrected a No-Show appointment', patient);
    case 'settings.profile_updated':
      return t('Updated own profile', null);
    case 'settings.password_changed':
      return t('Changed own password', null);
    case 'settings.session_revoked':
      return t('Signed out one of own devices', null);
    case 'settings.sessions_revoked':
      return t('Signed out own other devices', null);
    default:
      return t(ACTION_LABELS[row.action] ?? row.action, patient ?? user ?? facility);
  }
}

/** One-line form for the Dashboard: "Released screening PK01-P0014". */
export function summarizeActivity(row: ActivitySource): string {
  const { action, target } = describeActivity(row);
  if (!target) return action;
  // "Reset password" reads better with "for".
  return row.action === 'user.password_reset' ? `Reset password for ${target}` : `${action} ${target}`;
}

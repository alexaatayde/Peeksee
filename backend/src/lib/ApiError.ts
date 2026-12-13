/** Application error carrying an HTTP status and a machine-readable code.
 *  Message is safe to show to clients; never put stack traces or secrets here. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  unauthorized: () => new ApiError(401, 'UNAUTHORIZED', 'Authentication required'),
  forbidden: (msg = 'You do not have permission to perform this action') =>
    new ApiError(403, 'FORBIDDEN', msg),
  roleNotAssigned: () =>
    new ApiError(
      403,
      'ROLE_NOT_ASSIGNED',
      'Your clinic role has not been assigned yet. Ask a SuperAdmin to assign it before using the clinic portal.',
    ),
  notFound: (what: string) => new ApiError(404, 'NOT_FOUND', `${what} not found`),
  conflict: (msg: string) => new ApiError(409, 'CONFLICT', msg),
  invalidCredentials: () => new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password'),
  pendingApproval: () =>
    new ApiError(403, 'PENDING_APPROVAL', 'Account is pending approval and cannot sign in yet'),
  disabledAccount: () => new ApiError(403, 'ACCOUNT_DISABLED', 'Account is disabled'),
  /** Wrong portal for the account type (sign-in / sign-up / route groups). */
  portalMismatch: () =>
    new ApiError(
      403,
      'PORTAL_MISMATCH',
      'This account is not authorized to access this portal. Please use the correct portal for your account type.',
    ),
};

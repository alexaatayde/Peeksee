import jwt from 'jsonwebtoken';

/** Portal keys — one per Stitch portal. Derived from the role at sign-in,
 *  never taken from the request body. */
export const PORTALS = ['admin', 'healthworker', 'patient'] as const;
export type Portal = (typeof PORTALS)[number];

/** Which stored DB roles may use each portal. */
export const PORTAL_ROLES: Record<Portal, string[]> = {
  admin: ['superadmin', 'admin'],
  healthworker: ['healthworker'],
  patient: ['patient'],
};

/** The portal an account belongs to (single mapping, used for legacy paths). */
export function roleToPortal(role: string): Portal | null {
  for (const portal of PORTALS) {
    if (PORTAL_ROLES[portal].includes(role)) return portal;
  }
  return null;
}

export interface TokenPayload {
  sub: number;
  role: string;
  /** Portal that issued the session; route groups reject foreign portals. */
  portal: Portal;
  /** Session id — links the token to the sessions table (device list/revoke). */
  jti: string;
}

export function signToken(payload: TokenPayload, secret: string, expiresInMinutes: number): string {
  // `jti` travels in the payload itself (jsonwebtoken rejects a jwtid
  // option when the payload already has a jti property).
  return jwt.sign(payload, secret, { expiresIn: `${expiresInMinutes}m` });
}

export function verifyToken(token: string, secret: string): TokenPayload | null {
  try {
    const decoded = jwt.verify(token, secret);
    if (typeof decoded === 'string' || typeof decoded.sub !== 'number') return null;
    // Fail closed: sessions without a portal claim (pre-hardening tokens) are invalid.
    if (typeof decoded.portal !== 'string' || !PORTALS.includes(decoded.portal as Portal)) return null;
    return {
      sub: decoded.sub,
      role: String(decoded.role ?? ''),
      portal: decoded.portal as Portal,
      jti: typeof decoded.jti === 'string' ? decoded.jti : '',
    };
  } catch {
    return null;
  }
}

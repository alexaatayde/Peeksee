import jwt from 'jsonwebtoken';

export interface TokenPayload {
  sub: number;
  role: string;
}

export function signToken(payload: TokenPayload, secret: string, expiresInMinutes: number): string {
  return jwt.sign(payload, secret, { expiresIn: `${expiresInMinutes}m` });
}

export function verifyToken(token: string, secret: string): TokenPayload | null {
  try {
    const decoded = jwt.verify(token, secret);
    if (typeof decoded === 'string' || typeof decoded.sub !== 'number') return null;
    return { sub: decoded.sub, role: String(decoded.role ?? '') };
  } catch {
    return null;
  }
}

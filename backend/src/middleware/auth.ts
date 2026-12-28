import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { requireSecret } from '../lib/requireSecret';

const JWT_SECRET = requireSecret('JWT_SECRET', 'ghc_dev_secret');

export interface JwtPayload {
  userId: string;
  nickname: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '30d' });
}

export function verifyToken(token: string): JwtPayload {
  const payload = jwt.verify(token, JWT_SECRET) as JwtPayload & { kind?: string };
  // Purpose-bound tokens (live upload) are signed with the same secret but are not logins.
  if (payload.kind) throw new Error('Not a login token');
  return payload;
}

export function signLiveUploadToken(slug: string): string {
  return jwt.sign({ kind: 'live-upload', slug }, JWT_SECRET, { expiresIn: '12h' });
}

/** Throws unless the token is a live-upload token; returns the room it may upload to. */
export function verifyLiveUploadToken(token: string): string {
  const payload = jwt.verify(token, JWT_SECRET) as { kind?: string; slug?: string };
  if (payload.kind !== 'live-upload' || !payload.slug) throw new Error('Not a live upload token');
  return payload.slug;
}

export function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }

  try {
    req.user = verifyToken(header.slice(7));
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

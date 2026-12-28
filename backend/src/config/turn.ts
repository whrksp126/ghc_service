import crypto from 'crypto';
import { requireSecret } from '../lib/requireSecret';

const TURN_SECRET = requireSecret('TURN_SECRET', 'ghc_turn_secret');
const TURN_SERVER = process.env.TURN_SERVER || 'turn:ghc-turn.ghmate.com:3478';
// Same coturn port over TCP. A bare `turn:` URL means UDP only, so on networks that block UDP this is
// the only working fallback (LiveKit's own 7881/tcp isn't forwarded by the router).
const TURN_TCP_SERVER = process.env.TURN_TCP_SERVER || `${TURN_SERVER}?transport=tcp`;
// Opt-in: coturn has no certificate, so nothing listens on 5349 unless TLS is set up.
const TURNS_SERVER = process.env.TURNS_SERVER;
const STUN_SERVER = process.env.STUN_SERVER || 'stun:stun.l.google.com:19302';

export function generateTurnCredentials(userId: string) {
  const ttl = 86400; // 24 hours
  const timestamp = Math.floor(Date.now() / 1000) + ttl;
  const username = `${timestamp}:${userId}`;
  const hmac = crypto.createHmac('sha1', TURN_SECRET);
  hmac.update(username);
  const credential = hmac.digest('base64');

  return {
    iceServers: [
      { urls: STUN_SERVER },
      {
        urls: [TURN_SERVER, TURN_TCP_SERVER, ...(TURNS_SERVER ? [TURNS_SERVER] : [])],
        username,
        credential,
      },
    ],
    iceTransportPolicy: 'all' as const,
  };
}

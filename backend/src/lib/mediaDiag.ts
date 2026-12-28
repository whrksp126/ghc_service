// Client media diagnostics → one log line per report (`docker logs ghc_api_prod | grep media-diag`).
// Values come from clients, so only known fields pass, with bounded sizes and no control characters.
const NUMBERS = [
  'rttMs', 'upKbps', 'downKbps', 'upAvailKbps', 'upLossPct', 'downLossPct', 'freezeMs', 'audioConcealPct',
  'liveOffsetMs', 'liveBufferS', 'liveWaiting', 'liveHeight',
] as const;
const STRINGS = ['verdict', 'path', 'net', 'limit'] as const;
const MAX_EVENTS = 20;

function clean(value: string, max: number): string {
  return value.replace(/[^\x20-\x7e]/g, '').slice(0, max);
}

export function sanitizeMediaDiag(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object') return null;
  const src = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of STRINGS) if (typeof src[key] === 'string') out[key] = clean(src[key] as string, 40);
  for (const key of NUMBERS) if (Number.isFinite(src[key])) out[key] = src[key];
  if (src.hidden === true) out.hidden = true;
  if (Array.isArray(src.events) && src.events.length) {
    out.events = src.events.slice(0, MAX_EVENTS).filter((e) => typeof e === 'string').map((e) => clean(e, 60));
  }
  return out.verdict ? out : null;
}

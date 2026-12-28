/**
 * Buffered live: the broadcaster uploads 2s segments, the server keeps them on disk and decides where
 * the whole room is playing. Nothing is transcoded. Times are "media time": ms since the first segment.
 */
import fs from 'fs';
import path from 'path';

export const LIVE_VARIANTS = ['high', 'mid', 'low'] as const;
export type Variant = (typeof LIVE_VARIANTS)[number];

const env = (name: string, fallback: number) => Number(process.env[name]) || fallback;
const START_BUFFER_MS = env('LIVE_START_BUFFER_MS', 16000);
const REFILL_MS = env('LIVE_REFILL_MS', 8000);
const MIN_BUFFER_MS = env('LIVE_MIN_BUFFER_MS', 2000);
const IDLE_END_MS = env('LIVE_IDLE_END_MS', 5 * 60_000);
const KEEP_BEHIND_MS = env('LIVE_KEEP_BEHIND_MS', 30_000);
const HEARTBEAT_MS = 5000;
const NEED_LOW_MS = 30_000;
const SEGMENT_DIR = process.env.LIVE_SEGMENT_DIR || '/tmp/ghc-live';

interface Segment {
  seq: number;
  startMs: number;
  durMs: number;
  disc: boolean;
  main: Variant;
  hasLow: boolean;
}

interface Live {
  slug: string;
  liveId: string;
  title: string;
  segments: Segment[];
  endMs: number;
  state: 'buffering' | 'playing';
  started: boolean;
  posMs: number;
  posAt: number;
  needLowUntil: number;
  lastPutAt: number;
  lastSentAt: number;
  lastSeq: number;
  pendingLow: Set<number>;
  droppedCount: number;
  droppedDisc: number;
}

export type Playout =
  | { liveId: string; title: string; state: 'buffering' | 'playing'; posMs: number; posAt: number; serverNow: number; masterUrl: string }
  | { liveId: null };

const lives = new Map<string, Live>(); // by room slug
// Stopped or replaced lives: a late upload must not bring one back. Idle expiry is not recorded, so
// a broadcaster coming back from a long outage starts the live again.
const endedIds = new Set<string>();

let broadcast: (slug: string, playout: Playout) => void = () => {};

export function initLiveStream(send: (slug: string, playout: Playout) => void): void {
  broadcast = send;
  fs.rmSync(SEGMENT_DIR, { recursive: true, force: true });
  fs.mkdirSync(SEGMENT_DIR, { recursive: true });
  setInterval(tick, 500).unref();
}

export const segmentPath = (liveId: string, seq: number, variant: Variant) =>
  path.join(SEGMENT_DIR, liveId, `${seq}-${variant}.ts`);

export const uploadTempPath = (name: string) => path.join(SEGMENT_DIR, `${name}.part`);

const position = (live: Live, now: number) =>
  live.state === 'playing' ? Math.min(live.endMs, live.posMs + (now - live.posAt)) : live.posMs;

export function playoutOf(slug: string): Playout {
  const live = lives.get(slug);
  if (!live) return { liveId: null };
  return {
    liveId: live.liveId,
    title: live.title,
    state: live.state,
    posMs: Math.round(live.posMs),
    posAt: live.posAt,
    serverNow: Date.now(),
    masterUrl: `/api/live/${slug}/${live.liveId}/master.m3u8`,
  };
}

function send(live: Live): void {
  live.lastSentAt = Date.now();
  broadcast(live.slug, playoutOf(live.slug));
}

function setState(live: Live, state: Live['state'], posMs: number): void {
  live.state = state;
  live.posMs = posMs;
  live.posAt = Date.now();
  send(live);
}

function tick(): void {
  const now = Date.now();
  for (const live of lives.values()) {
    if (now - live.lastPutAt > IDLE_END_MS) {
      remove(live);
      continue;
    }
    const pos = position(live, now);
    const ahead = live.endMs - pos;
    if (live.state === 'playing' && ahead < MIN_BUFFER_MS) setState(live, 'buffering', pos);
    else if (live.state === 'buffering' && ahead >= (live.started ? REFILL_MS : START_BUFFER_MS)) {
      live.started = true;
      setState(live, 'playing', pos);
    } else if (now - live.lastSentAt >= HEARTBEAT_MS) send(live);
    prune(live, pos);
  }
}

function prune(live: Live, pos: number): void {
  while (live.segments.length) {
    const s = live.segments[0];
    if (s.startMs + s.durMs >= pos - KEEP_BEHIND_MS) return;
    live.segments.shift();
    live.droppedCount++;
    if (s.disc) live.droppedDisc++;
    for (const v of LIVE_VARIANTS) fs.rm(segmentPath(live.liveId, s.seq, v), { force: true }, () => {});
  }
}

function remove(live: Live): void {
  lives.delete(live.slug);
  fs.rm(path.join(SEGMENT_DIR, live.liveId), { recursive: true, force: true }, () => {});
  broadcast(live.slug, { liveId: null });
  console.log(`[live] ended ${live.slug} ${live.liveId.slice(0, 8)}`);
}

export function endLive(slug: string, liveId?: string): void {
  if (liveId) endedIds.add(liveId);
  const live = lives.get(slug);
  if (!live || (liveId && live.liveId !== liveId)) return;
  endedIds.add(live.liveId);
  remove(live);
}

export const isEnded = (liveId: string) => endedIds.has(liveId);

export function getLive(slug: string, liveId: string): Live | undefined {
  const live = lives.get(slug);
  return live?.liveId === liveId ? live : undefined;
}

export function countOtherSegmentLives(slug: string): number {
  return lives.size - (lives.has(slug) ? 1 : 0);
}

/** Take a fully received segment file into the live. */
export function addSegment(opts: {
  slug: string; liveId: string; title: string; seq: number; variant: Variant;
  durMs: number; disc: boolean; extra: boolean; tempPath: string;
}): { needLow: boolean } {
  const { slug, liveId, seq, variant } = opts;
  let live = lives.get(slug);
  if (live?.liveId !== liveId) {
    if (live) endLive(slug);
    const now = Date.now();
    live = {
      slug, liveId, title: opts.title, segments: [], endMs: 0, state: 'buffering', started: false,
      posMs: 0, posAt: now, needLowUntil: 0, lastPutAt: now, lastSentAt: 0, lastSeq: -1,
      pendingLow: new Set(), droppedCount: 0, droppedDisc: 0,
    };
    lives.set(slug, live);
    console.log(`[live] started ${slug} ${liveId.slice(0, 8)}`);
    send(live);
  }
  live.lastPutAt = Date.now();
  if (opts.title) live.title = opts.title;
  const answer = () => ({ needLow: Date.now() < live!.needLowUntil });

  if (seq <= live.lastSeq) {
    fs.rmSync(opts.tempPath, { force: true });
    return answer();
  }
  fs.mkdirSync(path.join(SEGMENT_DIR, liveId), { recursive: true });
  fs.renameSync(opts.tempPath, segmentPath(liveId, seq, variant));

  // A `low` copy sent ahead of its main variant is only stored; the main variant lists the segment.
  if (opts.extra) {
    live.pendingLow.add(seq);
    return answer();
  }

  const prev = live.segments.at(-1);
  const hasLow = variant !== 'low' && live.pendingLow.has(seq);
  // Both playlists carry the same discontinuities (hls.js matches levels by discontinuity number),
  // so mark one wherever either playlist changes variant.
  const disc = opts.disc || (!!prev && (prev.main !== variant || (prev.hasLow ? 'low' : prev.main) !== (hasLow ? 'low' : variant)));
  live.segments.push({ seq, startMs: live.endMs, durMs: opts.durMs, disc, main: variant, hasLow });
  live.endMs += opts.durMs;
  live.lastSeq = seq;
  live.pendingLow.clear();
  return answer();
}

export function resync(slug: string): void {
  const live = lives.get(slug);
  if (!live) return;
  setState(live, live.state, Math.max(position(live, Date.now()), live.endMs - START_BUFFER_MS));
}

export function masterPlaylist(): string {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    // Without a RESOLUTION hls.js sorts this level below `low` and would never pick it.
    '#EXT-X-STREAM-INF:BANDWIDTH=4400000,RESOLUTION=1920x1080',
    'main.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1280x720',
    'low.m3u8',
    '',
  ].join('\n');
}

export function mediaPlaylist(live: Live, low: boolean): string {
  if (low) live.needLowUntil = Date.now() + NEED_LOW_MS;
  const target = Math.max(3, ...live.segments.map((s) => Math.ceil(s.durMs / 1000)));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-MEDIA-SEQUENCE:${live.droppedCount}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${live.droppedDisc}`,
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];
  for (const s of live.segments) {
    if (s.disc) lines.push('#EXT-X-DISCONTINUITY');
    lines.push(
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(s.startMs).toISOString()}`,
      `#EXTINF:${(s.durMs / 1000).toFixed(3)},`,
      `${s.seq}/${low && s.hasLow ? 'low' : s.main}.ts`,
    );
  }
  return lines.join('\n') + '\n';
}

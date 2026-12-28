// Buffered live playback: builds the 720p/1080p master playlist over MediaMTX's per-quality outputs.
//
// MediaMTX only serves a media playlist to the session it created, and only from the address that
// asked for it. Its index.m3u8 hands that session out in the URL when the client has no cookies. So
// we fetch it per viewer, through the same public proxy the viewer uses (same address as seen by
// MediaMTX), and pass the session URLs on.
const HLS_BASE = (process.env.HLS_PUBLIC_BASE_URL || 'https://ghc-api.ghmate.com/hls').replace(/\/$/, '');

/** The player sits 12s behind live (FeedCard liveSyncDuration); before that much exists it would stall. */
const MIN_BUFFER_SEC = 12;
const TIMEOUT_MS = 4000;

const QUALITIES = [
  { path: 'abr720', info: 'BANDWIDTH=2000000,AVERAGE-BANDWIDTH=1900000,RESOLUTION=1280x720,FRAME-RATE=30.000,CODECS="avc1.64001f,mp4a.40.2"' },
  { path: 'abr1080', info: 'BANDWIDTH=4800000,AVERAGE-BANDWIDTH=4660000,RESOLUTION=1920x1080,FRAME-RATE=30.000,CODECS="avc1.640028,mp4a.40.2"' },
];

async function fetchText(url: string): Promise<string | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  return res.ok ? res.text() : null;
}

/** Session URL of one quality's media playlist, or null while it can't be played with a full buffer. */
async function resolveMediaPlaylist(path: string, key: string): Promise<string | null> {
  const base = `${HLS_BASE}/${path}/${encodeURIComponent(key)}`;
  // cookieCheck=1 marks "the cookie test already ran": without a cookie the answer uses ?session=.
  const index = await fetchText(`${base}/index.m3u8?cookieCheck=1`);
  const media = index?.split('\n').find((line) => line && !line.startsWith('#'));
  if (!media) return null;
  const url = `${base}/${media}`;
  const playlist = await fetchText(url);
  let seconds = 0;
  for (const m of playlist?.matchAll(/#EXTINF:([\d.]+)/g) ?? []) seconds += Number(m[1]);
  return seconds >= MIN_BUFFER_SEC ? url : null;
}

/** null = no such live, or not buffered enough yet. */
export async function buildLiveMasterPlaylist(key: string): Promise<string | null> {
  try {
    const urls = await Promise.all(QUALITIES.map((q) => resolveMediaPlaylist(q.path, key)));
    if (urls.some((u) => !u)) return null;
    return ['#EXTM3U', '#EXT-X-VERSION:3',
      ...QUALITIES.flatMap((q, i) => [`#EXT-X-STREAM-INF:${q.info}`, urls[i]!]), ''].join('\n');
  } catch {
    return null;
  }
}

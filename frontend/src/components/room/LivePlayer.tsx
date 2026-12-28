import { useEffect, useRef, useState, type RefObject } from 'react';
import Hls, { type LevelDetails } from 'hls.js';
import { liveProbe, targetMs, useLivePlayout } from '../../lib/livePlayout';
import { playTracked, registerAudioEl } from '../../lib/audioUnlock';
import { useUIStore } from '../../stores/uiStore';

export interface LiveSourceRef {
  liveId: string;
  url: string;
}

export type LiveViewState = 'preparing' | 'buffering' | 'playing';

const SYNC_MS = 1000;
const STALLED_SEEK_MS = 5000;

/** Position on the media element's timeline that shows media time `ms`. */
function timelinePosition(details: LevelDetails, ms: number): number | null {
  const frags = details.fragments;
  if (!frags.length) return null;
  const frag = frags.find((f) => ms < (f.programDateTime ?? 0) + f.duration * 1000) ?? frags[frags.length - 1];
  const into = (ms - (frag.programDateTime ?? 0)) / 1000;
  return frag.start + Math.min(frag.duration, Math.max(0, into));
}

/**
 * Plays the room's buffered live into `videoRef` and keeps it at the position the server dictates.
 * `probe` marks the instance whose numbers diagnostics report.
 */
export function useLivePlayer(
  videoRef: RefObject<HTMLVideoElement>,
  live: LiveSourceRef | undefined,
  probe: boolean,
): LiveViewState {
  const [view, setView] = useState<LiveViewState>('preparing');
  const [generation, setGeneration] = useState(0);
  // Nothing to load until the server has enough buffered to start.
  const ready = useLivePlayout((s) => s.playout?.state === 'playing' || (s.playout?.posMs ?? 0) > 0);
  const url = live?.url;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !url) return;
    setView('preparing');
    if (!ready) return;

    let hls: Hls | null = null;
    let lastSeekAt = 0;
    let lastPosMs = 0;
    let lastRecoveryAt = 0;
    let waiting = 0;
    let played = false;
    let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
    const rebuild = () => {
      if (!rebuildTimer) rebuildTimer = setTimeout(() => setGeneration((n) => n + 1), 2000);
    };

    const details = () => hls?.latestLevelDetails ?? null;
    const currentMs = (): number | null => {
      if (hls) return hls.playingDate?.getTime() ?? null;
      const start = (video as HTMLVideoElement & { getStartDate?: () => Date }).getStartDate?.().getTime();
      return start === undefined || Number.isNaN(start) ? null : start + video.currentTime * 1000;
    };
    const positionFor = (ms: number): number | null => {
      if (hls) {
        const d = details();
        return d ? timelinePosition(d, ms) : null;
      }
      const now = currentMs();
      return now === null ? null : video.currentTime + (ms - now) / 1000;
    };
    const play = () => { if (video.paused) playTracked(video).catch(() => {}); };

    const sync = () => {
      const playout = useLivePlayout.getState().playout;
      if (!playout) return;
      // The same live restarting from zero (server restart) cannot be followed by this player.
      if (playout.posMs < lastPosMs - 30_000) { rebuild(); return; }
      lastPosMs = playout.posMs;

      const target = targetMs();
      const stalled = video.readyState < 3;
      // playingDate is unknown while nothing is buffered at the playhead.
      const now = currentMs();
      const position = positionFor(target);
      const diff = now !== null ? (target - now) / 1000 : position !== null ? position - video.currentTime : null;

      if (diff !== null && position !== null) {
        const off = Math.abs(diff);
        if (off >= 1.5) {
          video.playbackRate = 1;
          if (!video.seeking && (!stalled || Date.now() - lastSeekAt >= STALLED_SEEK_MS)) {
            lastSeekAt = Date.now();
            video.currentTime = position;
          }
        } else if (off >= 0.15 && playout.state === 'playing') {
          video.playbackRate = diff > 0 ? 1.05 : 0.95;
        } else {
          video.playbackRate = 1;
        }
      }

      if (playout.state === 'playing') play();
      else if (!video.paused) video.pause();
      // A paused player still needs one frame to show before the room starts.
      setView(!played ? 'preparing' : playout.state === 'buffering' || video.readyState < 3 ? 'buffering' : 'playing');
    };

    const onPlaying = () => { played = true; setView('playing'); };
    const onWaiting = () => {
      if (!played || video.seeking) return;
      waiting++;
      setView('buffering');
    };
    video.addEventListener('playing', onPlaying);
    video.addEventListener('waiting', onWaiting);

    // hls.js first: desktop Chrome also claims native HLS support, but poorly.
    if (Hls.isSupported()) {
      hls = new Hls({
        lowLatencyMode: false,
        maxLiveSyncPlaybackRate: 1,
        // The server owns the position; hls.js must never jump to its own idea of the live edge.
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: Infinity,
        maxBufferLength: 60,
        backBufferLength: 30,
        capLevelToPlayerSize: true,
        manifestLoadingMaxRetry: 30,
        levelLoadingMaxRetry: 30,
        fragLoadingMaxRetry: 30,
      });
      // Start loading at the room's position instead of near the newest segment.
      hls.once(Hls.Events.LEVEL_LOADED, (_e, data) => {
        const position = timelinePosition(data.details, targetMs());
        if (position !== null) hls?.startLoad(position);
      });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        console.warn('[live] player error', data.type, data.details);
        const repeated = Date.now() - lastRecoveryAt < 10_000;
        lastRecoveryAt = Date.now();
        if (repeated || data.details.startsWith('manifest')) rebuild();
        else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls?.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls?.recoverMediaError();
        else rebuild();
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else {
      video.src = url;
      video.onerror = rebuild;
    }

    const unregister = registerAudioEl(() =>
      useLivePlayout.getState().playout?.state === 'playing' ? video.play() : undefined);
    const unsubscribe = useLivePlayout.subscribe(sync);
    const timer = setInterval(sync, SYNC_MS);
    const read = () => {
      const now = currentMs();
      const { buffered, currentTime } = video;
      let ahead = 0;
      for (let i = 0; i < buffered.length; i++) {
        if (buffered.start(i) <= currentTime && buffered.end(i) >= currentTime) ahead = buffered.end(i) - currentTime;
      }
      return {
        liveOffsetMs: now === null ? undefined : Math.round(now - targetMs()),
        liveBufferS: Math.round(ahead * 10) / 10,
        liveWaiting: waiting,
        liveHeight: video.videoHeight,
      };
    };
    if (probe) liveProbe.read = read;

    return () => {
      if (liveProbe.read === read) delete liveProbe.read;
      if (rebuildTimer) clearTimeout(rebuildTimer);
      clearInterval(timer);
      unsubscribe();
      unregister();
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('waiting', onWaiting);
      video.onerror = null;
      video.playbackRate = 1;
      if (hls) hls.destroy();
      else { video.removeAttribute('src'); video.load(); }
    };
  }, [url, ready, generation, probe, videoRef]);

  return view;
}

export function LiveStatusBadge({ view }: { view: LiveViewState }) {
  if (view === 'playing') return null;
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
      <span className="bg-black/55 rounded-full px-3 py-1.5 text-xs text-white/80">
        {view === 'preparing' ? '라이브 준비 중' : '불러오는 중'}
      </span>
    </div>
  );
}

/** Keeps the live audible where no tile shows it (game panel). */
export function LiveSink({ live, audioKey }: { live: LiveSourceRef; audioKey: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const muted = useUIStore((s) => !!s.mutedAudio[audioKey]);
  const volume = useUIStore((s) => s.volumeAudio[audioKey] ?? 1);
  useLivePlayer(ref, live, true);
  useEffect(() => {
    if (!ref.current) return;
    ref.current.muted = muted;
    ref.current.volume = volume;
  }, [muted, volume]);
  return <video ref={ref} playsInline className="h-1 w-1" />;
}

import { useRef, useEffect, useState, useId, memo, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { MicOff, Monitor, Maximize2, Minimize2, PictureInPicture2, RotateCcw } from 'lucide-react';
import { hasWindowPip, hasVideoPip, enterVideoPip } from '../../lib/pipSupport';
import { isNativeShell } from '../../lib/native';
import { compositePip } from '../../lib/compositePip';
import type { RemoteTrack } from 'livekit-client';
import { attachVoice, detachVoice, useVoiceStore } from '../../services/voiceActivity';
import { useAudioSettings } from '../../stores/audioSettings';
import { useUIStore } from '../../stores/uiStore';
import { VoiceBars } from '../common/VoiceBars';
import { showToast } from '../common/Toast';
import { BottomSheet } from '../common/BottomSheet';
import { useActiveTile } from '../../stores/activeTileStore';
import { registerAudioEl, playTracked } from '../../lib/audioUnlock';
import Hls from 'hls.js';
import { recordDiagEvent } from '../../lib/diagnostics';
import { isHlsReady } from '../../lib/hlsReady';
import { grabFrame } from '../../lib/grabFrame';
import { setBufferedLiveWebrtcSubscribed } from '../../lib/livekitRoom';

interface FeedCardProps {
  track: MediaStreamTrack | null;
  /** LiveKit remote track — attaching via this lets adaptiveStream size the layer. */
  lkTrack?: RemoteTrack;
  /** Matching remote microphone. Putting A/V in one MediaStream lets the browser use one
   *  playout clock and prevents speech from running seconds ahead of the camera. */
  audioTrack?: MediaStreamTrack;
  audioKey?: string;
  /** Buffered high-quality live URL. When present it replaces only this live tile's WebRTC media. */
  hlsUrl?: string;
  /** PiP duplicates render video only; the uninterrupted source tile remains the audio owner. */
  forceMuted?: boolean;
  label: string;
  isMuted?: boolean;
  isLocal?: boolean;
  isScreen?: boolean;
  /** Stable feed id — drives shared-element layout morph across layout modes. */
  layoutId?: string;
  /** Participant key (`${userId}:${deviceId}`) for voice-activity glow + waveform. */
  voiceKey?: string;
  /** Controls overlay (mic/cam/switch…) shown on a single click — laid out in one button row. */
  controls?: ReactNode;
  /** Extra controls placed on their own row below the button row (e.g. the lens switcher). */
  belowControls?: ReactNode;
  /** Double click → focus this feed as the spotlight. Receives this feed's id so the parent can
   *  pass ONE stable callback for every tile (an inline `() => onFeedClick(feed.id)` per tile
   *  would break the React.memo below on every parent render). */
  onDoubleClick?: (feedId: string) => void;
  /** Show the whole frame (object-contain) instead of cropping — spotlight main / screens. */
  fitContain?: boolean;
  className?: string;
  /** Desktop Document-PiP toggle (called within the click gesture). Mobile uses video PiP directly.
   *  Receives this feed's id — same stable-callback reason as onDoubleClick. */
  onPip?: (feedId: string) => void | Promise<boolean | void>;
  /** This feed is currently shown in the desktop PiP window — render a placeholder, keep the slot. */
  isPoppedOut?: boolean;
  /** Stable feed id used to add/remove this feed from the mobile composite PiP. */
  pipId?: string;
  /** Mirror the video horizontally — set ONLY for front (selfie) cameras so the subject sees a
   *  natural mirror; back cameras stay un-mirrored so real-world text reads correctly. Applied
   *  identically in-grid, in PiP and (via the composite) for viewers, so everyone sees the same. */
  mirror?: boolean;
}

export const FeedCard = memo(function FeedCard({
  track,
  lkTrack,
  audioTrack,
  audioKey,
  hlsUrl,
  forceMuted = false,
  label,
  isMuted,
  isLocal,
  isScreen,
  layoutId,
  voiceKey,
  controls,
  onDoubleClick,
  className = '',
  belowControls,
  onPip,
  isPoppedOut,
  pipId,
  mirror,
}: FeedCardProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const ambientRef = useRef<HTMLCanvasElement>(null);
  // Only one tile shows its controls at a time (shared store) — opening another, or clicking
  // outside, closes this one. `ctrlId` is this tile's stable identity in that store.
  const reactId = useId();
  const ctrlId = pipId ?? layoutId ?? reactId;
  /** Stable feed id handed back to the parent's shared onPip/onDoubleClick callbacks. */
  const feedId = pipId ?? layoutId ?? '';
  const activeId = useActiveTile((s) => s.activeId);
  const setActive = useActiveTile((s) => s.setActive);
  const isActive = activeId === ctrlId;
  // Small tiles can't fit the centered control overlay, so they open a bottom sheet instead.
  const [isSmall, setIsSmall] = useState(false);
  const showControls = isActive && !isSmall;
  const sheetOpen = isActive && isSmall;
  // Two fullscreen mechanisms: real HTML5 fullscreen (web/mobile) vs an in-window CSS expand
  // (desktop Electron shell). On desktop, HTML5 fullscreen triggers setSimpleFullScreen which
  // raises the window above the classic macOS PiP overlay → PiP gets hidden. The CSS expand keeps
  // the window at its normal level so the PiP floats on top of the fullscreened tile.
  const [htmlFullscreen, setHtmlFullscreen] = useState(false);
  const [cssFullscreen, setCssFullscreen] = useState(false);
  const [hlsReady, setHlsReady] = useState(false);
  const hlsFailures = useRef(0);
  const isFullscreen = htmlFullscreen || cssFullscreen;
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const level = useVoiceStore((s) => (voiceKey ? s.levels[voiceKey] ?? 0 : 0));
  const threshold = useAudioSettings((s) => s.threshold);
  const audioMuted = useUIStore((s) => audioKey ? !!s.mutedAudio[audioKey] : false);
  const audioVolume = useUIStore((s) => audioKey ? s.volumeAudio[audioKey] ?? 1 : 1);
  const speaking = level > threshold;
  const useBufferedLive = !!hlsUrl && hlsReady;

  // Show the live over WebRTC first and move to the buffered player once its playlist has enough
  // segments (~12s into a live); before that it 404s, which hls.js treats as fatal. After a failure,
  // try again with a growing delay.
  useEffect(() => { hlsFailures.current = 0; setHlsReady(false); }, [hlsUrl]);
  useEffect(() => {
    if (!hlsUrl || hlsReady) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (await isHlsReady(hlsUrl, abort.signal)) setHlsReady(true);
      else if (!abort.signal.aborted) timer = setTimeout(poll, 4_000);
    };
    const failures = hlsFailures.current;
    timer = setTimeout(poll, failures ? Math.min(30_000 * 2 ** (failures - 1), 240_000) : 4_000);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [hlsUrl, hlsReady]);

  // Remote video → attach through LiveKit so adaptiveStream observes this element's size
  // and visibility and requests the matching simulcast layer. Local/screen → plain sink.
  // `isPoppedOut` is a dep so that returning from Document-PiP (true→false) re-runs the
  // effect and re-binds the track to the freshly remounted <video> — otherwise the restored
  // tile stays black until the track/source identity happens to change.
  useEffect(() => {
    const el = videoRef.current;
    if (!el || (!track && !useBufferedLive)) return;
    if (useBufferedLive && hlsUrl) {
      let hls: Hls | null = null;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      let alive = true;
      const fallback = async () => {
        recordDiagEvent('hls-fallback');
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
        // Keep the last HLS frame visible until the replacement WebRTC video is actually ready.
        // Switching state first caused the long-lived black tile reported by weaker viewers.
        const ready = await setBufferedLiveWebrtcSubscribed(true);
        if (alive && ready) { hlsFailures.current += 1; setHlsReady(false); }
      };
      const onPlaying = () => {
        if (!el.videoWidth) return; // left over from the WebRTC stream this element just showed
        el.removeAttribute('poster');
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
        // Release the duplicate WebRTC live only after the buffered player proves it is rendering.
        void setBufferedLiveWebrtcSubscribed(false);
      };
      const onWaiting = () => {
        recordDiagEvent('hls-waiting');
        if (stallTimer) clearTimeout(stallTimer);
        // A 10–12s live buffer is expected to wait briefly while refilling. Only abandon HLS after
        // a sustained 20s stall; hls.js keeps retrying fragments during this window.
        stallTimer = setTimeout(() => { void fallback(); }, 20_000);
      };
      el.addEventListener('playing', onPlaying);
      el.addEventListener('waiting', onWaiting);
      if (el.canPlayType('application/vnd.apple.mpegurl')) {
        el.src = hlsUrl;
      } else if (Hls.isSupported()) {
        hls = new Hls({
          lowLatencyMode: false,
          liveSyncDuration: 12,
          liveMaxLatencyDuration: 35,
          maxBufferLength: 45,
          maxMaxBufferLength: 60,
          backBufferLength: 30,
          manifestLoadingMaxRetry: 10,
          levelLoadingMaxRetry: 10,
          fragLoadingMaxRetry: 10,
          enableWorker: true,
          // Don't download 1080p for a tile that can't show it (half the traffic on a hotspot).
          capLevelToPlayerSize: true,
          // Start at the quality the link can carry. Starting low "to measure" forces an early switch,
          // which stalls for a few seconds. (`downlink` is Mbps, Chromium only; else assume 720p.)
          testBandwidth: false,
          abrEwmaDefaultEstimate: ((navigator as any).connection?.downlink ?? 3) * 1_000_000,
        });
        hls.loadSource(hlsUrl);
        hls.attachMedia(el);
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          void fallback();
        });
      }
      const play = () => playTracked(el).catch(() => {});
      void play();
      const unregister = registerAudioEl(() => el.play());
      return () => {
        unregister();
        alive = false;
        if (stallTimer) clearTimeout(stallTimer);
        el.removeEventListener('playing', onPlaying);
        el.removeEventListener('waiting', onWaiting);
        hls?.destroy();
        el.removeAttribute('poster');
        el.removeAttribute('src');
        el.load();
      };
    }
    if (!track) return;
    if (lkTrack && !isLocal) lkTrack.attach(el);
    else el.srcObject = new MediaStream([track]);

    // LiveKit attaches a video-only MediaStream by default. Add this participant's microphone to
    // the SAME element so Chromium/WebKit synchronize both RTP timestamps on one media timeline.
    const stream = el.srcObject as MediaStream | null;
    if (audioTrack && stream && !stream.getAudioTracks().some((t) => t.id === audioTrack.id)) {
      stream.addTrack(audioTrack);
    }
    const play = () => playTracked(el).catch(() => {});
    void play();
    const unregister = audioTrack ? registerAudioEl(() => el.play()) : () => {};
    return () => {
      unregister();
      // Moving to the buffered player: hold the last WebRTC frame until it plays, instead of black.
      const lastFrame = hlsUrl ? grabFrame(el) : null;
      if (lastFrame) el.poster = lastFrame;
      if (audioTrack && stream?.getTracks().includes(audioTrack)) stream.removeTrack(audioTrack);
      if (lkTrack && !isLocal) lkTrack.detach(el);
      else el.srcObject = null;
    };
  // PiP only changes this element's CSS visibility. Do NOT depend on isPoppedOut: tearing down
  // and recreating HLS loses the browser's granted audio playback and makes the live go silent.
  // While buffered, the WebRTC tracks are irrelevant: starting the player releases them, and depending
  // on them here rebuilt the player right after it started (a second full load for the viewer).
  }, [
    useBufferedLive ? null : track, useBufferedLive ? null : lkTrack, useBufferedLive ? null : audioTrack,
    hlsUrl, useBufferedLive, isLocal,
  ]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = forceMuted || !!isLocal || (!audioTrack && !useBufferedLive) || audioMuted;
      videoRef.current.volume = audioVolume;
    }
  }, [forceMuted, isLocal, audioTrack, useBufferedLive, audioMuted, audioVolume]);

  useEffect(() => {
    // The PiP portal mounts its own FeedCard for this track. Let that visible instance own the
    // analyser; otherwise the placeholder and PiP race to attach/detach the same voice key.
    if (!audioTrack || !voiceKey) return;
    attachVoice(voiceKey, audioTrack);
    return () => detachVoice(voiceKey);
  }, [audioTrack, voiceKey]);

  // Ambient glow (à la NikxDa/ambient): a low-res copy of the frame sits in a layer that EXACTLY
  // overlays the video's letterboxed box (same aspect + object-contain), and a heavy blur lets its
  // edge colours bleed a little past the video border — a soft halo hugging the edges, not a full
  // background fill. The canvas keeps its aspect matched to the live frame so the overlay stays
  // aligned for portrait/landscape/rotated feeds. Mounted persistently so it never flickers off.
  //
  // PERF: each sample is a GPU→CPU video-frame readback and each repaint re-runs a large CSS blur,
  // so this is throttled hard and only runs when it can actually be seen: 400ms (was 125ms), and
  // paused while the tab is hidden or the tile is scrolled out of view. The glow is ambient light —
  // 2.5 updates/sec is indistinguishable from 8 and costs a third as much.
  const ambientOn = !isPoppedOut;
  useEffect(() => {
    if (!ambientOn) return;
    const canvas = ambientRef.current;
    const root = rootRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let visible = true;
    const sample = () => {
      if (!visible || document.hidden) return;
      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth) return;
      const w = 64;
      const h = Math.max(1, Math.round((w * video.videoHeight) / video.videoWidth));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      try {
        ctx.drawImage(video, 0, 0, w, h);
      } catch {
        /* not yet decodable */
      }
    };
    const id = setInterval(sample, 400);

    let io: IntersectionObserver | undefined;
    if (root && typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; }, { threshold: 0 });
      io.observe(root);
    }
    return () => { clearInterval(id); io?.disconnect(); };
  }, [ambientOn]);

  // Track the rendered tile size: small tiles route controls to a bottom sheet (the centered
  // overlay would clip on a phone grid), big tiles keep the in-place overlay (Discord-style).
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      setIsSmall(r.height < 200 || r.width < 260);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Distinguish single (reveal controls) from double (focus) click. Small tiles open the
  // bottom sheet; bigger tiles toggle the in-place overlay (always carries fullscreen).
  const handleClick = () => {
    if (clickTimer.current) {
      clearTimeout(clickTimer.current);
      clickTimer.current = null;
      setActive(null);
      onDoubleClick?.(feedId);
      return;
    }
    clickTimer.current = setTimeout(() => {
      clickTimer.current = null;
      setActive(isActive ? null : ctrlId); // open this tile's controls (closes any other)
    }, 230);
  };

  // YouTube-style fullscreen: request fullscreen on the tile container element so that the
  // video + overlays remain visible on all platforms including the Electron desktop shell.
  // iOS Safari can't fullscreen a <div>, so we fall back to the <video> element's native
  // fullscreen player. The container ref (rootRef) is the motion.div wrapping the whole tile.
  const toggleFullscreen = () => {
    setActive(null);
    // Desktop Electron shell: expand WITHIN the window (CSS), not HTML5 fullscreen — see the
    // state comment above (keeps the window level normal so the macOS PiP overlay stays on top).
    if (isNativeShell()) {
      setCssFullscreen((v) => !v);
      return;
    }
    const root = rootRef.current as any;
    const video = videoRef.current as any;
    const doc = document as any;
    if (document.fullscreenElement || doc.webkitFullscreenElement) {
      (document.exitFullscreen || doc.webkitExitFullscreen)?.call(document);
      return;
    }
    if (root?.requestFullscreen) { root.requestFullscreen().catch(() => {}); return; }
    if (root?.webkitRequestFullscreen) { root.webkitRequestFullscreen(); return; }
    if (video?.webkitEnterFullscreen) { video.webkitEnterFullscreen(); return; }
    showToast('이 브라우저에서는 전체화면을 지원하지 않습니다', 'info');
  };

  useEffect(() => {
    const onChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element };
      const el = document.fullscreenElement || doc.webkitFullscreenElement;
      setHtmlFullscreen(el === rootRef.current);
      // Mobile: auto-rotate to landscape in fullscreen (like YouTube), and restore on exit. Orientation
      // lock requires an active fullscreen, so it's done here after the state actually changes.
      const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
      const so = (screen as Screen & { orientation?: { lock?: (o: string) => Promise<void>; unlock?: () => void } }).orientation;
      if (isMobile && so?.lock) {
        if (el === rootRef.current) {
          so.lock('landscape').catch(() => {});
        } else if (!document.fullscreenElement && !doc.webkitFullscreenElement) {
          // Nothing is fullscreen anymore → release the lock so it returns to portrait.
          so.unlock?.();
        }
      }
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, []);

  // Desktop in-window fullscreen: ESC exits, mirroring native fullscreen's behaviour.
  useEffect(() => {
    if (!cssFullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCssFullscreen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [cssFullscreen]);

  // Auto-hide the controls overlay after a few idle seconds. Interacting with the overlay
  // (tap on a button or the backdrop) calls bumpControlsTimer to extend the window.
  const bumpControlsTimer = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setActive(null), 3000);
  };
  useEffect(() => {
    if (!showControls) {
      if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null; }
      return;
    }
    bumpControlsTimer();
    return () => { if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null; } };
  }, [showControls]);

  // Click/tap anywhere outside this tile (another tile, empty space, the bars) closes its controls.
  // Only the active tile mounts this, so there's a single listener. Deferred a tick so the opening
  // click doesn't immediately re-close it.
  useEffect(() => {
    if (!isActive) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && rootRef.current?.contains(t)) return; // inside the tile (video/buttons/backdrop)
      if (t && (t as HTMLElement).closest?.('[data-feed-sheet]')) return; // inside this tile's sheet
      setActive(null);
    };
    const tid = window.setTimeout(() => document.addEventListener('pointerdown', onDown, true), 0);
    return () => { clearTimeout(tid); document.removeEventListener('pointerdown', onDown, true); };
  }, [isActive, setActive]);

  // PiP: desktop web Chromium → Document PiP (multi-tile OS window). Native desktop shell + mobile/
  // Safari web → composite the feed(s) onto ONE canvas and PiP that single <video> — the long-working
  // mobile-Chrome path (canvas.captureStream PiP). Fall back to a direct single-video PiP (with an
  // on-screen reason) only if the composite is rejected.
  const pipSupported = (hasWindowPip() || hasVideoPip()) && !!track;

  /** Canvas-composite → OS video PiP. The path for platforms with no real PiP *window*
   *  (mobile / Safari), and the fallback when the window can't be opened. */
  const enterCompositePip = () => {
    const id = pipId ?? layoutId;
    if (!id || !track) {
      enterVideoPip(videoRef.current); // no stable id → best-effort single-video PiP
      return;
    }
    if (compositePip.has(id)) {
      compositePip.remove(id);
      onPip?.(feedId); // clears popped[id] → restores the in-grid tile
      return;
    }
    compositePip.add(id, track, label, !!mirror, lkTrack, voiceKey);
    void compositePip.enter().then((err) => {
      // OS PiP succeeded → leave it. If the browser blocks the PiP API (e.g. mobile Chrome with
      // Picture-in-Picture disabled at the device level — even Google's own demo can't open it
      // there), fall back to the IN-PAGE floating overlay, which needs no PiP API and still floats
      // over a fullscreen live. Either way the feed is "popped".
      if (err) compositePip.enterInline();
      onPip?.(feedId);
    });
  };

  const handlePip = () => {
    setActive(null);
    // Anywhere PiP is a real WINDOW — desktop web Chromium (Document PiP) and the desktop shell
    // (our own always-on-top popup) — several tiles share one window, laid out in real DOM and
    // re-flowing as it's resized. Only platforms without that fall through to the canvas composite.
    if (hasWindowPip() && onPip) {
      // If the window can't be opened (popup blocked, handler denied) use the composite instead of
      // leaving the button dead.
      void Promise.resolve(onPip(feedId)).then((ok) => {
        if (ok === false) enterCompositePip();
      });
      return;
    }
    enterCompositePip();
  };

  // Shared control buttons (parent mic/cam/switch + PiP + fullscreen), reused by the in-place
  // overlay and the small-tile bottom sheet.
  const controlButtons = (
    <>
      {controls}
      {!isPoppedOut && pipSupported && (
        <button
          onClick={handlePip}
          className="w-11 h-11 rounded-full flex items-center justify-center bg-white/15 text-white hover:bg-white/25 transition-colors"
          title="PiP (작은 창)"
        >
          <PictureInPicture2 size={18} />
        </button>
      )}
      <button
        onClick={toggleFullscreen}
        className="w-11 h-11 rounded-full flex items-center justify-center bg-white/15 text-white hover:bg-white/25 transition-colors"
        title="전체화면"
      >
        {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
      </button>
    </>
  );

  return (
    <>
    {/* No `layoutId`: a shared-element morph between the unmounting grid tile and the mounting
        spotlight tile was capturing/cross-fading the live <video>, leaving the focused camera black
        (and killing the ambient sample). A clean mount + simple fade is reliable. `layout` stays
        for smooth in-grid reflow when the responsive column count changes. */}
    <motion.div
      ref={rootRef}
      layout
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.95 }}
      transition={{ type: 'spring', stiffness: 350, damping: 32 }}
      className={`feed-card group cursor-pointer ${cssFullscreen ? 'fixed inset-0 z-[90] bg-black' : 'relative'} ${className}`}
      onClick={handleClick}
    >
      {ambientOn && (
        <canvas
          ref={ambientRef}
          aria-hidden
          className="absolute inset-0 w-full h-full object-contain pointer-events-none"
          style={{ zIndex: -1, filter: 'blur(36px) saturate(1.4)', opacity: 0.75 }}
        />
      )}
      {isPoppedOut && (
        <div className="w-full h-full flex flex-col items-center justify-center gap-3 bg-dark-800 text-white/40">
          <PictureInPicture2 size={28} strokeWidth={1.5} />
          <span className="text-xs">PiP 창에서 보는 중</span>
          {onPip && (
            <button
              onClick={(e) => { e.stopPropagation(); handlePip(); }}
              className="flex items-center gap-1.5 text-xs text-white/70 bg-white/10 hover:bg-white/20 rounded-full px-3 py-1.5 transition-colors"
            >
              <RotateCcw size={14} /> 되돌리기
            </button>
          )}
        </div>
      )}
      {(track || useBufferedLive) ? (
        // No CSS `filter` on the <video>: a drop-shadow forces the browser to run a filter pass on
        // EVERY decoded frame and drops the element out of the zero-copy video overlay path — it
        // was the single most expensive thing on screen (N tiles × 30fps of GPU work, fans + battery).
        // The blurred ambient canvas behind already supplies the halo, so nothing is really lost.
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={forceMuted || isLocal || (!audioTrack && !useBufferedLive) || audioMuted}
          className={`${isPoppedOut ? 'absolute inset-0 opacity-0 pointer-events-none' : 'w-full h-full'} object-contain ${mirror ? 'scale-x-[-1]' : ''}`}
        />
      ) : !isPoppedOut ? (
        <div className="w-full h-full flex items-center justify-center bg-dark-800">
          <div className="w-16 h-16 rounded-full bg-gradient-to-br from-primary/30 to-secondary/30 flex items-center justify-center text-2xl font-bold text-white/50">
            {label[0]?.toUpperCase()}
          </div>
        </div>
      ) : null}

      {/* Speaking ring — drawn INSET on top of the video so it's never clipped by any
          scroll/grid container's overflow (the old outer box-shadow was getting cut off).
          Hidden in fullscreen: a glowing border around a full-screen video looks wrong — the
          bottom-right waveform alone conveys "speaking" there. */}
      {speaking && !isFullscreen && !isPoppedOut && (
        <div
          className="absolute inset-0 z-20 pointer-events-none"
          style={{ boxShadow: `inset 0 0 0 3px #25F4EE, inset 0 0 16px 2px rgba(37,244,238,${Math.min(0.7, 0.35 + level)})` }}
        />
      )}

      {/* Voice activity waveform (bottom-right). Not on the PiP placeholder — the voice bars are
          drawn INSIDE the PiP overlay itself (see compositePip), not on the empty in-grid tile. */}
      {voiceKey && speaking && !isPoppedOut && (
        <div className="absolute bottom-2 right-2 z-10 flex items-center bg-black/45 backdrop-blur-sm rounded-full px-2 py-1">
          <VoiceBars level={level} />
        </div>
      )}

      {/* Controls overlay (single click). Tapping the dim backdrop closes it. Always carries
          the fullscreen button; parent-provided controls (mic/cam/switch…) sit alongside. */}
      {showControls && (
        <div
          className="absolute inset-0 z-30 flex items-center justify-center bg-black/45 backdrop-blur-sm"
          onClick={(e) => { e.stopPropagation(); setActive(null); }}
        >
          <div
            className="flex flex-col items-center gap-3"
            onClick={(e) => { e.stopPropagation(); bumpControlsTimer(); }}
          >
            <div className="flex items-center justify-center flex-wrap gap-2.5 max-w-[280px]">
              {controlButtons}
            </div>
            {belowControls}
          </div>
        </div>
      )}

      {/* Label */}
      <div className="absolute bottom-0 left-0 right-0 p-3 bg-gradient-to-t from-black/60 to-transparent opacity-100 transition-opacity">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium truncate">{label}</span>
          {isMuted && (
            <span className="ml-auto bg-danger/80 rounded-full w-5 h-5 flex items-center justify-center">
              <MicOff size={12} />
            </span>
          )}
          {isScreen && (
            <span className="bg-secondary/80 rounded-full px-2 py-0.5 text-[10px] font-medium flex items-center gap-1">
              <Monitor size={10} /> 화면공유
            </span>
          )}
        </div>
      </div>
    </motion.div>

    {/* Small-tile controls live OUTSIDE the tile so the bottom sheet's `position: fixed` is
        relative to the viewport (a transformed framer-motion ancestor would otherwise break it).
        Tapping a control keeps it open to toggle several; PiP/fullscreen and the backdrop dismiss. */}
    <BottomSheet isOpen={sheetOpen} onClose={() => setActive(null)} title={label}>
      <div data-feed-sheet className="px-4 pb-2 flex items-center justify-center flex-wrap gap-3">
        {controlButtons}
      </div>
      {belowControls && (
        <div className="px-4 pb-2 flex items-center justify-center">{belowControls}</div>
      )}
    </BottomSheet>

</>
  );
});

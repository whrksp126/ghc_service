import { Room, RoomEvent, Track, VideoPreset } from 'livekit-client';
import { LIVEKIT_URL } from '../config/constants';
import { api } from './api';
import { nativeBridge, type LivePublishJob, type LiveRoom } from './native';
import LiveFeedWorker from './liveFeed.worker?worker&inline';

// Publishes the desktop shell's capture as the room's live participant (`obs:<room>`), so viewers see
// the same tile an RTMP live gives them. It has its own connection, separate from the call.

/** Chromium only, and missing from lib.dom: a track fed by a WritableStream. */
type TrackGenerator<T> = MediaStreamTrack & { writable: WritableStream<T> };
declare const MediaStreamTrackGenerator: new <T>(init: { kind: 'audio' | 'video' }) => TrackGenerator<T>;

const VIDEO_MAX_BITRATE = 3_500_000;
const AUDIO_MAX_BITRATE = 96_000;
const RECONNECT_MAX_MS = 8_000;

/**
 * Chromium starts every connection at 300kbps and can take ~25s to climb to 1080p. Starting higher makes
 * it probe the link right away: a good one is at full quality in a couple of seconds, a weak one backs
 * off within about a second. The value travels in the answer's codec parameters; LiveKit only sets it for
 * SVC codecs and has no option for it, hence the reach into its peer connection.
 */
const START_KBPS = 1200;

function startAtHigherBitrate(room: Room): void {
  const pc = (room.engine.pcManager?.publisher as unknown as { _pc?: RTCPeerConnection } | undefined)?._pc;
  if (!pc) return; // only the ramp-up gets slower
  const apply = pc.setRemoteDescription.bind(pc) as (d: RTCSessionDescriptionInit) => Promise<void>;
  pc.setRemoteDescription = (d: RTCSessionDescriptionInit) => apply({
    type: d.type,
    sdp: d.sdp?.replace(/^(a=fmtp:\d+ .*packetization-mode=.*?)(\r?)$/gm, `$1;x-google-start-bitrate=${START_KBPS}$2`),
  });
}

class LiveSession {
  private readonly worker = new LiveFeedWorker();
  private readonly video = new MediaStreamTrackGenerator<VideoFrame>({ kind: 'video' });
  private readonly audio = new MediaStreamTrackGenerator<AudioData>({ kind: 'audio' });
  private readonly firstFrame: Promise<void>;
  private room?: Room;
  private closed = false;

  constructor(readonly target: LiveRoom) {
    this.video.contentHint = 'motion';
    this.audio.contentHint = 'music';
    const { writable: video } = this.video;
    const { writable: audio } = this.audio;
    this.worker.postMessage({ type: 'init', video, audio }, [video, audio]);
    this.firstFrame = new Promise((resolve) => { this.worker.onmessage = () => resolve(); });
    void this.stayConnected();
  }

  /** (Re)start the feed. Viewers keep the tile while the capture restarts behind it. */
  feed(job: LivePublishJob): void {
    this.worker.postMessage({ type: 'start', job });
  }

  close(): void {
    this.closed = true;
    this.worker.terminate();
    void this.room?.disconnect();
    this.video.stop();
    this.audio.stop();
  }

  private async stayConnected(): Promise<void> {
    let retryMs = 500;
    while (!this.closed) {
      const room = new Room({ dynacast: true });
      this.room = room;
      const ended = new Promise<void>((resolve) => { room.once(RoomEvent.Disconnected, () => resolve()); });
      try {
        await this.publish(room);
        retryMs = 500;
        await ended; // LiveKit already rode out short drops; this is a lost session.
      } catch (err) {
        if (!this.closed) console.error('[live] publish failed:', String(err));
        void room.disconnect();
      }
      if (this.closed) return;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      retryMs = Math.min(retryMs * 2, RECONNECT_MAX_MS);
    }
  }

  private async publish(room: Room): Promise<void> {
    const { token, iceServers } = await api.createLiveToken(this.target.slug, this.target.name);
    if (this.closed) return;
    await room.connect(LIVEKIT_URL, token, { autoSubscribe: false, rtcConfig: { iceServers } });
    if (this.closed) { void room.disconnect(); return; }
    startAtHigherBitrate(room);
    // Video first, and only once frames flow: the estimate can only probe upwards with video to send.
    await this.firstFrame;
    // Clones: LiveKit stops the tracks of a lost session, and these have to outlive it.
    await room.localParticipant.publishTrack(this.video.clone(), {
      source: Track.Source.Camera,
      videoCodec: 'h264',
      backupCodec: false,
      // The capture is 30fps. A 30fps cap here makes Chromium drop every frame that arrives slightly
      // early, which left ~22fps.
      videoEncoding: { maxBitrate: VIDEO_MAX_BITRATE, maxFramerate: 60 },
      simulcast: true,
      videoSimulcastLayers: [new VideoPreset(960, 540, 600_000, 60)],
      // Keep motion smooth on a weak uplink; give up sharpness instead.
      degradationPreference: 'maintain-framerate',
    });
    await room.localParticipant.publishTrack(this.audio.clone(), {
      source: Track.Source.Microphone,
      audioPreset: { maxBitrate: AUDIO_MAX_BITRATE, priority: 'high' },
      forceStereo: true,
      dtx: false,
      red: false, // doubling the audio hurts a weak uplink more than it helps
    });
  }
}

let session: LiveSession | undefined;

function stop(): void {
  session?.close();
  session = undefined;
}

/** Call once at startup. No-op outside a shell that sends its live through the web UI. */
export function installLivePublisher(): void {
  nativeBridge()?.live.onPublish?.((job) => {
    if (session?.target.slug !== job.room.slug) stop();
    session ??= new LiveSession(job.room);
    session.feed(job);
  }, stop);
}

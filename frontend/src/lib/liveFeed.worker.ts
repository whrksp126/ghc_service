// Turns the raw capture streams of the desktop shell into media track frames. Runs in a worker because
// 1080p NV12 is ~90MB/s, which would stall the UI. Frames are dropped, never queued, when the encoder
// is behind, so the live can't fall behind real time.
import type { LivePublishJob } from './native';

type Init = { type: 'init'; video: WritableStream<VideoFrame>; audio: WritableStream<AudioData> };
type Start = { type: 'start'; job: LivePublishJob };

/** The capture sends nothing while the picture is static; repeat it so viewers who join get a frame. */
const REPEAT_AFTER_MS = 250;
const AUDIO_CHUNKS_PER_SEC = 100;

let video: WritableStreamDefaultWriter<VideoFrame>;
let audio: WritableStreamDefaultWriter<AudioData>;
let current: AbortController | undefined;

const nowUs = () => Math.round(performance.now() * 1000);

/** Read `url` and hand over consecutive blocks of exactly `size` bytes. The block is reused. */
async function readBlocks(url: string, size: number, signal: AbortSignal, onBlock: (b: Uint8Array<ArrayBuffer>) => void): Promise<void> {
  const reader = (await fetch(url, { signal })).body!.getReader();
  const block = new Uint8Array(size);
  let filled = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    for (let at = 0; at < value.length;) {
      const n = Math.min(size - filled, value.length - at);
      block.set(value.subarray(at, at + n), filled);
      filled += n;
      at += n;
      if (filled === size) { onBlock(block); filled = 0; }
    }
  }
}

async function pumpVideo(job: LivePublishJob, signal: AbortSignal): Promise<void> {
  const { width, height, cropTop } = job;
  let last: VideoFrame | undefined;
  let lastAt = 0;
  const show = (frame: VideoFrame) => {
    lastAt = performance.now();
    if ((video.desiredSize ?? 0) > 0) void video.write(frame);
    else frame.close();
  };
  const repeat = setInterval(() => {
    if (last && performance.now() - lastAt > REPEAT_AFTER_MS) show(new VideoFrame(last, { timestamp: nowUs() }));
  }, REPEAT_AFTER_MS);
  try {
    await readBlocks(job.videoUrl, (width * height * 3) / 2, signal, (nv12) => {
      // The layout offsets skip the browser toolbar at the top of the captured window.
      const frame = new VideoFrame(nv12, {
        format: 'NV12',
        codedWidth: width,
        codedHeight: height - cropTop,
        timestamp: nowUs(),
        layout: [
          { offset: cropTop * width, stride: width },
          { offset: width * height + (cropTop / 2) * width, stride: width },
        ],
        colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
      });
      if (!last) self.postMessage('first-frame');
      last?.close();
      last = frame.clone();
      show(frame);
    });
  } finally {
    clearInterval(repeat);
    last?.close();
  }
}

async function pumpAudio(job: LivePublishJob, signal: AbortSignal): Promise<void> {
  const { sampleRate, channels } = job;
  const samples = Math.round(sampleRate / AUDIO_CHUNKS_PER_SEC);
  await readBlocks(job.audioUrl!, samples * channels * Float32Array.BYTES_PER_ELEMENT, signal, (pcm) => {
    // Never drop audio: the capture delivers it in bursts of several chunks, and the track paces them.
    void audio.write(new AudioData({
      format: 'f32', sampleRate, numberOfFrames: samples, numberOfChannels: channels, timestamp: nowUs(), data: pcm,
    }));
  });
}

self.onmessage = ({ data }: MessageEvent<Init | Start>) => {
  if (data.type === 'init') {
    video = data.video.getWriter();
    audio = data.audio.getWriter();
    return;
  }
  current?.abort();
  const abort = new AbortController();
  current = abort;
  const report = (err: unknown) => { if (!abort.signal.aborted) console.error('[live] feed stopped:', String(err)); };
  pumpVideo(data.job, abort.signal).catch(report);
  if (data.job.audioUrl) pumpAudio(data.job, abort.signal).catch(report);
};

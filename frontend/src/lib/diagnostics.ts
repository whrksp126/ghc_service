import type { Room } from 'livekit-client';
import { getSocket } from './socket';
import { nativeBridge } from './native';

// Diagnostic-only media stats sampler: reads getStats() on a timer, never touches the connection.
// Every sample says WHICH side is degrading (my uplink / my downlink / my CPU / the remote sender),
// and is reported to the backend, which logs it as one `[media-diag]` line. Nobody has to open
// DevTools at the moment it breaks. No IP addresses are collected, only candidate types.
// Local inspection: window.__ghcDiag.samples / .summary() / .download()

const SAMPLE_MS = 5000;
const BAD_REPORT_MS = 15_000; // while degraded
const OK_REPORT_MS = 60_000; // healthy baseline
const RAMP_UP_MS = 30_000; // the encoder is always 'bandwidth'-limited while the estimate climbs
/** Below this the camera is reduced to a blur and voice starts to suffer. */
const STARVED_KBPS = 800;
const MAX_SAMPLES = 720; // 1 hour

export type DiagVerdict = 'ok' | 'uplink' | 'downlink' | 'cpu' | 'remote-sender';

export interface DiagSample {
  t: string;
  verdict: DiagVerdict;
  /** Candidate types of the selected path, e.g. "relay/udp>host". */
  path?: string;
  net?: string;
  rttMs?: number;
  upKbps?: number;
  downKbps?: number;
  upAvailKbps?: number;
  upLossPct?: number;
  downLossPct?: number;
  freezeMs?: number;
  audioConcealPct?: number;
  limit?: string;
  hidden?: boolean;
  events?: string[];
}

interface Totals {
  at: number;
  sent: number;
  received: number;
  packetsIn: number;
  lostIn: number;
  freeze: number;
  concealed: number;
  audioSamples: number;
}

const samples: DiagSample[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
let activeRoom: Room | null = null;
let prev: Totals | null = null;
let pendingEvents: string[] = [];
let lastReportAt = 0;
let startedAt = 0;

function pct(part: number, whole: number): number {
  return whole > 0 ? Math.round((Math.max(0, part) / whole) * 1000) / 10 : 0;
}

function isRampingUp(): boolean {
  return Date.now() - startedAt < RAMP_UP_MS;
}

function judge(s: Omit<DiagSample, 'verdict' | 't'>): DiagVerdict {
  if ((s.upLossPct ?? 0) >= 3 || (s.limit === 'bandwidth' && !isRampingUp())) return 'uplink';
  if ((s.downLossPct ?? 0) >= 3) return 'downlink';
  if (s.limit === 'cpu') return 'cpu';
  // Playback broke although nothing was lost between the SFU and me → it broke before the SFU.
  // A hidden tab stops rendering, which looks like a freeze, so ignore that case.
  if (!s.hidden && ((s.freezeMs ?? 0) >= 500 || (s.audioConcealPct ?? 0) >= 10)) return 'remote-sender';
  return 'ok';
}

function report(sample: DiagSample): void {
  const wait = sample.verdict !== 'ok' || sample.events ? BAD_REPORT_MS : OK_REPORT_MS;
  if (Date.now() - lastReportAt < wait) return;
  const socket = getSocket();
  if (!socket.connected) return; // still kept in the local ring buffer
  lastReportAt = Date.now();
  socket.emit('diag:media', { ...sample, events: pendingEvents });
  pendingEvents = [];
}

async function takeSample(): Promise<void> {
  try {
    // The engine replaces pcManager on a full reconnect, so look it up every time. (The
    // transportsCreated event fires DURING connect(); subscribing afterwards never sees it.)
    const pcm = (activeRoom?.engine as any)?.pcManager;
    const transports = [pcm?.publisher, pcm?.subscriber].filter(Boolean);
    const reports: RTCStatsReport[] = await Promise.all(transports.map((t: any) => t.getStats()));
    if (reports.length === 0) return;

    const now: Totals = {
      at: Date.now(), sent: 0, received: 0, packetsIn: 0, lostIn: 0, freeze: 0, concealed: 0, audioSamples: 0,
    };
    const cur: Omit<DiagSample, 'verdict' | 't'> = {};
    for (const stats of reports) {
      const all: any[] = [];
      stats.forEach((e) => all.push(e));
      const transport = all.find((e) => e.type === 'transport' && e.selectedCandidatePairId);
      const pair = transport
        ? all.find((e) => e.id === transport.selectedCandidatePairId)
        : all.find((e) => e.type === 'candidate-pair' && e.nominated && e.state === 'succeeded');
      if (pair) {
        const local = all.find((e) => e.id === pair.localCandidateId);
        const remote = all.find((e) => e.id === pair.remoteCandidateId);
        cur.path = `${local?.candidateType}/${local?.relayProtocol ?? local?.protocol}>${remote?.candidateType}`;
        now.sent += pair.bytesSent ?? 0;
        now.received += pair.bytesReceived ?? 0;
        if (pair.currentRoundTripTime != null) {
          cur.rttMs = Math.max(cur.rttMs ?? 0, Math.round(pair.currentRoundTripTime * 1000));
        }
        if (pair.availableOutgoingBitrate) cur.upAvailKbps = Math.round(pair.availableOutgoingBitrate / 1000);
      }
      for (const e of all) {
        if (e.type === 'inbound-rtp') {
          now.packetsIn += e.packetsReceived ?? 0;
          now.lostIn += e.packetsLost ?? 0;
          now.freeze += e.totalFreezesDuration ?? 0;
          now.concealed += (e.concealedSamples ?? 0) - (e.silentConcealedSamples ?? 0);
          now.audioSamples += e.totalSamplesReceived ?? 0;
        } else if (e.type === 'remote-inbound-rtp') {
          cur.upLossPct = Math.max(cur.upLossPct ?? 0, Math.round((e.fractionLost ?? 0) * 1000) / 10);
        } else if (e.type === 'outbound-rtp' && e.kind === 'video' && e.active !== false) {
          const why = e.qualityLimitationReason;
          if (why === 'bandwidth' || (why === 'cpu' && cur.limit !== 'bandwidth')) cur.limit = why;
        }
      }
    }

    const p = prev;
    prev = now;
    // First sample, or counters restarted after a reconnect / track change: no valid delta.
    if (!p || now.sent < p.sent || now.received < p.received || now.packetsIn < p.packetsIn) return;
    const ms = now.at - p.at;
    const lost = now.lostIn - p.lostIn;
    cur.upKbps = Math.round(((now.sent - p.sent) * 8) / ms);
    cur.downKbps = Math.round(((now.received - p.received) * 8) / ms);
    cur.downLossPct = pct(lost, now.packetsIn - p.packetsIn + Math.max(0, lost));
    cur.freezeMs = Math.max(0, Math.round((now.freeze - p.freeze) * 1000));
    cur.audioConcealPct = pct(now.concealed - p.concealed, now.audioSamples - p.audioSamples);
    cur.net = (navigator as any).connection?.type ?? (navigator as any).connection?.effectiveType;
    cur.hidden = document.hidden;

    // 'bandwidth' matters: with the camera off the estimate stays low simply because nothing probes it.
    nativeBridge()?.live.reportUplink?.(
      cur.limit === 'bandwidth' && (cur.upAvailKbps ?? Infinity) < STARVED_KBPS && !isRampingUp(),
    );

    const sample: DiagSample = { t: new Date().toISOString(), verdict: judge(cur), ...cur };
    if (pendingEvents.length) sample.events = [...pendingEvents];
    samples.push(sample);
    if (samples.length > MAX_SAMPLES) samples.shift();
    report(sample);
  } catch {
    // Diagnostics must never break the room.
  }
}

export function startDiagnostics(room: Room): void {
  stopDiagnostics();
  activeRoom = room;
  startedAt = Date.now();
  timer = setInterval(() => void takeSample(), SAMPLE_MS);
}

export function stopDiagnostics(): void {
  if (timer) clearInterval(timer);
  timer = null;
  activeRoom = null;
  prev = null;
}

/** Note a discrete event (reconnect, HLS stall…). It rides along with the next report. */
export function recordDiagEvent(event: string): void {
  pendingEvents.push(`${new Date().toISOString().slice(11, 19)} ${event}`);
  if (pendingEvents.length > 20) pendingEvents.shift();
}

declare global {
  interface Window {
    __ghcDiag?: {
      samples: DiagSample[];
      summary: () => Record<string, unknown>;
      download: () => void;
    };
  }
}

if (typeof window !== 'undefined') {
  window.__ghcDiag = {
    samples,
    summary: () => {
      const verdicts: Record<string, number> = {};
      for (const s of samples) verdicts[s.verdict] = (verdicts[s.verdict] ?? 0) + 1;
      return { count: samples.length, verdicts, last: samples[samples.length - 1] };
    },
    download: () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(samples, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `ghc-diag-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },
  };
}

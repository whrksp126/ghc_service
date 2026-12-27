import type { Room } from 'livekit-client';

// Diagnostic-only ICE/media stats sampler. Does not affect connection behaviour:
// it only reads getStats() on a timer and keeps a ring buffer for later inspection.
// Access from DevTools: window.__ghcDiag.samples / .summary() / .download()

export interface DiagSample {
  t: string;
  event?: string;
  pair?: string;
  localType?: string;
  remoteType?: string;
  bytesSent?: number;
  bytesReceived?: number;
  packetsLost?: number;
  jitter?: number;
  rtt?: number;
  framesDropped?: number;
}

const MAX_SAMPLES = 600; // 2s interval → 20 minutes
const samples: DiagSample[] = [];
let timer: ReturnType<typeof setInterval> | null = null;

function push(sample: DiagSample): void {
  samples.push(sample);
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
}

// PCTransport instances captured via engine.transportsCreated (the only public
// getStats() surface in this SDK version). Diagnostics-only, never used for media.
let transports: Array<{ getStats: () => Promise<RTCStatsReport> }> = [];

async function sample(): Promise<void> {
  try {
    const reports = await Promise.allSettled(transports.map((t) => t.getStats()));
    const report = new Map<string, any>();
    for (const r of reports) {
      if (r.status !== 'fulfilled') continue;
      for (const entry of r.value.values()) report.set(entry.id, entry);
    }
    if (report.size === 0) return;
    const byId = report;

    const pair = [...report.values()].find(
      (e: any) => e.type === 'candidate-pair' && e.state === 'succeeded' && e.nominated,
    ) as any;
    const local = pair ? byId.get(pair.localCandidateId) : undefined;
    const remote = pair ? byId.get(pair.remoteCandidateId) : undefined;
    const transport = [...report.values()].find((e: any) => e.type === 'transport') as any;
    const inbound = [...report.values()].filter((e: any) => e.type === 'inbound-rtp');
    const remoteInbound = [...report.values()].find((e: any) => e.type === 'remote-inbound-rtp') as any;

    push({
      t: new Date().toISOString(),
      pair: pair ? `${local?.address}:${local?.port} -> ${remote?.address}:${remote?.port}` : undefined,
      localType: local?.candidateType,
      remoteType: remote?.candidateType,
      bytesSent: transport?.bytesSent,
      bytesReceived: transport?.bytesReceived,
      packetsLost: inbound.reduce((sum: number, e: any) => sum + (e.packetsLost ?? 0), 0),
      jitter: inbound.find((e: any) => e.kind === 'video')?.jitter,
      rtt: remoteInbound?.roundTripTime,
      framesDropped: inbound.reduce((sum: number, e: any) => sum + (e.framesDropped ?? 0), 0),
    });
  } catch {
    // Diagnostics must never break the room — swallow everything.
  }
}

export function startDiagnostics(room: Room): void {
  stopDiagnostics();
  transports = [];
  try {
    (room.engine as any).on('transportsCreated', (publisher: any, subscriber?: any) => {
      transports = [publisher, subscriber].filter(Boolean);
    });
  } catch {
    // No transports captured — sampling will no-op until the event fires.
  }
  push({ t: new Date().toISOString(), event: 'connected' });
  timer = setInterval(() => void sample(), 2000);
}

export function stopDiagnostics(reason = 'stopped'): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  transports = [];
  push({ t: new Date().toISOString(), event: reason });
}

export function recordDiagEvent(event: string): void {
  push({ t: new Date().toISOString(), event });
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
      const pairs = new Set(samples.map((s) => `${s.localType}->${s.remoteType}`).filter(Boolean));
      const last = samples[samples.length - 1];
      return {
        count: samples.length,
        first: samples[0]?.t,
        last: last?.t,
        pairTypesSeen: [...pairs],
        lastPair: last?.pair,
        lastPacketsLost: last?.packetsLost,
        lastRtt: last?.rtt,
        events: samples.filter((s) => s.event).map((s) => `${s.t} ${s.event}`),
      };
    },
    download: () => {
      const blob = new Blob([JSON.stringify(samples, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ghc-diag-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },
  };
}

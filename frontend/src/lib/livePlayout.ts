import { create } from 'zustand';
import type { Socket } from 'socket.io-client';
import { API_URL } from '../config/constants';

/** Where the server says the room's live is playing. `posMs` is media time at server time `posAt`. */
interface Playout {
  liveId: string;
  title: string;
  state: 'buffering' | 'playing';
  posMs: number;
  posAt: number;
  serverNow: number;
  masterUrl: string;
}

interface LivePlayoutState {
  playout: Playout | null;
  /** Server clock minus mine. */
  clockOffset: number;
}

export const useLivePlayout = create<LivePlayoutState>(() => ({ playout: null, clockOffset: 0 }));

let samples: number[] = [];

function onPlayout(msg: Playout | { liveId: null }): void {
  if (!msg.liveId) {
    useLivePlayout.setState({ playout: null });
    return;
  }
  const playout = msg as Playout;
  // The least delayed of the recent messages gives the best estimate.
  samples = [...samples, playout.serverNow - Date.now()].slice(-5);
  useLivePlayout.setState({
    playout: { ...playout, masterUrl: `${API_URL}${playout.masterUrl}` },
    clockOffset: Math.max(...samples),
  });
}

/** Attach before `room:join`: the server sends the current state as soon as the socket is in. */
export function watchLivePlayout(socket: Socket): void {
  socket.off('live:playout', onPlayout);
  socket.on('live:playout', onPlayout);
}

export function resetLivePlayout(): void {
  samples = [];
  useLivePlayout.setState({ playout: null, clockOffset: 0 });
}

/** Media time (ms) the room should be showing right now. */
export function targetMs(): number {
  const { playout, clockOffset } = useLivePlayout.getState();
  if (!playout) return 0;
  return playout.state === 'playing'
    ? playout.posMs + (Date.now() + clockOffset - playout.posAt)
    : playout.posMs;
}

export interface LiveStats {
  liveOffsetMs?: number;
  liveBufferS: number;
  liveWaiting: number;
  liveHeight: number;
}

/** Set by the on-screen (audible) player; read by diagnostics. */
export const liveProbe: { read?: () => LiveStats } = {};

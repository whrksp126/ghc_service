import { api } from './api';
import { nativeBridge, type LiveDestination } from './native';
import { API_URL } from '../config/constants';

/** Where the desktop shell should send a live: segment upload (macOS), or an RTMP ingress. */
export async function liveDestination(slug: string, name: string): Promise<LiveDestination & { ingressId?: string }> {
  const bridge = nativeBridge();
  if (bridge?.live.segmentLive) {
    const { uploadToken } = await api.createLiveSession(slug);
    // The upload runs in the shell's main process, so it needs an absolute address.
    const base = bridge.apiBase || API_URL || window.location.origin;
    return { segment: { apiBase: `${base}/api`, slug, uploadToken, title: name } };
  }
  const { ingress } = await api.createIngress(slug, name);
  return { rtmpUrl: ingress.url, streamKey: ingress.streamKey, ingressId: ingress.ingressId };
}

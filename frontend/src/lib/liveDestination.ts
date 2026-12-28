import { api } from './api';
import { nativeBridge, type LiveDestination } from './native';

/** Where the desktop shell should send a live: the room itself, or an RTMP ingress on older paths. */
export async function liveDestination(slug: string, name: string): Promise<LiveDestination & { ingressId?: string }> {
  if (nativeBridge()?.live.onPublish) return { room: { slug, name } };
  const { ingress } = await api.createIngress(slug, name);
  return { rtmpUrl: ingress.url, streamKey: ingress.streamKey, ingressId: ingress.ingressId };
}

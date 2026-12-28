import { Router, type Request, type Response, type NextFunction } from 'express';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { pipeline } from 'stream';
import { z } from 'zod';
import { Room } from '../models';
import { authMiddleware, signLiveUploadToken, verifyLiveUploadToken } from '../middleware/auth';
import { isLiveLimitReached, LIVE_LIMIT_MESSAGE } from '../services/liveLimit';
import {
  LIVE_VARIANTS, addSegment, endLive, getLive, isEnded, masterPlaylist, mediaPlaylist,
  segmentPath, uploadTempPath,
} from '../services/liveStream';

const MAX_SEGMENT_BYTES = 4 * 1024 * 1024;

const router = Router();

const liveParams = z.object({ slug: z.string().regex(/^[\w-]{1,64}$/), liveId: z.string().uuid() });
const segmentParams = liveParams.extend({
  seq: z.string().regex(/^\d{1,9}$/).transform(Number),
  variant: z.enum(LIVE_VARIANTS),
});
const uploadQuery = z.object({
  dur: z.coerce.number().int().min(1).max(10000),
  disc: z.enum(['0', '1']),
  extra: z.enum(['1']).optional(),
  title: z.string().optional(),
});

router.post('/rooms/:slug/live-session', authMiddleware, async (req, res) => {
  const room = await Room.findOne({
    where: { slug: req.params.slug, owner_id: req.user!.userId, is_active: true },
  });
  if (!room) return res.status(404).json({ error: '방을 찾을 수 없거나 방장이 아닙니다' });
  if (await isLiveLimitReached(room.slug)) return res.status(503).json({ error: LIVE_LIMIT_MESSAGE });
  res.json({ uploadToken: signLiveUploadToken(room.slug) });
});

function uploadAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  let slug: string;
  try {
    slug = verifyLiveUploadToken(header?.startsWith('Bearer ') ? header.slice(7) : '');
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
  if (slug !== req.params.slug) return res.status(403).json({ error: 'Token is for another room' });
  next();
}

router.put('/live/:slug/:liveId/:seq/:variant', uploadAuth, (req, res) => {
  const params = segmentParams.safeParse(req.params);
  const query = uploadQuery.safeParse(req.query);
  const length = Number(req.headers['content-length']);
  if (!params.success || !query.success || !(length > 0)) return res.status(400).json({ error: 'Validation error' });
  if (length > MAX_SEGMENT_BYTES) return res.status(413).json({ error: 'Segment too large' });
  if (isEnded(params.data.liveId)) return res.status(410).json({ error: 'Live ended' });

  const tempPath = uploadTempPath(randomUUID());
  const file = fs.createWriteStream(tempPath);
  pipeline(req, file, (err) => {
    if (err || file.bytesWritten !== length || isEnded(params.data.liveId)) {
      fs.rm(tempPath, { force: true }, () => {});
      if (!res.headersSent && !req.destroyed) res.status(400).json({ error: 'Incomplete upload' });
      return;
    }
    try {
      const { dur, disc, extra, title } = query.data;
      res.json(addSegment({
        ...params.data, durMs: dur, disc: disc === '1', extra: !!extra,
        title: (title || '').trim().slice(0, 60), tempPath,
      }));
    } catch (e) {
      fs.rm(tempPath, { force: true }, () => {});
      console.error('[live] storing segment failed:', e instanceof Error ? e.message : e);
      res.status(500).json({ error: 'Store failed' });
    }
  });
});

router.post('/live/:slug/:liveId/end', uploadAuth, (req, res) => {
  const params = liveParams.safeParse(req.params);
  if (!params.success) return res.status(400).json({ error: 'Validation error' });
  endLive(params.data.slug, params.data.liveId);
  res.json({ success: true });
});

// Playback needs no login: the unguessable liveId is the permission. The desktop app's origin is
// file:// and hls.js sends no credentials, so these allow any origin.
function publicRead(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.removeHeader('Access-Control-Allow-Credentials');
  res.setHeader('Cache-Control', 'no-store');
  next();
}

router.get('/live/:slug/:liveId/:name.m3u8', publicRead, (req, res) => {
  const params = liveParams.safeParse(req.params);
  const live = params.success ? getLive(params.data.slug, params.data.liveId) : undefined;
  const name = String(req.params.name);
  if (!live || !['master', 'main', 'low'].includes(name)) return res.status(404).end();
  res.type('application/vnd.apple.mpegurl')
    .send(name === 'master' ? masterPlaylist() : mediaPlaylist(live, name === 'low'));
});

router.get('/live/:slug/:liveId/:seq/:variant.ts', publicRead, (req, res) => {
  const params = segmentParams.safeParse(req.params);
  if (!params.success || !getLive(params.data.slug, params.data.liveId)) return res.status(404).end();
  const { liveId, seq, variant } = params.data;
  res.type('video/mp2t');
  res.sendFile(
    segmentPath(liveId, seq, variant),
    { cacheControl: false, headers: { 'Cache-Control': 'public, max-age=300, immutable' } },
    (err) => { if (err && !res.headersSent) res.status(404).end(); },
  );
});

export default router;

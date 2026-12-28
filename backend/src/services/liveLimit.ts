import { countOtherLives } from './livekitService';
import { countOtherSegmentLives } from './liveStream';

export const LIVE_LIMIT_MESSAGE = '동시 라이브 송출 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.';

export async function isLiveLimitReached(slug: string): Promise<boolean> {
  const count = (await countOtherLives(slug)) + countOtherSegmentLives(slug);
  return count >= Number(process.env.MAX_CONCURRENT_LIVES || 8);
}

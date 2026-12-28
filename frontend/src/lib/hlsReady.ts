/** The backend answers 404 until the live has enough buffered to play behind the live edge. */
export async function isHlsReady(masterUrl: string, signal: AbortSignal): Promise<boolean> {
  try {
    return (await fetch(masterUrl, { signal })).ok;
  } catch {
    return false;
  }
}

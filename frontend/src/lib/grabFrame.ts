/** The frame a <video> is showing, as a data URL; null when there is none (or it can't be read). */
export function grabFrame(video: HTMLVideoElement): string | null {
  if (!video.videoWidth || video.readyState < 2) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(1280, video.videoWidth);
    canvas.height = Math.round((canvas.width * video.videoHeight) / video.videoWidth);
    canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
  } catch {
    return null;
  }
}

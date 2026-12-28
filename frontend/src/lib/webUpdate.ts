import { create } from 'zustand';
import { useRoomStore } from '../stores/roomStore';
import { useAlwaysOnCamera } from '../services/alwaysOnCamera';

const CHECK_MS = 5 * 60_000;

/** True when a newer web version is installed but this page still runs the old one. */
export const useWebUpdate = create<{ ready: boolean }>(() => ({ ready: false }));

/** This soon after opening the page there is nothing to interrupt yet (the lobby camera restarts itself). */
const JUST_OPENED_MS = 15_000;

const isBusy = () => {
  if (useRoomStore.getState().roomSlug) return true;
  if (performance.now() < JUST_OPENED_MS) return false;
  return useAlwaysOnCamera.getState().isActive || document.activeElement instanceof HTMLInputElement;
};

/**
 * The service worker serves the stored page first and fetches the new version behind it, so a refresh
 * alone still shows the old one. Reload once the new version takes over, unless that would interrupt
 * a call, a camera or typing; then UpdateBanner offers it instead.
 */
export function watchWebUpdates(): void {
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return;

  const reloadIfIdle = () => {
    if (useWebUpdate.getState().ready && !isBusy()) window.location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    useWebUpdate.setState({ ready: true });
    reloadIfIdle();
  });
  useRoomStore.subscribe((s, prev) => {
    if (prev.roomSlug && !s.roomSlug) setTimeout(reloadIfIdle, 1000);
  });

  const check = () => {
    if (document.hidden) return;
    void navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {});
  };
  setInterval(check, CHECK_MS);
  document.addEventListener('visibilitychange', check);
}

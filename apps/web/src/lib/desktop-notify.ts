/** Which daemon notifications become desktop notifications (per browser). */
export type DesktopNotifyKind = 'attention' | 'finished';

export interface DesktopNotifyPrefs {
  enabled: boolean;
  kinds: DesktopNotifyKind[];
}

export const DEFAULT_DESKTOP_NOTIFY: DesktopNotifyPrefs = {
  enabled: false,
  kinds: ['attention', 'finished'],
};

type Level = 'info' | 'success' | 'warning' | 'error';

/** Needs-you and failures are "attention"; finished tasks and deploys are "finished". */
const kindOf = (level: Level): DesktopNotifyKind | null =>
  level === 'warning' || level === 'error' ? 'attention' : level === 'success' ? 'finished' : null;

export const desktopNotifySupported = (): boolean =>
  typeof window !== 'undefined' && 'Notification' in window;

/** Ask the browser for permission; resolves to whether notifications may be shown. */
export async function requestDesktopPermission(): Promise<boolean> {
  if (!desktopNotifySupported()) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  return (await Notification.requestPermission()) === 'granted';
}

/**
 * Show a daemon notification on the desktop when the preferences allow it and the tab is in
 * the background (in-page toasts already cover a visible tab). Clicking focuses the project.
 */
export function showDesktopNotification(
  n: { level: Level; title: string; message?: string; projectId?: string; taskId?: string },
  prefs: DesktopNotifyPrefs,
): void {
  if (!prefs.enabled || !desktopNotifySupported() || Notification.permission !== 'granted') return;
  const kind = kindOf(n.level);
  if (!kind || !prefs.kinds.includes(kind)) return;
  if (document.visibilityState === 'visible') return;
  try {
    const note = new Notification(n.title, {
      body: n.message,
      tag: n.taskId ?? n.projectId ?? n.title, // replaces an older one for the same task
    });
    note.onclick = () => {
      window.focus();
      if (n.projectId) window.location.assign(`/projects/${n.projectId}`);
      note.close();
    };
  } catch {
    // Some browsers only allow notifications from a service worker: skip quietly.
  }
}

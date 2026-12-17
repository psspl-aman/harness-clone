import type { EventPayload } from '@ai-harness/shared';

/** What can be shown on the desktop (chosen per browser in Settings → Notifications). */
export type DesktopNotifyKind = 'attention' | 'approval' | 'finished';

export interface DesktopNotifyPrefs {
  enabled: boolean;
  kinds: DesktopNotifyKind[];
}

export const DEFAULT_DESKTOP_NOTIFY: DesktopNotifyPrefs = {
  enabled: false,
  kinds: ['attention', 'approval', 'finished'],
};

export interface DesktopNote {
  kind: DesktopNotifyKind;
  title: string;
  body?: string;
  /** A newer note with the same tag replaces the older one. */
  tag: string;
  /** Page opened by clicking it. */
  href?: string;
}

const projectHref = (id: string | null | undefined) => (id ? `/projects/${id}` : undefined);

/** Titles of daemon notifications that wait for you; other warnings are routine (a fix round…). */
const WAITS_FOR_YOU =
  /needs you|is ready for your review|changed in |: PR #\d+ closed|^Schedule .*(checks failed|couldn’t run)/i;

/** A daemon notification as a desktop one, or null when it's only worth an in-page toast. */
export function noteFor(n: EventPayload<'notification'>): DesktopNote | null {
  const kind =
    n.level === 'error' || WAITS_FOR_YOU.test(n.title)
      ? 'attention'
      : n.level === 'success'
        ? 'finished'
        : null;
  return (
    kind && {
      kind,
      title: n.title,
      body: n.message,
      tag: n.taskId ?? n.projectId ?? n.title,
      href: projectHref(n.projectId),
    }
  );
}

/** An agent waiting for your OK (it's denied if nobody answers in time). */
export function approvalNote({ approval: a }: EventPayload<'safety.approval'>): DesktopNote | null {
  if (a.status !== 'pending') return null;
  return {
    kind: 'approval',
    title: `An agent needs your OK${a.taskKey ? ` · ${a.taskKey}` : ''}`,
    body: `${a.summary.slice(0, 200)}\n${a.reason}`,
    tag: a.id,
    href: projectHref(a.projectId),
  };
}

/** A deploy that just finished. */
export function deployNote({ deployment: d }: EventPayload<'project.deploy'>): DesktopNote | null {
  if (d.status !== 'success' && d.status !== 'failed') return null;
  const ok = d.status === 'success';
  return {
    kind: ok ? 'finished' : 'attention',
    title: ok ? 'Deployed' : 'Deploy failed',
    body: (ok ? d.url : d.error) ?? undefined,
    tag: d.id,
    href: projectHref(d.projectId),
  };
}

export const desktopNotifySupported = (): boolean =>
  typeof window !== 'undefined' && 'Notification' in window;

/** Ask the browser for permission; resolves to whether notifications may be shown. */
export async function requestDesktopPermission(): Promise<boolean> {
  if (!desktopNotifySupported()) return false;
  if (Notification.permission !== 'default') return Notification.permission === 'granted';
  return (await Notification.requestPermission()) === 'granted';
}

/** Show a note now. Returns false when the browser refuses. */
export function openDesktopNote(note: DesktopNote, navigate?: (href: string) => void): boolean {
  if (!desktopNotifySupported() || Notification.permission !== 'granted') return false;
  try {
    const n = new Notification(note.title, { body: note.body, tag: note.tag });
    n.onclick = () => {
      window.focus();
      if (note.href) navigate?.(note.href);
      n.close();
    };
    return true;
  } catch {
    // Some browsers only allow notifications from a service worker.
    return false;
  }
}

/**
 * Show a note when the preferences allow it and you're not looking at this tab: in-page toasts
 * and the approval card already cover a visible one.
 */
export function notifyDesktop(
  note: DesktopNote | null,
  prefs: DesktopNotifyPrefs,
  navigate: (href: string) => void,
): void {
  if (!note || !prefs.enabled || !prefs.kinds.includes(note.kind)) return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  openDesktopNote(note, navigate);
}

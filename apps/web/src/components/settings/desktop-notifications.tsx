'use client';

import { useReducer, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  desktopNotifySupported,
  openDesktopNote,
  requestDesktopPermission,
  type DesktopNotifyKind,
} from '@/lib/desktop-notify';
import { useUi } from '@/lib/stores';

const KINDS: { kind: DesktopNotifyKind; label: string }[] = [
  { kind: 'attention', label: 'A task needs you or fails, a deploy fails, or a login expires' },
  { kind: 'approval', label: 'An agent is waiting for your approval' },
  { kind: 'finished', label: 'A task finishes or a deploy goes live' },
];

const noSubscription = () => () => {};
const readSupport = () => (desktopNotifySupported() ? Notification.permission : 'unsupported');

/**
 * Desktop notifications for this browser (saved here, immediately): shown when you're not
 * looking at the AI Harness tab.
 */
export function DesktopNotifications() {
  const prefs = useUi((s) => s.desktopNotify);
  const setPrefs = useUi((s) => s.setDesktopNotify);
  // Read in the browser only: the Notification API doesn't exist during server rendering.
  const support = useSyncExternalStore(noSubscription, readSupport, () => 'unknown' as const);
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  const toggle = async (on: boolean) => {
    if (on && !(await requestDesktopPermission())) {
      refresh();
      toast.error('Notifications are blocked', {
        description: 'Allow notifications for this site in your browser, then try again.',
      });
      return;
    }
    setPrefs({ ...prefs, enabled: on });
  };
  const setKind = (kind: DesktopNotifyKind, on: boolean) =>
    setPrefs({
      ...prefs,
      kinds: on ? [...new Set([...prefs.kinds, kind])] : prefs.kinds.filter((k) => k !== kind),
    });

  const test = () => {
    const note = {
      kind: 'finished' as const,
      title: 'AI Harness notifications work',
      body: 'This is what an alert looks like.',
      tag: 'test',
    };
    if (!openDesktopNote(note)) toast.error('Your browser didn’t show the notification');
  };

  return (
    <div className="space-y-3 py-3 first:pt-0">
      <Label className="flex items-start justify-between gap-4 font-normal">
        <span>
          <span className="text-sm font-medium">Desktop notifications</span>
          <span className="text-muted-foreground block text-xs">
            {support === 'unsupported'
              ? 'This browser doesn’t support desktop notifications.'
              : support === 'denied'
                ? 'Blocked in your browser — allow notifications for this site to turn them on.'
                : 'Shown when you’re not looking at AI Harness; keep its tab open. Saved for this browser only.'}
          </span>
        </span>
        <Switch
          aria-label="Desktop notifications"
          checked={prefs.enabled && support === 'granted'}
          disabled={support === 'unsupported'}
          onCheckedChange={(v) => void toggle(v)}
        />
      </Label>
      {prefs.enabled && support === 'granted' && (
        <div className="space-y-2 pl-1">
          {KINDS.map(({ kind, label }) => (
            <Label key={kind} className="flex items-center gap-2 text-sm font-normal">
              <Checkbox
                checked={prefs.kinds.includes(kind)}
                onCheckedChange={(v) => setKind(kind, v === true)}
              />
              {label}
            </Label>
          ))}
          <Button size="sm" variant="outline" onClick={test}>
            Send a test
          </Button>
        </div>
      )}
    </div>
  );
}

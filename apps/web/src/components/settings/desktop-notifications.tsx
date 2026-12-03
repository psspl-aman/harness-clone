'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  desktopNotifySupported,
  requestDesktopPermission,
  type DesktopNotifyKind,
} from '@/lib/desktop-notify';
import { useUi } from '@/lib/stores';

const KINDS: { kind: DesktopNotifyKind; label: string }[] = [
  { kind: 'attention', label: 'A task needs you or fails' },
  { kind: 'finished', label: 'A task finishes or a deploy goes live' },
];

/**
 * Desktop notifications for this browser (saved here, immediately): shown while the
 * AI Harness tab is in the background.
 */
export function DesktopNotifications() {
  const prefs = useUi((s) => s.desktopNotify);
  const setPrefs = useUi((s) => s.setDesktopNotify);
  // Read after mount: the Notification API doesn't exist during server rendering.
  const [support, setSupport] = useState<'unknown' | 'unsupported' | NotificationPermission>(
    'unknown',
  );
  useEffect(() => {
    setSupport(desktopNotifySupported() ? Notification.permission : 'unsupported');
  }, []);

  const toggle = async (on: boolean) => {
    if (on && !(await requestDesktopPermission())) {
      setSupport(desktopNotifySupported() ? Notification.permission : 'unsupported');
      toast.error('Notifications are blocked', {
        description: 'Allow notifications for this site in your browser, then try again.',
      });
      return;
    }
    if (desktopNotifySupported()) setSupport(Notification.permission);
    setPrefs({ ...prefs, enabled: on });
  };
  const setKind = (kind: DesktopNotifyKind, on: boolean) =>
    setPrefs({
      ...prefs,
      kinds: on ? [...new Set([...prefs.kinds, kind])] : prefs.kinds.filter((k) => k !== kind),
    });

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
                : 'Shown while the AI Harness tab is in the background. Saved for this browser only.'}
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
        </div>
      )}
    </div>
  );
}

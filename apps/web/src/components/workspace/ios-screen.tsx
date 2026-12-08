'use client';

import { Loader2, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

const FRAME_GAP_MS = 150;
const RETRY_MS = 2000;

/**
 * A live mirror of an iOS Simulator: frames come from `simctl io screenshot` via the daemon.
 * View-only — unlike Android's adb-backed mirror, there is no scriptable input-injection
 * equivalent for a simulator, so taps/typing aren't forwarded here; interact with the real
 * Simulator window on this Mac instead.
 */
export function IosScreen({ udid, name }: { udid: string; name: string }) {
  const [frame, setFrame] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    let url: string | null = null;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    void (async () => {
      while (!stop) {
        if (document.hidden) {
          await wait(500);
          continue;
        }
        try {
          const res = await fetch(api.mobile.iosScreenUrl(udid), { cache: 'no-store' });
          if (!res.ok) {
            const body = (await res.json().catch(() => null)) as {
              error?: { message?: string };
            } | null;
            throw new Error(body?.error?.message ?? `Screenshot failed (${res.status})`);
          }
          const next = URL.createObjectURL(await res.blob());
          if (stop) {
            URL.revokeObjectURL(next);
            break;
          }
          if (url) URL.revokeObjectURL(url);
          url = next;
          setFrame(next);
          setError(null);
          await wait(FRAME_GAP_MS);
        } catch (e) {
          if (stop) break;
          setError(e instanceof Error ? e.message : String(e));
          await wait(RETRY_MS);
        }
      }
    })();
    return () => {
      stop = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [udid]);

  return (
    <div className="flex h-full min-h-0 flex-col items-center gap-3 p-4">
      <div
        className="ring-primary/40 relative flex min-h-0 flex-1 items-center justify-center rounded-[2rem] border-[6px] border-neutral-800 bg-black"
        data-testid="ios-screen"
      >
        {frame ? (
          <img
            src={frame}
            alt={`${name} screen`}
            draggable={false}
            className="max-h-full max-w-full rounded-[1.6rem] select-none"
          />
        ) : (
          <div className="text-muted-foreground flex h-72 w-40 flex-col items-center justify-center gap-2 p-4 text-center text-xs">
            {error ? (
              <TriangleAlert className="text-warning size-5" />
            ) : (
              <Loader2 className="size-5 animate-spin" />
            )}
            {error ?? `Connecting to ${name}…`}
          </div>
        )}
        {frame && error && (
          <div className="bg-background/90 text-destructive absolute inset-x-3 bottom-3 rounded-md p-2 text-center text-[11px]">
            {error}
          </div>
        )}
      </div>
      <p className="text-muted-foreground text-[11px]">
        View-only — click the real Simulator window on this Mac to interact.
      </p>
    </div>
  );
}

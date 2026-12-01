'use client';

import type { AndroidInput, AndroidKey } from '@ai-harness/shared';
import { ChevronLeft, Circle, Keyboard, Loader2, Square, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';

/** Pause between frames once one has loaded (a screencap itself takes ~200–500 ms). */
const FRAME_GAP_MS = 100;
const RETRY_MS = 2000;
/** A press that moves less than this (device px) is a tap, not a swipe. */
const TAP_SLOP = 12;

const send = (serial: string, input: AndroidInput) =>
  api.mobile.input(serial, input).catch(() => undefined);

/**
 * A live mirror of an Android emulator/phone: frames come from `adb screencap` via the daemon,
 * and clicks, drags, typing and the nav buttons are sent back with `adb shell input`.
 */
export function AndroidScreen({ serial, name }: { serial: string; name: string }) {
  const [frame, setFrame] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const img = useRef<HTMLImageElement>(null);
  const press = useRef<{ x: number; y: number; t: number } | null>(null);
  const typed = useRef('');
  const flush = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Frame loop: fetch the next screenshot as soon as the last one is in (paused while hidden).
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
          const res = await fetch(api.mobile.screenUrl(serial), { cache: 'no-store' });
          if (!res.ok) {
            const body = (await res.json().catch(() => null)) as {
              error?: { message?: string };
            } | null;
            throw new Error(body?.error?.message ?? `Screen capture failed (${res.status})`);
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
      if (flush.current) clearTimeout(flush.current);
    };
  }, [serial]);

  /** Page coordinates → device pixels (the image is shown scaled to fit). */
  const toDevice = (clientX: number, clientY: number) => {
    const el = img.current!;
    const box = el.getBoundingClientRect();
    const sx = el.naturalWidth / box.width;
    const sy = el.naturalHeight / box.height;
    return {
      x: Math.max(0, Math.round((clientX - box.left) * sx)),
      y: Math.max(0, Math.round((clientY - box.top) * sy)),
    };
  };

  const key = (k: AndroidKey) => void send(serial, { type: 'key', key: k });

  const sendTyped = () => {
    flush.current = null;
    const text = typed.current;
    typed.current = '';
    if (text) void send(serial, { type: 'text', text });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const special: Partial<Record<string, AndroidKey>> = {
      Backspace: 'delete',
      Enter: 'enter',
      Escape: 'back',
    };
    const k = special[e.key];
    if (k) {
      e.preventDefault();
      if (flush.current) {
        clearTimeout(flush.current);
        sendTyped();
      }
      return key(k);
    }
    if (e.key.length !== 1) return;
    e.preventDefault();
    // Batch quick typing into one `input text` call.
    typed.current += e.key;
    if (flush.current) clearTimeout(flush.current);
    flush.current = setTimeout(sendTyped, 150);
  };

  return (
    <div className="flex h-full min-h-0 flex-col items-center gap-3 p-4">
      <div
        className="ring-primary/40 relative flex min-h-0 flex-1 items-center justify-center rounded-[2rem] border-[6px] border-neutral-800 bg-black outline-none focus-visible:ring-2"
        tabIndex={0}
        onKeyDown={onKeyDown}
        aria-label={`${name} screen — click to interact, type to send keys`}
        data-testid="android-screen"
      >
        {frame ? (
          <img
            ref={img}
            src={frame}
            alt={`${name} screen`}
            draggable={false}
            className="max-h-full max-w-full cursor-pointer touch-none rounded-[1.6rem] select-none"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              press.current = { ...toDevice(e.clientX, e.clientY), t: performance.now() };
            }}
            onPointerUp={(e) => {
              const start = press.current;
              press.current = null;
              if (!start) return;
              const end = toDevice(e.clientX, e.clientY);
              if (Math.hypot(end.x - start.x, end.y - start.y) < TAP_SLOP) {
                void send(serial, { type: 'tap', x: start.x, y: start.y });
              } else {
                const durationMs = Math.min(5000, Math.max(80, performance.now() - start.t));
                void send(serial, {
                  type: 'swipe',
                  x1: start.x,
                  y1: start.y,
                  x2: end.x,
                  y2: end.y,
                  durationMs: Math.round(durationMs),
                });
              }
            }}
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
      <div className="flex items-center gap-1">
        <Button
          size="icon"
          variant="ghost"
          aria-label="Back"
          title="Back"
          onClick={() => key('back')}
        >
          <ChevronLeft />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Home"
          title="Home"
          onClick={() => key('home')}
        >
          <Circle />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Recent apps"
          title="Recent apps"
          onClick={() => key('recents')}
        >
          <Square />
        </Button>
        <span className="text-muted-foreground ml-2 flex items-center gap-1 text-[11px]">
          <Keyboard className="size-3.5" /> Click the screen, then type
        </span>
      </div>
    </div>
  );
}

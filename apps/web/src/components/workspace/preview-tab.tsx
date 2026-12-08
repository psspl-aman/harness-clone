'use client';

import type { ProjectRunDto, RunDeviceDto } from '@ai-harness/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  ExternalLink,
  Globe,
  Loader2,
  Monitor,
  Play,
  RotateCcw,
  RotateCw,
  Smartphone,
  TabletSmartphone,
  Zap,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, ApiClientError, DAEMON_URL, qk } from '@/lib/api';
import { AndroidScreen } from './android-screen';
import { IosScreen } from './ios-screen';
import { DEVICE_ICON } from './device-picker';
import { useProjectRun } from './run-controls';

/** Viewport presets for previewing a web build as a phone or tablet. */
const FRAMES = {
  responsive: { label: 'Responsive', icon: Monitor, w: 0, h: 0 },
  phone: { label: 'Phone · 393×852', icon: Smartphone, w: 393, h: 852 },
  tablet: { label: 'Tablet · 820×1180', icon: TabletSmartphone, w: 820, h: 1180 },
} as const;
type FrameId = keyof typeof FRAMES;

/** Hot reload / hot restart of a running Flutter app. */
function HotReload({ projectId }: { projectId: string }) {
  const reload = useMutation({
    mutationFn: (full: boolean) => api.runtime.reload(projectId, full),
    onError: (e) =>
      toast.error('Could not hot reload', {
        description: e instanceof ApiClientError ? e.message : String(e),
      }),
  });
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 gap-1 px-2 text-xs"
        title="Hot reload (r) — apply code changes, keeping app state"
        onClick={() => reload.mutate(false)}
        disabled={reload.isPending}
      >
        {reload.isPending ? <Loader2 className="animate-spin" /> : <Zap />} Hot reload
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-7"
        title="Hot restart (R) — restarts the app, losing its state"
        aria-label="Hot restart"
        onClick={() => reload.mutate(true)}
        disabled={reload.isPending}
      >
        <RotateCcw className="size-3.5" />
      </Button>
    </>
  );
}

/** Scales a fixed-size device viewport down to fit the panel. */
function DeviceFrame({ w, h, children }: { w: number; h: number; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      if (e) setSize({ w: e.contentRect.width, h: e.contentRect.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const bezel = 12;
  const scale = size.w
    ? Math.min(1, (size.w - 32) / (w + bezel * 2), (size.h - 32) / (h + bezel * 2))
    : 1;
  return (
    <div ref={box} className="bg-muted/40 relative min-h-0 flex-1 overflow-hidden">
      <div
        className="absolute top-1/2 left-1/2 overflow-hidden rounded-[2.25rem] border-neutral-800 bg-white shadow-xl"
        style={{
          width: w + bezel * 2,
          height: h + bezel * 2,
          borderWidth: bezel,
          transform: `translate(-50%, -50%) scale(${Math.max(scale, 0.1)})`,
        }}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * An app running on a native device: mirrored (Android with adb, iOS Simulator with simctl —
 * view-only, no input forwarding) or in its own window (physical iOS device, desktop). A
 * physical iPhone/iPad genuinely runs the app (see ios-runner.ts's devicectl install/launch
 * path) but has no mirroring/input-forwarding implementation yet — that's a separate,
 * unresolved investigation; this view says so plainly rather than silently showing nothing.
 * Hot reload only applies to Flutter's own device-run, not native Android/iOS/React Native
 * execution, which has no such concept.
 */
function NativeDevicePreview({
  projectId,
  run,
  device,
  isFlutter,
}: {
  projectId: string;
  run: ProjectRunDto;
  device: RunDeviceDto;
  isFlutter: boolean;
}) {
  const Icon = DEVICE_ICON[device.kind];
  const ready = run.status === 'running';
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2 text-xs">
        <Icon className="text-muted-foreground size-3.5" />
        <span className="font-medium">{device.name}</span>
        <span className="text-muted-foreground">
          {ready ? 'running' : run.installTerminalId ? 'installing packages…' : 'building…'}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {ready && isFlutter && <HotReload projectId={projectId} />}
        </span>
      </div>
      {device.kind === 'android' ? (
        <AndroidScreen serial={device.id} name={device.name} />
      ) : device.kind === 'ios' && ready ? (
        <IosScreen udid={device.id} name={device.name} />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
          <div className="bg-muted rounded-full p-3">
            <Icon className="text-muted-foreground size-6" />
          </div>
          <h2 className="font-semibold">
            {ready ? `Running on ${device.name}` : `Building for ${device.name}…`}
          </h2>
          <p className="text-muted-foreground max-w-sm text-sm">
            {device.kind === 'ios'
              ? 'Building for the Simulator — its mirrored screen appears here once the app launches.'
              : device.kind === 'ios-physical'
                ? ready
                  ? 'Running on the physical device itself — screen mirroring and input forwarding from here aren’t implemented yet.'
                  : 'Building and signing for the physical device.'
                : `The app opens in its own window on this machine.${isFlutter ? ' Use Hot reload here after changes.' : ''}`}
            {!ready &&
              ' The first build can take a few minutes — follow it in the Dev server terminal.'}
          </p>
        </div>
      )}
    </div>
  );
}

/** Embedded preview of the running app (URL detected from the dev server's output, editable). */
export function PreviewTab({ projectId, onStart }: { projectId: string; onStart: () => void }) {
  const run = useProjectRun(projectId).data;
  const project = useQuery({
    queryKey: qk.project(projectId),
    queryFn: () => api.projects.get(projectId),
  });
  // A static site (root index.html, no run command) is served by the daemon with no dev server.
  const staticUrl = project.data?.hasStaticSite
    ? `${DAEMON_URL}/api/projects/${projectId}/site/`
    : null;
  const detected = run?.previewUrl ?? staticUrl;
  // The typed URL/override resets whenever the dev server reports a new URL.
  const [override, setOverride] = useState<{
    for: string | null;
    url: string;
    shown: string | null;
  }>({
    for: detected,
    url: detected ?? '',
    shown: detected,
  });
  const current =
    override.for === detected ? override : { for: detected, url: detected ?? '', shown: detected };
  const url = current.url;
  const shown = current.shown;
  const setUrl = (u: string) => setOverride({ ...current, url: u });
  const setShown = (u: string) => setOverride({ ...current, shown: u });
  const [nonce, setNonce] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);

  const [frameChoice, setFrameChoice] = useState<FrameId | null>(null);
  const [landscape, setLandscape] = useState(false);

  const live = run?.status === 'running' || run?.status === 'starting';
  const isFlutter = project.data?.isFlutter ?? false;
  // Flutter web builds default to a phone-sized viewport.
  const frameId: FrameId = frameChoice ?? (isFlutter ? 'phone' : 'responsive');
  const frameDef = FRAMES[frameId];
  if (live && run?.device && run.device.kind !== 'web') {
    return (
      <NativeDevicePreview
        projectId={projectId}
        run={run}
        device={run.device}
        isFlutter={isFlutter}
      />
    );
  }
  const servers = (run?.services ?? []).filter(
    (s) => s.url && (s.status === 'running' || s.status === 'starting'),
  );
  if (!shown) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-10 text-center">
        <div className="bg-muted rounded-full p-3">
          <Globe className="text-muted-foreground size-6" />
        </div>
        <h2 className="font-semibold">No preview yet</h2>
        <p className="text-muted-foreground max-w-sm text-sm">
          {run?.installTerminalId
            ? 'Installing dependencies first — the app starts as soon as they’re in.'
            : live
              ? 'The app is running but hasn’t printed a local URL. Enter it below.'
              : 'Run the project — AI Harness picks up the local URL your dev server prints.'}
        </p>
        <div className="flex gap-2">
          {!live && (
            <Button size="sm" onClick={onStart}>
              <Play /> Run project
            </Button>
          )}
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (/^https?:\/\//.test(url)) setShown(url);
            }}
          >
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="http://localhost:3000"
              className="h-8 w-56 font-mono text-xs"
              aria-label="Preview URL"
            />
            <Button size="sm" variant="outline" type="submit">
              Open
            </Button>
          </form>
        </div>
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <form
        className="flex items-center gap-2 border-b px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (/^https?:\/\//.test(url)) {
            setShown(url);
            setNonce((n) => n + 1);
          }
        }}
      >
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-7"
          aria-label="Reload preview"
          onClick={() => setNonce((n) => n + 1)}
        >
          <RotateCw className="size-3.5" />
        </Button>
        {servers.length > 1 && (
          <div className="flex gap-1" role="tablist" aria-label="Server to preview">
            {servers.map((s) => (
              <Button
                key={s.name}
                type="button"
                size="sm"
                role="tab"
                aria-selected={shown === s.url}
                variant={shown === s.url ? 'secondary' : 'ghost'}
                className="h-7 px-2 text-xs"
                onClick={() => setOverride({ for: detected, url: s.url!, shown: s.url })}
              >
                {s.name}
              </Button>
            ))}
          </div>
        )}
        <Input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          className="h-7 flex-1 font-mono text-xs"
          aria-label="Preview URL"
        />
        <div className="flex" role="radiogroup" aria-label="Preview size">
          {(Object.keys(FRAMES) as FrameId[]).map((f) => {
            const Icon = FRAMES[f].icon;
            return (
              <Button
                key={f}
                type="button"
                size="icon"
                variant={frameId === f ? 'secondary' : 'ghost'}
                className="size-7"
                role="radio"
                aria-checked={frameId === f}
                aria-label={FRAMES[f].label}
                title={FRAMES[f].label}
                onClick={() => setFrameChoice(f)}
              >
                <Icon className="size-3.5" />
              </Button>
            );
          })}
          {frameDef.w > 0 && (
            <Button
              type="button"
              size="icon"
              variant={landscape ? 'secondary' : 'ghost'}
              className="size-7"
              aria-label="Rotate"
              title="Rotate"
              onClick={() => setLandscape((l) => !l)}
            >
              <RotateCw className="size-3.5 rotate-90" />
            </Button>
          )}
        </div>
        {isFlutter && live && <HotReload projectId={projectId} />}
        <Button asChild size="icon" variant="ghost" className="size-7">
          <a href={shown} target="_blank" rel="noreferrer" aria-label="Open in a new tab">
            <ExternalLink className="size-3.5" />
          </a>
        </Button>
      </form>
      {!live && shown !== staticUrl && (
        <div className="bg-muted text-muted-foreground border-b px-3 py-1.5 text-xs">
          The project isn’t running — the preview may be stale or unreachable.
        </div>
      )}
      {shown === staticUrl && (
        <div className="bg-muted text-muted-foreground border-b px-3 py-1.5 text-xs">
          Static site served from the project folder (index.html).
        </div>
      )}
      {frameDef.w > 0 ? (
        <DeviceFrame
          w={landscape ? frameDef.h : frameDef.w}
          h={landscape ? frameDef.w : frameDef.h}
        >
          <iframe
            key={`${shown}#${nonce}`}
            ref={frame}
            src={shown}
            title="App preview"
            className="size-full bg-white"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
          />
        </DeviceFrame>
      ) : (
        <iframe
          key={`${shown}#${nonce}`}
          ref={frame}
          src={shown}
          title="App preview"
          className="min-h-0 w-full flex-1 bg-white"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
        />
      )}
    </div>
  );
}

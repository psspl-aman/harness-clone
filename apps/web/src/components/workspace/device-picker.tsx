'use client';

import {
  type DeviceKind,
  type FlutterDeviceDto,
  type ProjectDetail,
  type RunDeviceDto,
  WEB_SERVER_DEVICE,
} from '@ai-harness/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Check,
  ChevronDown,
  Globe,
  Loader2,
  Monitor,
  RefreshCw,
  Rocket,
  Smartphone,
  TabletSmartphone,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { api, ApiClientError, qk } from '@/lib/api';
import { WEB_PREVIEW, useDeviceStore, useRunDevice } from './device-store';

export const DEVICE_ICON: Record<DeviceKind, typeof Smartphone> = {
  android: Smartphone,
  ios: TabletSmartphone,
  web: Globe,
  desktop: Monitor,
};

const toRunDevice = (d: FlutterDeviceDto): RunDeviceDto => ({
  id: d.id,
  name: d.name,
  kind: d.kind,
});

/**
 * Where a Flutter project runs: the web preview (phone frame), or an emulator, simulator or
 * plugged-in phone from `flutter devices`. Emulators that aren't running can be booted here.
 * Picking a device while the app runs restarts it there.
 */
export function DevicePicker({
  project,
  live,
  onSwitch,
}: {
  project: ProjectDetail;
  live: boolean;
  onSwitch: (device: RunDeviceDto) => void;
}) {
  const [open, setOpen] = useState(false);
  // An emulator being booted, and how many emulators were online when it was launched.
  const [boot, setBoot] = useState<{ id: string; baseline: number } | null>(null);
  const device = useRunDevice(project.id, true);
  const setDevice = useDeviceStore((s) => s.setDevice);
  const devices = useQuery({
    queryKey: qk.mobileDevices,
    queryFn: api.mobile.devices,
    enabled: open || !!boot,
    staleTime: 15_000,
    // While an emulator boots, poll until it shows up as a device.
    refetchInterval: (q) =>
      boot && (q.state.data?.devices.filter((x) => x.emulator).length ?? 0) <= boot.baseline
        ? 5000
        : false,
  });
  const emulatorsOnline = devices.data?.devices.filter((x) => x.emulator).length ?? 0;
  const booting = boot && emulatorsOnline <= boot.baseline ? boot.id : null;
  const launch = useMutation({
    mutationFn: (id: string) => api.mobile.launchEmulator(id),
    onMutate: (id) => setBoot({ id, baseline: emulatorsOnline }),
    onSuccess: (_r, id) => {
      toast.success('Emulator starting', {
        description: `“${id}” is booting — it appears under Devices once it's ready (about a minute).`,
      });
      // Give up waiting after two minutes.
      setTimeout(() => setBoot((b) => (b?.id === id ? null : b)), 120_000);
    },
    onError: (e) => {
      setBoot(null);
      toast.error('Could not launch the emulator', {
        description: e instanceof ApiClientError ? e.message : String(e),
      });
    },
  });

  const webDefault = /\bweb-server\b/.test(project.commands.run ?? '');
  const current = device ?? (webDefault ? WEB_PREVIEW : null);
  const Icon = current ? DEVICE_ICON[current.kind] : Smartphone;
  const pick = (d: RunDeviceDto) => {
    setDevice(project.id, d);
    if (live && d.id !== current?.id) onSwitch(d);
  };
  const list = (devices.data?.devices ?? []).filter((d) => d.id !== WEB_SERVER_DEVICE);
  const d = devices.data;

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          className="h-8 max-w-44 gap-1.5 px-2 text-xs"
          title="Device the Flutter app runs on"
          data-testid="device-picker"
        >
          {booting ? <Loader2 className="animate-spin" /> : <Icon />}
          <span className="truncate">{current?.name ?? 'Default device'}</span>
          <ChevronDown className="opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
          Run the Flutter app on
        </DropdownMenuLabel>
        <DeviceItem
          device={WEB_PREVIEW}
          detail="In the Preview tab, in a phone frame"
          selected={current?.id === WEB_SERVER_DEVICE}
          onSelect={() => pick(WEB_PREVIEW)}
        />
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-muted-foreground flex items-center text-xs font-normal">
          <span className="flex-1">Devices</span>
          <button
            type="button"
            className="hover:text-foreground"
            aria-label="Refresh devices"
            onClick={(e) => {
              e.preventDefault();
              void devices.refetch();
            }}
          >
            <RefreshCw className={devices.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />
          </button>
        </DropdownMenuLabel>
        {devices.isPending ? (
          <p className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs">
            <Loader2 className="size-3.5 animate-spin" /> Asking Flutter for devices…
          </p>
        ) : list.length ? (
          list.map((x) => (
            <DeviceItem
              key={x.id}
              device={toRunDevice(x)}
              detail={[
                x.emulator ? 'Emulator' : x.kind === 'web' ? 'Browser' : 'Device',
                x.sdk,
                x.kind === 'android' && !d?.adb ? 'no adb — runs in its own window' : null,
              ]
                .filter(Boolean)
                .join(' · ')}
              selected={current?.id === x.id}
              onSelect={() => pick(toRunDevice(x))}
            />
          ))
        ) : (
          <p className="text-muted-foreground px-2 py-1.5 text-xs">
            No emulator or phone connected.
          </p>
        )}
        {!!d?.emulators.length && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
              Start an emulator
            </DropdownMenuLabel>
            {d.emulators.map((e) => (
              <DropdownMenuItem
                key={e.id}
                disabled={launch.isPending || booting === e.id}
                onSelect={(ev) => {
                  ev.preventDefault();
                  launch.mutate(e.id);
                }}
              >
                {booting === e.id ? <Loader2 className="animate-spin" /> : <Rocket />}
                <span className="flex-1 truncate">{e.name}</span>
                <span className="text-muted-foreground text-[11px]">{e.platform}</span>
              </DropdownMenuItem>
            ))}
          </>
        )}
        {(d?.error || (d && !d.adb)) && (
          <>
            <DropdownMenuSeparator />
            <p className="text-muted-foreground px-2 py-1.5 text-[11px] leading-snug">
              {d.error ??
                'Install the Android SDK (platform-tools) to mirror Android screens in the Preview tab.'}
            </p>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DeviceItem({
  device,
  detail,
  selected,
  onSelect,
}: {
  device: RunDeviceDto;
  detail: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const Icon = DEVICE_ICON[device.kind];
  return (
    <DropdownMenuItem onSelect={onSelect} className="items-start">
      <Icon className="mt-0.5" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{device.name}</span>
        {detail && <span className="text-muted-foreground truncate text-[11px]">{detail}</span>}
      </span>
      {selected && <Check className="mt-0.5" />}
    </DropdownMenuItem>
  );
}

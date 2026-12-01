'use client';

import {
  type AndroidDeviceDto,
  type DeviceKind,
  type IosPhysicalDeviceDto,
  type ProjectDetail,
  type RunDeviceDto,
  type SimulatorDto,
  WEB_SERVER_DEVICE,
} from '@ai-harness/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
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
import {
  deviceCapabilityFor,
  WEB_PREVIEW,
  useDeviceStore,
  type DeviceCapability,
} from './device-store';

export const DEVICE_ICON: Record<DeviceKind, typeof Smartphone> = {
  android: Smartphone,
  ios: TabletSmartphone,
  'ios-physical': Smartphone,
  web: Globe,
  desktop: Monitor,
};

/**
 * One normalized device list, whatever framework/backend it actually comes from — so the
 * picker UI itself only has to be written once. Flutter keeps its exact existing data flow
 * (query key, staleTime, boot-polling, launchEmulator) unchanged; Android and iOS are thinner,
 * read-only lists with no "start an emulator" affordance in this pass (see the WS-3 gap this
 * closes vs. what's still open, reported alongside the implementation).
 */
interface DeviceList {
  devices: RunDeviceDto[];
  isPending: boolean;
  isFetching: boolean;
  /** A missing prerequisite or list-command failure — shown instead of "no devices". */
  prerequisiteError: string | null;
  refetch: () => void;
  emulators: { id: string; name: string; platform: string }[];
  launch: ((id: string) => void) | null;
  launchingId: string | null;
}

function useFlutterDeviceList(open: boolean): DeviceList {
  const [boot, setBoot] = useState<{ id: string; baseline: number } | null>(null);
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
  const launchMutation = useMutation({
    mutationFn: (id: string) => api.mobile.launchEmulator(id),
    onMutate: (id) => setBoot({ id, baseline: emulatorsOnline }),
    onSuccess: (_r, id) => {
      toast.success('Emulator starting', {
        description: `"${id}" is booting — it appears under Devices once it's ready (about a minute).`,
      });
      setTimeout(() => setBoot((b) => (b?.id === id ? null : b)), 120_000);
    },
    onError: (e) => {
      setBoot(null);
      toast.error('Could not launch the emulator', {
        description: e instanceof ApiClientError ? e.message : String(e),
      });
    },
  });
  return {
    devices: (devices.data?.devices ?? [])
      .filter((d) => d.id !== WEB_SERVER_DEVICE)
      .map((d) => ({ id: d.id, name: d.name, kind: d.kind })),
    isPending: devices.isPending,
    isFetching: devices.isFetching,
    prerequisiteError: devices.data?.error ?? null,
    refetch: () => void devices.refetch(),
    emulators: devices.data?.emulators ?? [],
    launch: (id) => launchMutation.mutate(id),
    launchingId: booting,
  };
}

function useAndroidDeviceList(open: boolean): DeviceList {
  const devices = useQuery({
    queryKey: qk.androidDevices,
    queryFn: api.mobile.androidDevices,
    enabled: open,
    staleTime: 5_000,
  });
  const d = devices.data;
  return {
    // The backend's own error already distinguishes "adb not found" from a command failure.
    devices: (d?.devices ?? []).map((x: AndroidDeviceDto) => ({
      id: x.serial,
      name: x.model ?? x.serial,
      kind: 'android',
    })),
    isPending: devices.isPending,
    isFetching: devices.isFetching,
    prerequisiteError: d?.error ?? null,
    refetch: () => void devices.refetch(),
    emulators: [],
    launch: null,
    launchingId: null,
  };
}

/** Simulators (`xcrun simctl`) and physical iPhones/iPads (`xcrun devicectl`) are two entirely
 *  separate device lists/tools — merged here into one picker list. Only *connected* physical
 *  devices are offered (a paired-but-disconnected one would just fail when picked); it
 *  reappears automatically once reconnected, since this list re-fetches on every open. */
function useIosDeviceList(open: boolean): DeviceList {
  const sims = useQuery({
    queryKey: qk.iosSimulators,
    queryFn: api.mobile.iosSimulators,
    enabled: open,
    staleTime: 5_000,
  });
  const physical = useQuery({
    queryKey: qk.iosPhysicalDevices,
    queryFn: api.mobile.iosPhysicalDevices,
    enabled: open,
    staleTime: 5_000,
  });
  const errorOf = (q: typeof sims | typeof physical) =>
    q.isError ? (q.error instanceof ApiClientError ? q.error.message : String(q.error)) : null;
  return {
    devices: [
      ...(sims.data ?? []).map((x: SimulatorDto) => ({
        id: x.udid,
        name: x.name,
        kind: 'ios' as const,
      })),
      ...(physical.data ?? [])
        .filter((x: IosPhysicalDeviceDto) => x.connected)
        .map((x: IosPhysicalDeviceDto) => ({
          id: x.identifier,
          name: x.name,
          kind: 'ios-physical' as const,
        })),
    ],
    isPending: sims.isPending || physical.isPending,
    isFetching: sims.isFetching || physical.isFetching,
    prerequisiteError: errorOf(sims) ?? errorOf(physical),
    refetch: () => {
      void sims.refetch();
      void physical.refetch();
    },
    emulators: [],
    launch: null,
    launchingId: null,
  };
}

function useDeviceList(capability: DeviceCapability | null, open: boolean): DeviceList {
  // Hooks can't be called conditionally, so all three always run — each is itself disabled
  // (enabled: open) unless it's the one actually in use, so only one ever fetches.
  const flutter = useFlutterDeviceList(open && capability?.kind === 'flutter');
  const android = useAndroidDeviceList(open && capability?.kind === 'android');
  const ios = useIosDeviceList(open && capability?.kind === 'ios');
  if (capability?.kind === 'android') return android;
  if (capability?.kind === 'ios') return ios;
  return flutter;
}

/**
 * Where a device-capable project runs: the web preview (Flutter only, in a phone frame), or a
 * device/emulator/simulator from the framework-appropriate list (Flutter via `flutter
 * devices`, Android/React Native via `adb devices -l`, iOS via `xcrun simctl` and, for a
 * connected physical iPhone/iPad, `xcrun devicectl`). An Android emulator is distinguished from
 * a physical device by its `emulator-<port>` serial; an iOS entry's `kind` ('ios' vs.
 * 'ios-physical') says which of the two it is. Picking a device while the app runs restarts it
 * there.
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
  const capability = deviceCapabilityFor(project);
  const list = useDeviceList(capability, open);
  const device = useDeviceStore((s) => s.byProject[project.id] ?? null);
  const setDevice = useDeviceStore((s) => s.setDevice);

  if (!capability) return null;

  const webDefault =
    capability.kind === 'flutter' && /\bweb-server\b/.test(project.commands.run ?? '');
  const current = device ?? (webDefault ? WEB_PREVIEW : null);
  const Icon = current ? DEVICE_ICON[current.kind] : Smartphone;
  const pick = (d: RunDeviceDto) => {
    setDevice(project.id, d);
    if (live && d.id !== current?.id) onSwitch(d);
  };

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          className="h-8 max-w-44 gap-1.5 px-2 text-xs"
          title={`Device the ${capability.label} app runs on`}
          data-testid="device-picker"
        >
          {list.launchingId ? <Loader2 className="animate-spin" /> : <Icon />}
          <span className="truncate">{current?.name ?? 'Default device'}</span>
          <ChevronDown className="opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
          Run the {capability.label} app on
        </DropdownMenuLabel>
        {capability.kind === 'flutter' && (
          <>
            <DeviceItem
              device={WEB_PREVIEW}
              detail="In the Preview tab, in a phone frame"
              selected={current?.id === WEB_SERVER_DEVICE}
              onSelect={() => pick(WEB_PREVIEW)}
            />
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuLabel className="text-muted-foreground flex items-center text-xs font-normal">
          <span className="flex-1">Devices</span>
          <button
            type="button"
            className="hover:text-foreground"
            aria-label="Refresh devices"
            onClick={(e) => {
              e.preventDefault();
              list.refetch();
            }}
          >
            <RefreshCw className={list.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />
          </button>
        </DropdownMenuLabel>
        {list.isPending ? (
          <p className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs">
            <Loader2 className="size-3.5 animate-spin" /> Looking for devices…
          </p>
        ) : list.devices.length ? (
          list.devices.map((x) => (
            <DeviceItem
              key={x.id}
              device={x}
              detail={deviceDetail(capability, x)}
              selected={current?.id === x.id}
              onSelect={() => pick(x)}
            />
          ))
        ) : (
          <p className="text-muted-foreground px-2 py-1.5 text-xs">
            {capability.kind === 'ios'
              ? 'No simulator or connected physical device available. Create a simulator in Xcode (Window → Devices and Simulators), or connect and trust an iPhone/iPad.'
              : capability.kind === 'android'
                ? 'No emulator or phone connected. Start one, or plug in a phone with USB debugging on.'
                : 'No emulator or phone connected.'}
          </p>
        )}
        {!!list.emulators.length && list.launch && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
              Start an emulator
            </DropdownMenuLabel>
            {list.emulators.map((e) => (
              <DropdownMenuItem
                key={e.id}
                disabled={list.launchingId === e.id}
                onSelect={(ev) => {
                  ev.preventDefault();
                  list.launch!(e.id);
                }}
              >
                {list.launchingId === e.id ? <Loader2 className="animate-spin" /> : <Rocket />}
                <span className="flex-1 truncate">{e.name}</span>
                <span className="text-muted-foreground text-[11px]">{e.platform}</span>
              </DropdownMenuItem>
            ))}
          </>
        )}
        {list.prerequisiteError && (
          <>
            <DropdownMenuSeparator />
            <div className="text-muted-foreground flex items-start gap-2 px-2 py-1.5 text-[11px] leading-snug">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>{list.prerequisiteError}</span>
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function deviceDetail(capability: DeviceCapability, x: RunDeviceDto): string {
  if (capability.kind === 'ios') return x.kind === 'ios-physical' ? 'Physical device' : 'Simulator';
  if (capability.kind === 'android') {
    // The underlying list already distinguishes these; re-derive the label from the id's
    // convention here too, since DeviceItem only gets the normalized {id, name, kind}.
    return /^emulator-\d+$/.test(x.id) ? 'Emulator' : 'Physical device';
  }
  return x.kind === 'web' ? 'Browser' : 'Device';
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

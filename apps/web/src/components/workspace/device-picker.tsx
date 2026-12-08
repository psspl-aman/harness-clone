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
  Info,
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
  /** Missing prerequisite(s) or list-command failure(s) — shown alongside/instead of devices. */
  prerequisiteErrors: string[];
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
    prerequisiteErrors: devices.data?.error ? [devices.data.error] : [],
    refetch: () => void devices.refetch(),
    emulators: devices.data?.emulators ?? [],
    launch: (id) => launchMutation.mutate(id),
    launchingId: booting,
  };
}

function useAndroidDeviceList(open: boolean): DeviceList {
  const [boot, setBoot] = useState<{ id: string; baseline: number } | null>(null);
  const devices = useQuery({
    queryKey: qk.androidDevices,
    queryFn: api.mobile.androidDevices,
    enabled: open || !!boot,
    staleTime: 5_000,
    refetchInterval: (q) =>
      boot && (q.state.data?.devices.filter((x) => x.emulator).length ?? 0) <= boot.baseline
        ? 5000
        : false,
  });
  const d = devices.data;
  const emulatorsOnline = d?.devices.filter((x) => x.emulator).length ?? 0;
  const launchingId = boot && emulatorsOnline <= boot.baseline ? boot.id : null;
  const launchMutation = useMutation({
    mutationFn: (name: string) => api.mobile.launchAndroidEmulator(name),
    onMutate: (name) => setBoot({ id: name, baseline: emulatorsOnline }),
    onSuccess: (_r, name) => {
      toast.success('Emulator starting', {
        description: `"${name}" is booting — it appears under Devices once ready.`,
      });
      setTimeout(() => setBoot((b) => (b?.id === name ? null : b)), 120_000);
    },
    onError: (e) => {
      setBoot(null);
      toast.error('Could not launch the emulator', {
        description: e instanceof ApiClientError ? e.message : String(e),
      });
    },
  });
  return {
    // The backend's own error already distinguishes "adb not found" from a command failure.
    devices: (d?.devices ?? []).map((x: AndroidDeviceDto) => ({
      id: x.serial,
      name: x.model ?? x.serial,
      kind: 'android',
    })),
    isPending: devices.isPending,
    isFetching: devices.isFetching,
    prerequisiteErrors: d?.error ? [d.error] : [],
    refetch: () => void devices.refetch(),
    emulators: (d?.emulators ?? []).map((e) => ({ id: e.name, name: e.name, platform: 'android' })),
    launch: (name) => launchMutation.mutate(name),
    launchingId,
  };
}

/** Simulators (`xcrun simctl`) and physical iPhones/iPads (`xcrun devicectl`) are two entirely
 *  separate device lists/tools — merged here into one picker list. Only *connected* physical
 *  devices are offered (a paired-but-disconnected one would just fail when picked); it
 *  reappears automatically once reconnected, since this list re-fetches on every open. */
function useIosDeviceList(open: boolean): DeviceList {
  const [bootingId, setBootingId] = useState<string | null>(null);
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
  const bootMutation = useMutation({
    mutationFn: (udid: string) => api.mobile.bootIosSimulator(udid),
    onMutate: (udid) => setBootingId(udid),
    onSuccess: (res) => {
      setBootingId(null);
      void sims.refetch();
      toast.success(res.alreadyBooted ? 'Simulator already booted' : 'Simulator booting', {
        description: res.alreadyBooted
          ? 'The selected iOS Simulator is ready.'
          : 'The iOS Simulator is booting and ready to target.',
      });
    },
    onError: (e) => {
      setBootingId(null);
      toast.error('Could not boot the simulator', {
        description: e instanceof ApiClientError ? e.message : String(e),
      });
    },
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
    prerequisiteErrors: [...new Set([errorOf(sims), errorOf(physical)].filter((e): e is string => !!e))],
    refetch: () => {
      void sims.refetch();
      void physical.refetch();
    },
    emulators: (sims.data ?? [])
      .filter((s) => s.state !== 'Booted')
      .map((s) => ({ id: s.udid, name: s.name, platform: s.runtime })),
    launch: (udid) => bootMutation.mutate(udid),
    launchingId: bootingId,
  };
}

function useReactNativeDeviceList(open: boolean): DeviceList {
  const [bootAndroid, setBootAndroid] = useState<{ id: string; baseline: number } | null>(null);
  const [bootingSim, setBootingSim] = useState<string | null>(null);
  const caps = useQuery({
    queryKey: qk.hostCapabilities,
    queryFn: api.mobile.hostCapabilities,
    enabled: open,
    staleTime: Infinity,
  });
  const isMac = caps.data?.platform === 'darwin';
  const android = useQuery({
    queryKey: qk.androidDevices,
    queryFn: api.mobile.androidDevices,
    enabled: open || !!bootAndroid,
    staleTime: 5_000,
    refetchInterval: (q) =>
      bootAndroid &&
      (q.state.data?.devices.filter((x) => x.emulator).length ?? 0) <= bootAndroid.baseline
        ? 5000
        : false,
  });
  const sims = useQuery({
    queryKey: qk.iosSimulators,
    queryFn: api.mobile.iosSimulators,
    enabled: open && isMac,
    staleTime: 5_000,
  });
  const emulatorsOnline = android.data?.devices.filter((x) => x.emulator).length ?? 0;
  const androidLaunchingId =
    bootAndroid && emulatorsOnline <= bootAndroid.baseline ? `android:${bootAndroid.id}` : null;
  const launchMutation = useMutation({
    mutationFn: async (target: string) => {
      if (target.startsWith('ios:')) {
        const res = await api.mobile.bootIosSimulator(target.slice('ios:'.length));
        return { kind: 'ios' as const, id: target, alreadyBooted: res.alreadyBooted };
      }
      const name = target.slice('android:'.length);
      await api.mobile.launchAndroidEmulator(name);
      return { kind: 'android' as const, id: target };
    },
    onMutate: (target) => {
      if (target.startsWith('ios:')) {
        setBootingSim(target);
      } else {
        setBootAndroid({ id: target.slice('android:'.length), baseline: emulatorsOnline });
      }
    },
    onSuccess: (res) => {
      if (res.kind === 'ios') {
        setBootingSim(null);
        void sims.refetch();
        toast.success(res.alreadyBooted ? 'Simulator already booted' : 'Simulator booting', {
          description: res.alreadyBooted
            ? 'The selected iOS Simulator is ready.'
            : 'The iOS Simulator is booting and ready to target.',
        });
      } else {
        const name = res.id.slice('android:'.length);
        toast.success('Emulator starting', {
          description: `"${name}" is booting — it appears under Devices once ready.`,
        });
        setTimeout(() => setBootAndroid((b) => (b?.id === name ? null : b)), 120_000);
      }
    },
    onError: (e) => {
      setBootAndroid(null);
      setBootingSim(null);
      toast.error('Could not start device', {
        description: e instanceof ApiClientError ? e.message : String(e),
      });
    },
  });
  const simErr = sims.isError
    ? sims.error instanceof ApiClientError
      ? sims.error.message
      : String(sims.error)
    : null;
  // Physical iOS devices are excluded for React Native/Expo (Simulator + Android only).
  return {
    devices: [
      ...(android.data?.devices ?? []).map((x: AndroidDeviceDto) => ({
        id: x.serial,
        name: x.model ?? x.serial,
        kind: 'android' as const,
      })),
      ...(isMac
        ? (sims.data ?? []).map((x: SimulatorDto) => ({
            id: x.udid,
            name: x.name,
            kind: 'ios' as const,
          }))
        : []),
    ],
    isPending: android.isPending || (isMac && sims.isPending),
    isFetching: android.isFetching || (isMac && sims.isFetching),
    prerequisiteErrors: [
      android.data?.error ? `Android: ${android.data.error}` : null,
      isMac && simErr ? `iOS: ${simErr}` : null,
    ].filter((e): e is string => !!e),
    refetch: () => {
      void android.refetch();
      if (isMac) void sims.refetch();
    },
    emulators: [
      ...(android.data?.emulators ?? []).map((e) => ({
        id: `android:${e.name}`,
        name: e.name,
        platform: 'android',
      })),
      ...(isMac
        ? (sims.data ?? [])
            .filter((s) => s.state !== 'Booted')
            .map((s) => ({
              id: `ios:${s.udid}`,
              name: s.name,
              platform: s.runtime,
            }))
        : []),
    ],
    launch: (id) => launchMutation.mutate(id),
    launchingId: bootingSim ?? androidLaunchingId,
  };
}

function useDeviceList(capability: DeviceCapability | null, open: boolean): DeviceList {
  // Hooks can't be called conditionally, so all four always run — each is itself disabled
  // (enabled: open) unless it's the one actually in use, so only the active one fetches.
  const flutter = useFlutterDeviceList(open && capability?.kind === 'flutter');
  const android = useAndroidDeviceList(open && capability?.kind === 'android');
  const ios = useIosDeviceList(open && capability?.kind === 'ios');
  const rn = useReactNativeDeviceList(open && capability?.kind === 'react-native');
  if (capability?.kind === 'android') return android;
  if (capability?.kind === 'ios') return ios;
  if (capability?.kind === 'react-native') return rn;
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

  // A managed Expo project has no local ios/ or android/ folder — every device/emulator
  // below would fail a direct native install, so they're filtered out rather than offered
  // as if they worked; a prebuilt project keeps only the platform(s) it actually has a
  // native folder for. Plain React Native/other frameworks are untouched (expo is undefined).
  const expo = capability.expo;
  const devices = expo
    ? list.devices.filter((d) =>
        d.kind === 'android' ? expo.nativeFolders.android : expo.nativeFolders.ios,
      )
    : list.devices;
  const emulators = expo
    ? list.emulators.filter((e) =>
        e.id.startsWith('android:') ? expo.nativeFolders.android : expo.nativeFolders.ios,
      )
    : list.emulators;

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
        {expo && (
          <>
            <div className="mx-2 mb-1.5 space-y-1 rounded-md border border-dashed px-2 py-1.5 text-[11px] leading-snug">
              <p className="flex items-center gap-1.5 font-medium">
                <Info className="size-3.5 shrink-0" />
                {expo.managed ? 'Managed Expo project' : 'Prebuilt Expo project'}
              </p>
              <p className="text-muted-foreground">
                {expo.managed
                  ? 'No local ios/ or android/ folder — a direct native install isn’t available yet. Start Run to launch the dev server, then open it in Expo Go (scan its QR code or visit its URL) for a quick preview. A custom dev client or a true native install needs npx expo prebuild (or EAS Build) first.'
                  : `Has a local ${
                      expo.nativeFolders.ios && expo.nativeFolders.android
                        ? 'ios/ and android/ folder'
                        : expo.nativeFolders.ios
                          ? 'ios/ folder'
                          : 'android/ folder'
                    } — installs like a bare React Native app below.`}
              </p>
            </div>
            <DropdownMenuSeparator />
          </>
        )}
        {!expo?.managed && (
          <>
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
            ) : devices.length ? (
              devices.map((x) => (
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
                {deviceEmptyMessage(capability)}
              </p>
            )}
            {!!emulators.length && list.launch && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
                  {capability.kind === 'ios'
                    ? 'Boot a simulator'
                    : capability.kind === 'react-native'
                      ? 'Start an emulator or simulator'
                      : 'Start an emulator'}
                </DropdownMenuLabel>
                {emulators.map((e) => (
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
          </>
        )}
        {list.prerequisiteErrors.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <div className="space-y-1 px-2 py-1.5">
              {list.prerequisiteErrors.map((err) => (
                <div
                  key={err}
                  className="text-muted-foreground flex items-start gap-2 text-[11px] leading-snug"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{err}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The empty-devices message — narrowed for a prebuilt Expo project with only one native folder. */
function deviceEmptyMessage(capability: DeviceCapability): string {
  if (capability.kind === 'ios')
    return 'No simulator or connected physical device available. Create a simulator in Xcode (Window → Devices and Simulators), or connect and trust an iPhone/iPad.';
  if (capability.kind === 'react-native') {
    const nf = capability.expo?.nativeFolders;
    if (nf && nf.android !== nf.ios)
      return nf.android
        ? 'No Android device/emulator available.'
        : 'No iOS Simulator available.';
    return 'No Android device/emulator or iOS Simulator available.';
  }
  if (capability.kind === 'android')
    return 'No emulator or phone connected. Start one, or plug in a phone with USB debugging on.';
  return 'No emulator or phone connected.';
}

function deviceDetail(capability: DeviceCapability, x: RunDeviceDto): string {
  if (capability.kind === 'ios') return x.kind === 'ios-physical' ? 'Physical device' : 'Simulator';
  if (capability.kind === 'react-native') {
    if (x.kind === 'ios') return 'iOS Simulator';
    return /^emulator-\d+$/.test(x.id) ? 'Android Emulator' : 'Android Device';
  }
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

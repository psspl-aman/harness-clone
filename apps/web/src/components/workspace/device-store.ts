import type { MobileProjectInfo, ProjectDetail, RunDeviceDto } from '@ai-harness/shared';
import { WEB_SERVER_DEVICE } from '@ai-harness/shared';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** Flutter's web server, previewed in the Preview tab's phone frame. */
export const WEB_PREVIEW: RunDeviceDto = {
  id: WEB_SERVER_DEVICE,
  name: 'Web preview',
  kind: 'web',
};

/**
 * Which device list/backend a project's Run device-picker uses — one contract for every
 * framework, rather than a separate UI per framework. `kind` drives both which API the device
 * list comes from and the `kind` sent to the Runner strategy; `label` is just for picker text.
 */
export type DeviceCapabilityKind = 'flutter' | 'android' | 'ios' | 'react-native';
export interface DeviceCapability {
  kind: DeviceCapabilityKind;
  /** e.g. "Flutter", "Android", "React Native", "Expo", "iOS". */
  label: string;
  /**
   * Set only when `label === 'Expo'` — a managed Expo project (no local `ios/`/`android/`
   * folder) can't be installed directly on a device/simulator the way a prebuilt one can;
   * the picker needs this to explain that distinction rather than presenting both the same.
   */
  expo?: { managed: boolean; nativeFolders: { ios: boolean; android: boolean } };
}

const rootMobileProject = (project: ProjectDetail): MobileProjectInfo | null =>
  project.onboardingReport?.mobileProjects?.find((m) => m.path === '.') ?? null;

/** Does this project have a device Run can target, and which framework drives it? */
export function deviceCapabilityFor(project: ProjectDetail): DeviceCapability | null {
  if (project.isFlutter) return { kind: 'flutter', label: 'Flutter' };
  const root = rootMobileProject(project);
  if (!root || root.projectType !== 'app') return null;
  switch (root.framework) {
    case 'Android':
      return { kind: 'android', label: 'Android' };
    case 'React Native':
      return { kind: 'react-native', label: 'React Native' };
    case 'Expo': {
      const nativeFolders = root.nativeFolders ?? { ios: false, android: false };
      const managed = !nativeFolders.ios && !nativeFolders.android;
      return { kind: 'react-native', label: 'Expo', expo: { managed, nativeFolders } };
    }
    case 'iOS (Xcode)':
      return { kind: 'ios', label: 'iOS' };
    default:
      return null;
  }
}

interface DeviceState {
  /** The device each device-capable project runs on; missing → no device picked yet. */
  byProject: Record<string, RunDeviceDto | null>;
  setDevice: (projectId: string, device: RunDeviceDto | null) => void;
}

/** The Run target picked per project, remembered in this browser. */
export const useDeviceStore = create<DeviceState>()(
  persist(
    (set) => ({
      byProject: {},
      setDevice: (projectId, device) =>
        set((s) => ({ byProject: { ...s.byProject, [projectId]: device } })),
    }),
    { name: 'ai-harness.run-devices', storage: createJSONStorage(() => localStorage) },
  ),
);

/** The device Run should use for a project (null when it has no device capability, or no pick yet). */
export function useRunDevice(projectId: string, capable: boolean): RunDeviceDto | null {
  const device = useDeviceStore((s) => s.byProject[projectId] ?? null);
  return capable ? device : null;
}

/**
 * The device to send with Run: the one picked, or — for a Flutter app with no run command
 * yet — the web preview, so Run works out of the box. Native Android/iOS have no such
 * zero-config fallback (there's no "web preview" for them): with nothing picked, Run falls
 * back to the project's own configured run command, same as before device support existed.
 */
export function runDeviceFor(
  project: { isFlutter: boolean; commands: { run?: string | null } },
  picked: RunDeviceDto | null,
): RunDeviceDto | null {
  if (picked) return picked;
  if (project.isFlutter && !project.commands.run?.trim()) return WEB_PREVIEW;
  return null;
}

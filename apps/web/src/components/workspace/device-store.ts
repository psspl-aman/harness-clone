import { type RunDeviceDto, WEB_SERVER_DEVICE } from '@ai-harness/shared';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** Flutter's web server, previewed in the Preview tab's phone frame. */
export const WEB_PREVIEW: RunDeviceDto = {
  id: WEB_SERVER_DEVICE,
  name: 'Web preview',
  kind: 'web',
};

interface DeviceState {
  /** The device each Flutter project runs on; missing → the run command's own target. */
  byProject: Record<string, RunDeviceDto | null>;
  setDevice: (projectId: string, device: RunDeviceDto | null) => void;
}

/** The Run target picked per Flutter project, remembered in this browser. */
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

/** The device Run should use for a project (null for non-Flutter projects or no pick yet). */
export function useRunDevice(projectId: string, isFlutter: boolean): RunDeviceDto | null {
  const device = useDeviceStore((s) => s.byProject[projectId] ?? null);
  return isFlutter ? device : null;
}

/**
 * The device to send with Run: the one picked, or — for a Flutter app with no run command
 * yet — the web preview, so Run works out of the box.
 */
export function runDeviceFor(
  project: { isFlutter: boolean; commands: { run?: string | null } },
  picked: RunDeviceDto | null,
): RunDeviceDto | null {
  if (!project.isFlutter) return null;
  return picked ?? (project.commands.run?.trim() ? null : WEB_PREVIEW);
}

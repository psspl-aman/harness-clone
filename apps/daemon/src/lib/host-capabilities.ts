/**
 * What this host can build/run/test for mobile: Flutter, adb (Android platform-tools), a
 * JDK (Gradle needs one even via the project's own wrapper) and Xcode (macOS only). Checked
 * once per daemon start, not per command, so CommandAdvisor/orchestrator guidance and the UI
 * can warn before an agent or the user attempts a build the host can't do, instead of after
 * it fails partway through.
 *
 * Gradle itself is deliberately not probed here: a project's own `./gradlew`/`gradlew.bat`
 * wrapper is what's actually invoked (see command-advisor.ts's `detectGradlewCommand`), and
 * that's a per-project check, not a host one — this module never assumes a global `gradle`.
 */

import type { HostCapabilitiesDto, HostToolDto } from '@ai-harness/shared';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { which } from '../engines/binary';
import { platformToolsDirs } from '../services/mobile/mobile-service';

const execFileAsync = promisify(execFile);

async function firstLine(bin: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 5000 });
    // `java -version` writes to stderr; most others write to stdout.
    const line = (stdout || stderr).split(/\r?\n/).find((l) => l.trim());
    return line?.trim() ?? null;
  } catch {
    return null;
  }
}

async function probe(
  name: string,
  versionArgs: string[],
  extraDirs: string[],
  missing: string,
): Promise<HostToolDto> {
  const path = await which(name, extraDirs);
  if (!path) return { available: false, version: null, detail: missing };
  const version = await firstLine(path, versionArgs);
  return { available: true, version, detail: null };
}

/** `process.platform`/`process.env`, overridable in tests. */
export async function detectHostCapabilities(
  platform: NodeJS.Platform = process.platform,
): Promise<HostCapabilitiesDto> {
  const [flutter, adb, jdk] = await Promise.all([
    probe(
      'flutter',
      ['--version'],
      [],
      'Flutter SDK not found on PATH — install it and ensure `flutter` runs from a terminal.',
    ),
    probe(
      'adb',
      ['version'],
      platformToolsDirs(),
      'Android platform-tools (adb) not found — install the Android SDK, or set ANDROID_HOME/ANDROID_SDK_ROOT.',
    ),
    probe(
      'java',
      ['-version'],
      [],
      'No JDK found on PATH — native Android builds (including via a project’s own Gradle wrapper) need one.',
    ),
  ]);
  const xcode: HostToolDto =
    platform === 'darwin'
      ? await probe(
          'xcodebuild',
          ['-version'],
          [],
          'Xcode command-line tools not found — run `xcode-select --install`.',
        )
      : {
          available: false,
          version: null,
          detail: 'iOS builds require a macOS host with Xcode — not available on this host.',
        };
  return { platform, flutter, adb, jdk, xcode };
}

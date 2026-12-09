import { statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const LOCKFILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];
/** Files each package manager rewrites at the end of an install (npm, pnpm, yarn berry, yarn classic). */
const INSTALL_RECORDS = [
  '.package-lock.json',
  '.modules.yaml',
  '.yarn-state.yml',
  '.yarn-integrity',
];
/** Package managers write the lockfile and their install record moments apart. */
const SLACK_MS = 2000;

export type InstallEcosystem = 'node' | 'dart' | 'cocoapods';

const stat = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};
const mtime = (path: string) => stat(path)?.mtimeMs ?? null;

/** `dir` and its parents, up to and including the project root. */
function upToRoot(root: string, dir: string): string[] {
  const out: string[] = [];
  for (let d = dir; ; d = dirname(d)) {
    out.push(d);
    if (d === root || relative(root, d).startsWith('..') || dirname(d) === d) return out;
  }
}

/**
 * When the packages serving `dir` were last installed: the nearest `node_modules`
 * (its own, or a hoisted one up to the project root) or a Yarn Plug'n'Play map.
 * Null when nothing has been installed.
 */
function installedAt(root: string, dir: string): number | null {
  for (const d of upToRoot(root, dir)) {
    const pnp = mtime(join(d, '.pnp.cjs'));
    if (pnp !== null) return pnp;
    const modules = join(d, 'node_modules');
    if (!stat(modules)?.isDirectory()) continue;
    for (const record of INSTALL_RECORDS) {
      const t = mtime(join(modules, record));
      if (t !== null) return t;
    }
    return mtime(modules);
  }
  return null;
}

/**
 * Do the Node packages of `dir` need installing? True when nothing is installed
 * or `package.json` / a lockfile changed since the last install; null when `dir`
 * isn't a Node package.
 */
export function nodePackagesStale(root: string, dir: string): boolean | null {
  const manifest = mtime(join(dir, 'package.json'));
  if (manifest === null) return null;
  const installed = installedAt(root, dir);
  if (installed === null) return true;
  const lockfiles = [dir, root].flatMap((d) => LOCKFILES.map((f) => mtime(join(d, f)) ?? 0));
  return Math.max(manifest, ...lockfiles) > installed + SLACK_MS;
}

/**
 * Do Dart/Flutter packages of `dir` need `pub get`? True when `.dart_tool/package_config.json`
 * is missing or older than `pubspec.yaml`/`pubspec.lock`; null when `dir` has no `pubspec.yaml`.
 */
export function dartPackagesStale(dir: string): boolean | null {
  const manifest = mtime(join(dir, 'pubspec.yaml'));
  if (manifest === null) return null;
  const installed = mtime(join(dir, '.dart_tool', 'package_config.json'));
  if (installed === null) return true;
  const lock = mtime(join(dir, 'pubspec.lock')) ?? 0;
  return Math.max(manifest, lock) > installed + SLACK_MS;
}

/**
 * Do CocoaPods dependencies of `dir` (or `join(dir, 'ios')` for React Native/Flutter roots)
 * need `pod install`? Checks `Podfile`/`Podfile.lock` against `Pods/Manifest.lock` on macOS only.
 * Returns null outside Darwin or when no `Podfile` is present.
 */
export function cocoaPodsStale(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): boolean | null {
  if (platform !== 'darwin') return null;
  const dirs = [...new Set([dir, join(dir, 'ios')])];
  let sawPodfile = false;
  for (const d of dirs) {
    const podfile = mtime(join(d, 'Podfile'));
    if (podfile === null) continue;
    sawPodfile = true;
    const installed = mtime(join(d, 'Pods', 'Manifest.lock'));
    if (installed === null) return true;
    const lock = mtime(join(d, 'Podfile.lock')) ?? 0;
    if (Math.max(podfile, lock) > installed + SLACK_MS) return true;
  }
  return sawPodfile ? false : null;
}

const VALUE_FLAGS = new Set([
  '-C',
  '--dir',
  '--prefix',
  '--cwd',
  '--filter',
  '-F',
  '--config',
  '--userconfig',
  '--cache',
]);
const NODE_PMS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

interface SegmentClassification {
  ecosystem: InstallEcosystem | null;
  recognizedPm: boolean;
}

function classifySegment(tokens: string[]): SegmentClassification {
  if (tokens.length === 0) return { ecosystem: null, recognizedPm: false };
  let idx = 0;
  if (tokens[0] === 'corepack' && NODE_PMS.has(tokens[1] ?? '')) {
    idx = 1;
  } else if (tokens[0] === 'fvm' && (tokens[1] === 'flutter' || tokens[1] === 'dart')) {
    idx = 1;
  } else if (tokens[0] === 'bundle' && tokens[1] === 'exec' && tokens[2] === 'pod') {
    idx = 2;
  }
  const bin = tokens[idx]!;
  const rest = tokens.slice(idx + 1);

  if (bin === 'flutter' || bin === 'dart') {
    return {
      ecosystem: rest[0] === 'pub' && rest[1] === 'get' ? 'dart' : null,
      recognizedPm: true,
    };
  }
  if (bin === 'pod') {
    return {
      ecosystem: rest[0] === 'install' ? 'cocoapods' : null,
      recognizedPm: true,
    };
  }
  if (bin === 'npx' && rest[0] === 'pod-install') {
    return { ecosystem: 'cocoapods', recognizedPm: true };
  }
  if (NODE_PMS.has(bin)) {
    let subcmd: string | null = null;
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]!;
      if (tok.startsWith('-')) {
        if (!tok.includes('=') && VALUE_FLAGS.has(tok)) i++;
        continue;
      }
      subcmd = tok;
      break;
    }
    const isInstall =
      bin === 'yarn'
        ? subcmd === null || subcmd === 'install'
        : bin === 'npm'
          ? subcmd === 'install' || subcmd === 'i' || subcmd === 'ci'
          : subcmd === 'install' || subcmd === 'i';
    return { ecosystem: isInstall ? 'node' : null, recognizedPm: true };
  }
  return { ecosystem: null, recognizedPm: false };
}

function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ';') {
      segments.push(command.slice(start, i));
      start = i + 1;
    } else if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      segments.push(command.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  segments.push(command.slice(start));
  return segments
    .map((s) =>
      s
        .trim()
        .replace(/^\(+|\)+$/g, '')
        .trim(),
    )
    .filter(Boolean);
}

function tokenizeSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < seg.length) {
        cur += seg[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < seg.length) {
      cur += seg[++i]!;
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function analyzeCommand(command: string): {
  ecosystems: Set<InstallEcosystem>;
  recognizedPm: boolean;
} {
  const ecosystems = new Set<InstallEcosystem>();
  let recognizedPm = false;
  for (const seg of splitCommandSegments(command)) {
    const tokens = tokenizeSegment(seg);
    const res = classifySegment(tokens);
    if (res.ecosystem) ecosystems.add(res.ecosystem);
    if (res.recognizedPm) recognizedPm = true;
  }
  return { ecosystems, recognizedPm };
}

/** Which package ecosystems a configured install command actually installs. */
export function installEcosystems(command: string): Set<InstallEcosystem> {
  return analyzeCommand(command).ecosystems;
}

/**
 * Should the project's install command run before its servers start?
 * When `installCommand` is omitted, checks Node packages only (backward-compatible default).
 * When `installCommand` is provided, checks only the ecosystems that command actually services.
 */
export function needsInstall(
  root: string,
  dirs: readonly string[],
  installCommand?: string | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const targets = [...new Set([root, ...dirs])];
  if (installCommand === undefined) {
    return targets.some((d) => nodePackagesStale(root, d) === true);
  }
  const command = installCommand?.trim();
  if (!command) return false;
  const { ecosystems, recognizedPm } = analyzeCommand(command);
  if (ecosystems.size === 0 && recognizedPm) {
    // Recognized package-manager non-install command (e.g. `yarn test`, `yarn --cwd web build`).
    return false;
  }
  // Custom/unknown install scripts (e.g. `make setup`) keep the existing Node staleness fallback,
  // while commands naming an ecosystem only run for that ecosystem.
  const targetsToCheck: Set<InstallEcosystem> =
    ecosystems.size > 0 ? ecosystems : new Set<InstallEcosystem>(['node']);
  return targets.some(
    (d) =>
      (targetsToCheck.has('node') && nodePackagesStale(root, d) === true) ||
      (targetsToCheck.has('dart') && dartPackagesStale(d) === true) ||
      (targetsToCheck.has('cocoapods') && cocoaPodsStale(d, platform) === true),
  );
}

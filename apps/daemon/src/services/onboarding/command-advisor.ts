import {
  ProjectServiceSchema,
  Topics,
  type AgentRunResultDto,
  type CommandSuggestionDto,
  type MobileProjectInfo,
  type OnboardingReport,
} from '@ai-harness/shared';
import { eq } from 'drizzle-orm';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db } from '../../db/client';
import { projects, projectSettings } from '../../db/schema';
import type { EngineRegistry } from '../../engines/registry';
import type { EventBus } from '../../events/bus';
import { badRequest, conflict, notFound } from '../../http/errors';
import type { RunRecorder } from '../runs';
import { resolveServiceCwd, tidyServiceCwd } from '../service-folders';
import type { SettingsService } from '../settings';

const TIMEOUT_MS = 5 * 60_000;
/** AI Harness's own daemon and web app. */
const RESERVED_PORTS = [4317, 4318];

const cmd = z
  .string()
  .trim()
  .max(500)
  .nullable()
  .optional()
  .transform((v) => (v ? v : null));

const OutputSchema = z.object({
  install: cmd,
  run: cmd,
  build: cmd,
  test: cmd,
  lint: cmd,
  services: z.array(ProjectServiceSchema).max(8).default([]),
  notes: z.array(z.string().max(500)).max(10).default([]),
});

export interface AdvisorDeps {
  db: Db;
  bus: EventBus;
  engines: EngineRegistry;
  runs: RunRecorder;
  settings: SettingsService;
  log: { warn: (o: unknown, m?: string) => void };
  reservedPorts?: number[];
}

// ─── Mobile-aware guidance ───────────────────────────────────────────────────

export interface NativeFoldersInfo {
  ios: boolean;
  android: boolean;
}
type SwiftProductKind = 'executable' | 'library' | 'unknown';

/** What the mobile-specific guidance block needs — resolved once, before building the prompt. */
export interface PromptMobileContext {
  root: MobileProjectInfo;
  /** Other mobile apps/packages found elsewhere in the tree (metadata only — never given commands). */
  nestedCount: number;
  /** Only computed for React Native / Expo. */
  nativeFolders?: NativeFoldersInfo;
  /** Only computed for Swift Package. */
  swiftProductKind?: SwiftProductKind;
  /**
   * Only computed for Android — the Gradle wrapper invocation usable on *this*
   * host (`'./gradlew'` on POSIX, `'gradlew.bat'` on Windows), or `null` when no
   * wrapper file compatible with the current host is checked in.
   */
  gradlewCommand?: string | null;
}

const exists = async (p: string): Promise<boolean> =>
  stat(p)
    .then(() => true)
    .catch(() => false);

const isRegularFile = async (p: string): Promise<boolean> => {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
};

/**
 * The Gradle wrapper command usable on *this* host, or `null` if there's none —
 * checked live against the real directory. Confirms the candidate is an actual
 * regular file (a directory named `gradlew` doesn't count) and picks the wrapper
 * script for the current OS (`gradlew.bat` on Windows, `gradlew` elsewhere) —
 * never the other platform's, and never a bare `gradle` fallback, which would
 * assume Gradle is installed globally. Never throws: a missing or inaccessible
 * directory just reads as `null`.
 */
export async function detectGradlewCommand(cwd: string): Promise<string | null> {
  if (process.platform === 'win32') {
    return (await isRegularFile(join(cwd, 'gradlew.bat'))) ? 'gradlew.bat' : null;
  }
  return (await isRegularFile(join(cwd, 'gradlew'))) ? './gradlew' : null;
}

/**
 * Whether a React Native / Expo project at `cwd` has local `ios`/`android` native
 * platform folders (bare/prebuilt) as opposed to a purely managed workflow — checked
 * live against the real directory (not the analyzer's possibly-stale snapshot), since
 * `expo prebuild` can add these after the project was last onboarded. Never throws:
 * a missing, inaccessible, or partially generated directory just reads as `false`.
 */
export async function detectNativeFolders(cwd: string): Promise<NativeFoldersInfo> {
  let ios = false;
  try {
    const entries = await readdir(join(cwd, 'ios'));
    ios = entries.some((f) => f.endsWith('.xcodeproj'));
  } catch {
    ios = false;
  }
  const androidCandidates = [
    'android/app/build.gradle',
    'android/app/build.gradle.kts',
    'android/build.gradle',
    'android/build.gradle.kts',
  ];
  let android = false;
  for (const rel of androidCandidates) {
    if (await exists(join(cwd, rel))) {
      android = true;
      break;
    }
  }
  return { ios, android };
}

/** Balanced-bracket content of a `products: [ ... ]` array — never matches outside it. */
function extractProductsSection(text: string): string | null {
  const m = /\bproducts\s*:\s*\[/.exec(text);
  if (!m) return null;
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  while (i < text.length && depth > 0) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']') depth--;
    i++;
  }
  return text.slice(start, depth === 0 ? i - 1 : i);
}

/** How many `#` characters start at `i` — the delimiter count for a Swift raw string. */
function countLeadingHashes(text: string, i: number): number {
  let n = 0;
  while (text[i + n] === '#') n++;
  return n;
}

/**
 * Strips Swift comment and string-literal *content* in a single left-to-right
 * pass — `//` line comments, `/* ... *\/` block comments (Swift nests these, so
 * depth is tracked), raw strings (`#"..."#`, `##"..."##`, `#"""..."""#` and any
 * other pound-count, single-line or triple-quoted), ordinary multiline
 * `"""…"""` strings, and ordinary `"..."` strings — each terminated via
 * `findStringEnd`, so an escaped quote (`\"` in an ordinary/triple-quoted
 * string, `\#"`/`\##"`/… matching a raw string's own pound-count) is never
 * mistaken for, or found to hide, the real closing delimiter — replacing each
 * span with nothing (multiline spans keep their newline count, so line-based
 * reasoning elsewhere stays sane).
 *
 * Doing this as one pass — rather than stripping comments and strings in two
 * separate regex sweeps — is what keeps a `//`/`/* *\/` sequence *inside* a
 * string from being mistaken for a real comment (which would otherwise eat
 * into the code that follows), and a quote character *inside* a comment from
 * being mistaken for the start of a string: whichever token starts at the
 * current position is the one consumed, so nothing sees text that is actually
 * inside the other. This is also what keeps `.executable(`/`.library(` text,
 * or a stray `[`/`]` character, embedded inside a product's own string
 * arguments (e.g. a `name:` value) from being mistaken for real syntax.
 */
/**
 * Index right after the first *unescaped* occurrence of `terminator` at or
 * after `start`, or `text.length` if it's never closed. An "escape" is a
 * backslash followed by exactly `escapeHashes` `#` characters (0 for an
 * ordinary or ordinary-triple-quoted string; the raw string's own pound-count
 * otherwise) plus one more character — that whole token is skipped as a unit,
 * so an escaped quote (`\"`, or `\#"`/`\##"`/… for a raw string) can never
 * itself be mistaken for, or hide a quote run that looks like, the real
 * terminator (e.g. an escaped quote immediately followed by unrelated `#`/`"`
 * characters in the content).
 */
function findStringEnd(
  text: string,
  start: number,
  terminator: string,
  escapeHashes: number,
): number {
  const escapePrefix = '\\' + '#'.repeat(escapeHashes);
  let i = start;
  while (i < text.length) {
    if (text.startsWith(escapePrefix, i)) {
      i += escapePrefix.length + 1; // the introducer plus the one escaped character
      continue;
    }
    if (text.startsWith(terminator, i)) return i + terminator.length;
    i++;
  }
  return text.length;
}

function stripSwiftCommentsAndStrings(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('/*', i)) {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (text.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      out += '\n'.repeat((text.slice(i, j).match(/\n/g) ?? []).length);
      i = j;
      continue;
    }
    if (text.startsWith('//', i)) {
      let j = i + 2;
      while (j < text.length && text[j] !== '\n') j++;
      i = j; // leave the newline itself in place for `out`, picked up next iteration
      continue;
    }
    if (text[i] === '#') {
      const hashes = countLeadingHashes(text, i);
      const afterHashes = i + hashes;
      if (text[afterHashes] === '"') {
        const isTriple = text.startsWith('"""', afterHashes);
        const openLen = (isTriple ? 3 : 1) + hashes;
        const terminator = (isTriple ? '"""' : '"') + '#'.repeat(hashes);
        const end = findStringEnd(text, i + openLen, terminator, hashes);
        out += '\n'.repeat((text.slice(i, end).match(/\n/g) ?? []).length);
        i = end;
        continue;
      }
      // A '#' not opening a raw string (e.g. `#available`, `#if`) is ordinary text.
      out += text[i];
      i++;
      continue;
    }
    if (text.startsWith('"""', i)) {
      const end = findStringEnd(text, i + 3, '"""', 0);
      out += '\n'.repeat((text.slice(i, end).match(/\n/g) ?? []).length);
      i = end;
      continue;
    }
    if (text[i] === '"') {
      i = findStringEnd(text, i + 1, '"', 0);
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

/**
 * Whether a SwiftPM `Package.swift` at `cwd` declares an executable product —
 * scoped to its actual `products:` array. Comments and string-literal content
 * (including raw strings, with comments and strings resolved together in one
 * pass — see `stripSwiftCommentsAndStrings`) are stripped *before* the
 * bracket-balance scan that locates the array, so neither a commented-out
 * mention nor a stray `[`/`]`/`.executable(`/`.library(` sitting inside a
 * string argument can be mistaken for real structure. Never throws: a missing,
 * unreadable, or ambiguous (un-parseable) manifest just reads as `'unknown'`.
 */
async function detectSwiftProductKind(cwd: string): Promise<SwiftProductKind> {
  let text: string;
  try {
    text = await readFile(join(cwd, 'Package.swift'), 'utf8');
  } catch {
    return 'unknown';
  }
  const syntaxOnly = stripSwiftCommentsAndStrings(text);
  const products = extractProductsSection(syntaxOnly);
  if (!products) return 'unknown';
  if (/\.executable\s*\(/.test(products)) return 'executable';
  if (/\.library\s*\(/.test(products)) return 'library';
  return 'unknown';
}

function frameworkGuidance(ctx: PromptMobileContext): string[] {
  const { root } = ctx;
  switch (root.framework) {
    case 'iOS (Xcode)': {
      const schemeNote =
        "Look for a shared scheme under '*.xcodeproj/xcshareddata/xcschemes/' or " +
        "'*.xcworkspace/xcshareddata/xcschemes/' (check both — a workspace can have its own). " +
        'A shared scheme name does not by itself guarantee it builds this app — it could be a ' +
        'test or framework scheme — so only use one for build/test if you can confirm it targets ' +
        'this project.';
      if (root.projectType === 'app') {
        return [
          'This is a native iOS app (Xcode). There is no dev server — "running" it means ' +
            'building and installing on a simulator or device, which requires macOS + Xcode and ' +
            "isn't a single portable shell command.",
          schemeNote,
          'If you can confidently identify an app scheme, you may set build to ' +
            "`xcodebuild build -scheme <scheme> -destination 'generic/platform=iOS Simulator'` " +
            "and test similarly with `xcodebuild test -scheme <scheme> -destination '...'`. " +
            'Otherwise leave build and test null rather than guessing.',
          "Leave 'run' null and 'services' empty regardless — explain in notes how to open and " +
            'run the project in Xcode.',
        ];
      }
      if (root.projectType === 'library') {
        return [
          'This is an iOS framework or library target (Xcode), not a standalone app — it cannot ' +
            'be launched on a simulator or device by itself.',
          schemeNote,
          'If you can confidently identify a scheme for this target, you may set build/test (e.g. ' +
            '`xcodebuild build -scheme <scheme>` / `xcodebuild test -scheme <scheme> ' +
            "-destination '...'`).",
          "Do not set 'run' or mention simulator/device launching — that only applies to an " +
            'installable app, which this is not.',
        ];
      }
      return [
        "This Xcode project's target type (app vs. framework/library) could not be determined " +
          'automatically.',
        "Inspect the target's Product Type in Xcode (or its productType in project.pbxproj) " +
          "before setting build, test or run — if you can't confirm it's an installable app, " +
          'leave build, test and run null and explain the ambiguity in notes rather than guessing.',
      ];
    }
    case 'Android': {
      const gw = ctx.gradlewCommand ?? null;
      const noWrapper =
        "No usable Gradle wrapper was found for this host (checked for 'gradlew'/'gradlew.bat' " +
        'as a regular file). Do not suggest any wrapper-based command, and do not invent a bare ' +
        "'gradle' command either — that would assume Gradle is installed globally, which may " +
        "not hold. Leave 'build' and 'test' null and explain in notes that a Gradle wrapper " +
        'should be added (e.g. via `gradle wrapper`).';
      if (root.projectType === 'app') {
        if (!gw) {
          return [
            'This is a native Android app module.',
            noWrapper,
            "There is no safe single 'run' command without a connected device/emulator in any " +
              "case — leave 'run' null and 'services' empty.",
          ];
        }
        return [
          `This is a native Android app module. Use the project's own Gradle wrapper ('${gw}') ` +
            "— never a bare 'gradle' command, which would assume Gradle is installed globally.",
          `Set build to '${gw} assembleDebug' and test to '${gw} testDebugUnitTest' (unit tests ` +
            "only — 'connectedAndroidTest' needs a running device/emulator).",
          "There is no safe single 'run' command without a connected device/emulator — leave " +
            "'run' null and 'services' empty, and explain in notes how to install and launch it " +
            `(e.g. '${gw} installDebug' then launch from the device, or open in Android Studio) ` +
            'as a separate, manual step from building.',
        ];
      }
      if (root.projectType === 'library') {
        if (!gw) {
          return [
            'This is an Android library module (produces an AAR), not a standalone installable ' +
              'app.',
            noWrapper,
          ];
        }
        return [
          'This is an Android library module (produces an AAR), not a standalone installable app.',
          `The project's Gradle wrapper is present — set build to '${gw} assembleDebug' and ` +
            `test to '${gw} testDebugUnitTest'.`,
          'Do not suggest install/launch instructions — a library module has nothing to install ' +
            'or launch on a device.',
        ];
      }
      if (!gw) {
        return [
          "This Android module's type (application vs. library) could not be determined, and no " +
            "usable Gradle wrapper was found for this host either — avoid assuming it's a " +
            "runnable app or inventing a bare 'gradle' command; leave build, test and run null " +
            'and explain both ambiguities in notes.',
        ];
      }
      return [
        "This Android module's type (application vs. library) could not be determined — avoid " +
          "assuming it's a runnable app. The project's Gradle wrapper is present, so you may set " +
          `build to '${gw} assembleDebug' and test to '${gw} testDebugUnitTest', and explain the ` +
          'type ambiguity in notes.',
      ];
    }
    case 'Flutter': {
      if (root.projectType === 'library') {
        return [
          'This is a Flutter package (no app entrypoint), not a standalone app — set install to ' +
            "'flutter pub get' and test to 'flutter test'; leave 'run' and 'build' null.",
        ];
      }
      const lines = [
        "This is a Flutter app. Set install to 'flutter pub get', test to 'flutter test', and run " +
          "to 'flutter run' (always valid — the Flutter CLI handles device/simulator selection " +
          'itself).',
      ];
      const platforms = root.targetPlatforms;
      if (platforms.length > 1) {
        lines.push(
          "This project supports both iOS and Android — do not silently pick one. Leave 'build' " +
            'null and explain in notes that both `flutter build apk` (Android) and ' +
            "`flutter build ios` (iOS, which needs a codesigning choice this can't infer) are " +
            'valid, letting the user choose.',
        );
      } else if (platforms.length === 1 && platforms[0] === 'android') {
        lines.push("This project only targets Android — set build to 'flutter build apk'.");
      } else if (platforms.length === 1 && platforms[0] === 'ios') {
        lines.push(
          "This project only targets iOS — leave 'build' null (an iOS build needs a codesigning " +
            "choice this can't infer) and mention `flutter build ios` in notes instead.",
        );
      } else {
        lines.push(
          "No local ios/ or android/ platform folder was found — leave 'build' null and mention " +
            '`flutter build apk`/`flutter build ios` in notes once a platform folder exists.',
        );
      }
      return lines;
    }
    case 'React Native': {
      // Library/unknown first: a non-app package must never also see the
      // app-only "set 'run' to Metro" instruction below — that would tell the
      // agent to set a run command and then, separately, not to set one.
      if (root.projectType === 'library') {
        return [
          'react-native/expo is only a peer dependency here — this looks like a reusable native ' +
            'module/library, not a runnable app.',
          "Don't suggest a 'run' command or app-launch instructions; only install/build/test " +
            'make sense here.',
        ];
      }
      if (root.projectType === 'unknown') {
        return [
          'Whether this is a runnable app or a library package could not be determined ' +
            "automatically — be conservative: only set 'install' from the lockfile, leave 'run' " +
            "and 'build' null, and note the ambiguity.",
        ];
      }
      const native = ctx.nativeFolders ?? { ios: false, android: false };
      const lines = [
        "This is a React Native app. Set 'run' to whichever of the project's own package.json " +
          "scripts actually starts the Metro bundler/dev server (commonly named 'start' or " +
          "'dev', but check the real scripts — don't assume) using the package manager the " +
          "lockfile implies (don't assume npm). This is a genuine, portable dev-server process.",
        'Starting Metro does NOT by itself build, install, or launch the native app on any ' +
          'simulator, emulator or device — it only serves the JS bundle. Building and installing ' +
          'the native app is a separate, manual step (e.g. `npx react-native run-ios` / ' +
          '`run-android`, which needs Xcode/Android SDK and a connected simulator/device ' +
          "respectively) — explain this in notes rather than setting it as 'build' or 'run', " +
          "since it isn't a single command safe to automate.",
      ];
      if (native.ios) lines.push('A local ios/ native project exists — building it needs Xcode.');
      if (native.android)
        lines.push('A local android/ native project exists — building it needs the Android SDK.');
      if (!native.ios && !native.android)
        lines.push(
          "No local ios/ or android/ folder was found — a native build isn't possible from " +
            'this checkout as-is (mention this in notes if relevant).',
        );
      return lines;
    }
    case 'Expo': {
      // Same library/unknown-first ordering as React Native, and for the same reason.
      if (root.projectType === 'library') {
        return [
          'expo/react-native is only a peer dependency here — this looks like a library, not a ' +
            'runnable app.',
          "Don't suggest a 'run' command or app-launch instructions.",
        ];
      }
      if (root.projectType === 'unknown') {
        return [
          'Whether this is a runnable app or a library package could not be determined ' +
            "automatically — be conservative: only set 'install' from the lockfile, leave 'run' " +
            "and 'build' null, and note the ambiguity.",
        ];
      }
      const native = ctx.nativeFolders ?? { ios: false, android: false };
      const lines = [
        "This is an Expo app. Set 'run' to whichever of the project's own package.json scripts " +
          "starts the Expo/Metro dev server (commonly 'start', but check the real scripts — " +
          "don't assume), using the package manager the lockfile implies.",
        'Starting it does NOT by itself produce a standalone installable build — with Expo Go or ' +
          'a simulator/emulator the app loads from that same dev server for local development, ' +
          'but a distributable native binary is a separate step.',
      ];
      if (!native.ios && !native.android) {
        lines.push(
          'No local ios/ or android/ folder was found — this is a managed Expo project. ' +
            "Don't invent local Xcode/Gradle build commands; mention EAS Build in notes for a " +
            'distributable native binary.',
        );
      } else {
        const toolchains = [native.ios && 'Xcode', native.android && 'the Android SDK']
          .filter(Boolean)
          .join(' / ');
        const folders = [native.ios && 'an ios/', native.android && 'an android/']
          .filter(Boolean)
          .join(' and ');
        lines.push(
          `This project has ${folders} native platform folder, like a prebuilt/bare Expo app — ` +
            `building it needs ${toolchains}, same as a bare React Native project. Mention this ` +
            'in notes rather than setting an automated build/run command.',
        );
      }
      return lines;
    }
    case 'Swift Package': {
      const lines = [
        "This is a Swift package (SwiftPM), not an installable app. Set build to 'swift build' " +
          "and test to 'swift test'. Install isn't normally a separate step (SwiftPM resolves " +
          'dependencies as part of build), so leave it null unless the project documents ' +
          'something else.',
        "Do not invent a 'run' command or simulator/device language — this is a package, not an " +
          'app.',
      ];
      if (ctx.swiftProductKind === 'executable') {
        lines.push(
          "The package declares an executable product, so you may set 'run' to " +
            '`swift run <target>` (use the actual executable target name from Package.swift).',
        );
      } else {
        lines.push(
          "No executable product was reliably identified in Package.swift — leave 'run' null.",
        );
      }
      return lines;
    }
  }
}

function mobileGuidance(ctx: PromptMobileContext): string {
  const lines = [
    `This project's root (path ".") was detected as a mobile project: ${ctx.root.framework} ` +
      `(${ctx.root.projectType}).`,
    ...frameworkGuidance(ctx),
  ];
  if (ctx.nestedCount > 0) {
    lines.push(
      `This repository also contains ${ctx.nestedCount} other mobile app(s) elsewhere. Mention ` +
        'them briefly in notes only — do not produce install/run/build/test commands for them; ' +
        'this project\'s commands can only describe the root (".") working directory.',
    );
  }
  return `Mobile-specific guidance:\n${lines.map((l) => `- ${l}`).join('\n')}`;
}

/**
 * Resolves the mobile-command context for a project's "Suggest with AI" prompt —
 * `null` for a non-mobile project (or when the root itself isn't mobile), which
 * keeps the prompt byte-for-byte identical to today's for every existing project.
 * Any failure while probing the live filesystem is swallowed and logged rather
 * than failing the whole suggestion run.
 */
export async function buildMobileContext(
  cwd: string,
  report: OnboardingReport | null | undefined,
  log: { warn: (o: unknown, m?: string) => void },
): Promise<PromptMobileContext | null> {
  try {
    const mobileProjects = report?.mobileProjects;
    if (!mobileProjects?.length) return null;
    const root = mobileProjects.find((m) => m.path === '.');
    if (!root) return null;
    const nestedCount = mobileProjects.filter((m) => m.path !== '.').length;
    const ctx: PromptMobileContext = { root, nestedCount };
    if (root.framework === 'React Native' || root.framework === 'Expo') {
      ctx.nativeFolders = await detectNativeFolders(cwd);
    } else if (root.framework === 'Swift Package') {
      ctx.swiftProductKind = await detectSwiftProductKind(cwd);
    } else if (root.framework === 'Android') {
      ctx.gradlewCommand = await detectGradlewCommand(cwd);
    }
    return ctx;
  } catch (err) {
    log.warn({ err }, 'Could not compute mobile command-advisor context; using generic guidance');
    return null;
  }
}

/** The last JSON object in an agent's answer (fenced or bare). */
export function extractJson(text: string): unknown {
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]!);
  for (const c of [...fences].reverse()) {
    try {
      return JSON.parse(c);
    } catch {
      /* try the next candidate */
    }
  }
  const end = text.lastIndexOf('}');
  for (
    let start = text.lastIndexOf('{', end);
    start >= 0;
    start = text.lastIndexOf('{', start - 1)
  ) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      /* widen */
    }
  }
  return null;
}

/** Steps that run once and exit (migrations, seeds, builds, tests…), never a long-running server. */
const ONE_OFF =
  /\b(migrat\w*|seed\w*|build|test|tests|lint|typecheck|tsc|generate|db:push|install|ci)\b/i;
/** Words that mean it does keep running, even if a one-off word appears too ("migrate && start"). */
const LONG_RUNNING = /\b(dev|start|serve|server|watch|preview|up|run\s+-d)\b/i;

/** True when a "service" command looks like a one-off step rather than a server. */
export function isOneOffCommand(command: string): boolean {
  return ONE_OFF.test(command) && !LONG_RUNNING.test(command);
}

/**
 * Parse the agent's answer. `fixCwd` maps each service folder to its stored form (the
 * daemon resolves it against the project; tests can leave it as the identity).
 */
export function parseSuggestion(
  text: string,
  fixCwd: (cwd: string | null | undefined) => string | null = tidyServiceCwd,
) {
  const json = extractJson(text);
  if (!json) return { ok: false as const, error: 'The agent didn’t return the commands as JSON.' };
  const v = OutputSchema.safeParse(json);
  if (!v.success)
    return {
      ok: false as const,
      error: `The agent’s answer didn’t match the expected shape: ${v.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    };
  const out = v.data;
  out.services = out.services.map((s) => ({ ...s, cwd: fixCwd(s.cwd) }));
  // A one-off step listed as a server would exit at once and "crash" Run: keep it as a note.
  const oneOff = out.services.filter((s) => isOneOffCommand(s.command));
  if (oneOff.length) {
    out.services = out.services.filter((s) => !oneOff.includes(s));
    for (const s of oneOff)
      out.notes.push(
        `“${s.name}” (${s.command}${s.cwd ? ` in ${s.cwd}` : ''}) looks like a one-off step, not a server — run it yourself when needed; it isn’t started by Run.`,
      );
    out.notes = out.notes.slice(0, 10);
  }
  // A single, root-level service is just the run command. One with its own working
  // directory stays a structured service instead — run-service.ts spawns it with that
  // `cwd` as a real process option (the same path a multi-service project already uses),
  // rather than flattening it into a shell string (`cd <dir> && …`), which has no safe,
  // injection-proof way to quote an arbitrary directory name.
  if (out.services.length === 1 && !out.services[0]!.cwd) {
    out.run ??= out.services[0]!.command;
    out.services = [];
  }
  const names = new Set<string>();
  out.services = out.services.filter((s) => {
    const k = s.name.toLowerCase();
    if (names.has(k)) return false;
    names.add(k);
    return true;
  });
  return { ok: true as const, data: out };
}

export function prompt(reserved: number[], mobile: PromptMobileContext | null = null): string {
  const base = `You are setting up how to run this project on the user's machine. Read the project (package.json files and their scripts, lockfiles, workspace config, Makefile, docker-compose, Procfile, README, framework config, .env.example) — do not run, install or change anything.

Work out:
- install: the one command that installs all dependencies (for several folders chain them, e.g. \`npm ci && npm --prefix server ci\`). Use the package manager the lockfile implies.
- build, test, lint: the project's real commands (null when there is none).
- How the app runs in development:
  - ONE server (most apps): put its command in "run" and leave "services" empty.
  - SEVERAL processes that must run at the same time (e.g. a frontend + an API, a worker, a database container): list each in "services" with a short name ("web", "api", "worker"…), the command, "cwd" (folder relative to the project root, "" for the root) and the "port" it listens on. Put the user-facing app first. Set "run" to null.
- Ports: every service gets a different port. Never use ${reserved.join(' or ')} (AI Harness uses them). Prefer each tool's default; if two would collide, give one another port and make the command use it (e.g. \`vite --port 5174\`, \`next dev -p 3001\`, or PORT=… where the app reads PORT). If the frontend calls the API, say in notes which env var/URL points at it.
- notes: up to 5 short lines on anything the user must know first (required env vars, a database to start, Node/Python version, the URL to open).

Commands run from the project root with bash, so they may use \`cd dir && …\`, but prefer "cwd". Don't include commands that need sudo or that deploy.

Answer with ONLY this JSON object (no prose):
\`\`\`json
{"install": "…" | null, "run": "…" | null, "build": "…" | null, "test": "…" | null, "lint": "…" | null,
 "services": [{"name": "web", "command": "…", "cwd": "", "port": 5173}],
 "notes": ["…"]}
\`\`\``;
  return mobile ? `${base}\n\n${mobileGuidance(mobile)}` : base;
}

/**
 * "Suggest with AI" for the project's commands: a read-only agent run that
 * reads the code and proposes install/run/build/test/lint commands and, for
 * multi-server apps, one service per process with non-clashing ports.
 * Nothing is saved until the user applies the suggestion.
 */
export class CommandAdvisor {
  private readonly current = new Map<string, CommandSuggestionDto>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly d: AdvisorDeps) {}

  get(projectId: string): CommandSuggestionDto | null {
    return this.current.get(projectId) ?? null;
  }

  dismiss(projectId: string): void {
    this.controllers.get(projectId)?.abort();
    this.current.delete(projectId);
  }

  stop(): void {
    for (const c of this.controllers.values()) c.abort();
  }

  suggest(projectId: string): CommandSuggestionDto {
    const p = this.d.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!p) throw notFound('Project');
    if (this.current.get(projectId)?.status === 'running')
      throw conflict('Already working out the commands');
    const engineId = this.pickEngine(projectId);
    const s: CommandSuggestionDto = {
      projectId,
      status: 'running',
      engineId,
      runId: null,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
      commands: {},
      services: [],
      notes: [],
    };
    this.current.set(projectId, s);
    const ctl = new AbortController();
    this.controllers.set(projectId, ctl);
    void this.execute(s, p.localPath, p.onboardingReport, ctl).finally(() => {
      if (this.controllers.get(projectId) === ctl) this.controllers.delete(projectId);
    });
    this.emit(s);
    return s;
  }

  private async execute(
    s: CommandSuggestionDto,
    cwd: string,
    report: OnboardingReport | null | undefined,
    ctl: AbortController,
  ) {
    const mobile = await buildMobileContext(cwd, report, this.d.log);
    const text = prompt(this.d.reservedPorts ?? RESERVED_PORTS, mobile);
    const runId = this.d.runs.start({
      projectId: s.projectId,
      role: 'planner',
      engineId: s.engineId,
      prompt: text,
      cwd,
    });
    s.runId = runId;
    this.emit(s);
    let result: AgentRunResultDto;
    try {
      result = await this.d.engines.run(
        s.engineId,
        {
          prompt: text,
          cwd,
          permission: 'readonly',
          timeoutMs: TIMEOUT_MS,
          signal: ctl.signal,
          context: { projectId: s.projectId, taskId: null, role: 'planner' },
        },
        this.d.runs.sink(runId),
      );
    } catch (err) {
      result = {
        status: 'failed',
        sessionId: null,
        finalText: '',
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 0,
        exitCode: null,
        error: { kind: 'UNKNOWN', message: (err as Error).message, resetAt: null },
      };
    }
    const parsed =
      result.status === 'succeeded'
        ? parseSuggestion(result.finalText, (c) => resolveServiceCwd(cwd, c))
        : null;
    this.d.runs.finish(runId, result, {
      resultJson: parsed?.ok ? parsed.data : null,
      resultSummary: parsed?.ok ? 'Suggested project commands' : (parsed?.error ?? null),
    });
    // Dismissed (or superseded) while running: drop the result.
    if (this.current.get(s.projectId) !== s) return;
    s.finishedAt = Date.now();
    if (parsed?.ok) {
      const { services, notes, ...commands } = parsed.data;
      Object.assign(s, { status: 'done', commands, services, notes });
    } else {
      s.status = 'failed';
      s.error =
        result.status === 'cancelled'
          ? 'Cancelled.'
          : (parsed?.error ?? result.error?.message ?? 'The agent run failed.');
    }
    this.emit(s);
  }

  private pickEngine(projectId: string): string {
    const ps = this.d.db
      .select({ r: projectSettings.roleEngines })
      .from(projectSettings)
      .where(eq(projectSettings.projectId, projectId))
      .get();
    const preferred = ps?.r.planner ?? this.d.settings.get().defaultEngines.planner;
    const usable = (id: string) => {
      try {
        const e = this.d.engines.get(id);
        return e.installed && e.enabled && e.authStatus === 'ACTIVE';
      } catch {
        return false;
      }
    };
    if (usable(preferred)) return preferred;
    const other = this.d.engines.list().find((e) => usable(e.id));
    if (other) return other.id;
    throw badRequest(
      'No signed-in agent engine is available — log in to one under Agents & Accounts.',
    );
  }

  private emit(s: CommandSuggestionDto) {
    this.d.bus.emit('project.command_suggestion', { suggestion: { ...s } }, [
      Topics.project(s.projectId),
    ]);
  }
}

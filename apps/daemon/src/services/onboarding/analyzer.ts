import type {
  COMMAND_KEYS,
  DetectedCommand,
  MobileProjectInfo,
  MobileTargetPlatform,
  OnboardingReport,
  UnsupportedMobileProjectInfo,
} from '@ai-harness/shared';
import { existsSync } from 'node:fs';
import { opendir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { redactRemote } from '../../lib/paths';
import { PROJECT_DATA_DIR_NAMES } from '../../lib/project-data-dir';
import { git, isRepoRoot } from '../git';
import { FLUTTER_WEB_RUN } from '../mobile/flutter';

type CommandKey = (typeof COMMAND_KEYS)[number];

/** Directories that are never interesting for analysis. */
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'vendor',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
  '.idea',
  '.vscode',
  'bin',
  'obj',
  '.dart_tool',
  'Pods',
  '.build',
  'DerivedData',
  'Carthage',
  '.terraform',
  ...PROJECT_DATA_DIR_NAMES,
]);

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  go: 'Go',
  rs: 'Rust',
  java: 'Java',
  kt: 'Kotlin',
  kts: 'Kotlin',
  scala: 'Scala',
  rb: 'Ruby',
  php: 'PHP',
  cs: 'C#',
  fs: 'F#',
  swift: 'Swift',
  m: 'Objective-C',
  dart: 'Dart',
  c: 'C',
  h: 'C',
  cpp: 'C++',
  cc: 'C++',
  hpp: 'C++',
  ex: 'Elixir',
  exs: 'Elixir',
  erl: 'Erlang',
  hs: 'Haskell',
  clj: 'Clojure',
  lua: 'Lua',
  r: 'R',
  jl: 'Julia',
  zig: 'Zig',
  sol: 'Solidity',
  vue: 'Vue',
  svelte: 'Svelte',
  astro: 'Astro',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  sql: 'SQL',
  sh: 'Shell',
  bash: 'Shell',
  ps1: 'PowerShell',
  tf: 'Terraform',
};
const HOUSEKEEPING_FILES = new Set(['.gitignore', '.gitattributes', '.DS_Store', '.editorconfig']);

/** Markup/style languages are listed but don't define the stack on their own. */
const SECONDARY_LANGS = new Set(['HTML', 'CSS', 'SCSS', 'Shell', 'SQL', 'PowerShell']);

const JS_FRAMEWORKS: [dep: string, label: string][] = [
  ['next', 'Next.js'],
  ['nuxt', 'Nuxt'],
  ['@remix-run/react', 'Remix'],
  ['@sveltejs/kit', 'SvelteKit'],
  ['astro', 'Astro'],
  ['@angular/core', 'Angular'],
  ['vue', 'Vue'],
  ['svelte', 'Svelte'],
  ['solid-js', 'Solid'],
  ['react-native', 'React Native'],
  ['expo', 'Expo'],
  ['electron', 'Electron'],
  ['@tauri-apps/api', 'Tauri'],
  ['react', 'React'],
  ['@nestjs/core', 'NestJS'],
  ['fastify', 'Fastify'],
  ['express', 'Express'],
  ['hono', 'Hono'],
  ['koa', 'Koa'],
  ['vite', 'Vite'],
  ['tailwindcss', 'Tailwind CSS'],
  ['prisma', 'Prisma'],
  ['@prisma/client', 'Prisma'],
  ['drizzle-orm', 'Drizzle'],
  ['typeorm', 'TypeORM'],
  ['mongoose', 'Mongoose'],
  ['graphql', 'GraphQL'],
  ['@trpc/server', 'tRPC'],
  ['vitest', 'Vitest'],
  ['jest', 'Jest'],
  ['@playwright/test', 'Playwright'],
  ['cypress', 'Cypress'],
  ['storybook', 'Storybook'],
];
const PY_FRAMEWORKS: [pattern: RegExp, label: string][] = [
  [/\bdjango\b/i, 'Django'],
  [/\bfastapi\b/i, 'FastAPI'],
  [/\bflask\b/i, 'Flask'],
  [/\bstarlette\b/i, 'Starlette'],
  [/\bsqlalchemy\b/i, 'SQLAlchemy'],
  [/\bpydantic\b/i, 'Pydantic'],
  [/\bpytest\b/i, 'pytest'],
  [/\bcelery\b/i, 'Celery'],
  [/\bstreamlit\b/i, 'Streamlit'],
  [/\btorch\b/i, 'PyTorch'],
  [/\btensorflow\b/i, 'TensorFlow'],
  [/\bpandas\b/i, 'pandas'],
];

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  packageManager?: string;
}

const readText = (p: string) => readFile(p, 'utf8').catch(() => null);
async function readJson<T>(p: string): Promise<T | null> {
  const t = await readText(p);
  if (!t) return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

interface WalkResult {
  files: string[]; // relative paths
  dirs: number;
  truncated: boolean;
  extCounts: Map<string, number>;
}

async function walk(root: string, maxFiles = 20_000, maxDepth = 8): Promise<WalkResult> {
  const res: WalkResult = { files: [], dirs: 0, truncated: false, extCounts: new Map() };
  const queue: [string, number][] = [[root, 0]];
  while (queue.length) {
    const [dir, depth] = queue.shift()!;
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      continue;
    }
    for await (const d of handle) {
      const full = join(dir, d.name);
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name) || (d.name.startsWith('.') && d.name !== '.github')) continue;
        res.dirs++;
        if (depth + 1 <= maxDepth) queue.push([full, depth + 1]);
      } else if (d.isFile()) {
        if (res.files.length >= maxFiles) {
          res.truncated = true;
          continue;
        }
        res.files.push(relative(root, full).split(sep).join('/'));
        const dot = d.name.lastIndexOf('.');
        if (dot > 0) {
          const ext = d.name.slice(dot + 1).toLowerCase();
          res.extCounts.set(ext, (res.extCounts.get(ext) ?? 0) + 1);
        }
      }
    }
  }
  return res;
}

/**
 * Install command and script runner for a package manager. With a lockfile, install
 * from it exactly (`npm ci`, `--frozen-lockfile`…): Run installs before starting, and a
 * plain install can rewrite the lockfile, leaving an uncommitted change in the folder.
 */
function runner(pm: string | undefined, lock: { present: boolean; yarnBerry: boolean }) {
  const frozen = lock.present;
  switch (pm) {
    case 'pnpm':
      return {
        install: frozen ? 'pnpm install --frozen-lockfile' : 'pnpm install',
        script: (s: string) => `pnpm ${s}`,
      };
    case 'yarn':
      return {
        install: !frozen
          ? 'yarn install'
          : lock.yarnBerry
            ? 'yarn install --immutable'
            : 'yarn install --frozen-lockfile',
        script: (s: string) => `yarn ${s}`,
      };
    case 'bun':
      return {
        install: frozen ? 'bun install --frozen-lockfile' : 'bun install',
        script: (s: string) => `bun run ${s}`,
      };
    default:
      return {
        install: frozen ? 'npm ci' : 'npm install',
        script: (s: string) => (s === 'test' || s === 'start' ? `npm ${s}` : `npm run ${s}`),
      };
  }
}

/** The lockfile each JS package manager writes. */
const LOCKFILES: Record<string, string[]> = {
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lockb', 'bun.lock'],
  npm: ['package-lock.json'],
};

/** Evidence read out of an Xcode project's `project.pbxproj` (a text-based plist). */
interface PbxEvidence {
  /** True for an iOS target; false (and excluded) for a macOS-only project. */
  isIOS: boolean;
  hasApp: boolean;
  hasLib: boolean;
}
function parsePbxEvidence(text: string): PbxEvidence {
  const hasIphoneSdk =
    /SDKROOT\s*=\s*iphoneos/.test(text) || /IPHONEOS_DEPLOYMENT_TARGET/.test(text);
  const macOnly = !hasIphoneSdk && /SDKROOT\s*=\s*macosx/.test(text);
  const hasApp = /productType\s*=\s*"com\.apple\.product-type\.application"/.test(text);
  const hasLib =
    /productType\s*=\s*"com\.apple\.product-type\.framework"/.test(text) ||
    /productType\s*=\s*"com\.apple\.product-type\.library\.static"/.test(text);
  return { isIOS: hasIphoneSdk && !macOnly, hasApp, hasLib };
}

/** `.xcodeproj` paths an `.xcworkspace` references, resolved relative to its own directory. */
function workspaceReferencedXcodeprojPaths(wsContentsPath: string, xml: string): string[] {
  const parts = wsContentsPath.split('/');
  const dir = parts.slice(0, -2).join('/'); // drop "X.xcworkspace/contents.xcworkspacedata"
  const refs = [
    ...xml.matchAll(/location\s*=\s*"(?:group|container|self):([^"]+\.xcodeproj)"/g),
  ].map((m) => m[1]!);
  return refs.map((r) => (dir ? `${dir}/${r}` : r));
}

/** A Flutter/React Native project's own `ios/*.xcodeproj` platform folder (by convention). */
function hasConventionalIosFolder(tree: WalkResult, dir: string): boolean {
  const prefix = dir === '.' ? 'ios/' : `${dir}/ios/`;
  return tree.files.some((f) => f.startsWith(prefix) && f.endsWith('.xcodeproj/project.pbxproj'));
}

/** A Flutter/React Native project's own `android/` platform folder (by convention). */
function hasConventionalAndroidFolder(fileSet: Set<string>, dir: string): boolean {
  const p = dir === '.' ? '' : `${dir}/`;
  return (
    fileSet.has(`${p}android/app/build.gradle`) ||
    fileSet.has(`${p}android/app/build.gradle.kts`) ||
    fileSet.has(`${p}android/build.gradle`) ||
    fileSet.has(`${p}android/build.gradle.kts`)
  );
}

/** Push the `ios`/`android` platform folders a project at `dir` owns, so later scans skip them. */
function absorbPlatformFolders(absorbed: string[], dir: string): void {
  const p = dir === '.' ? '' : `${dir}/`;
  absorbed.push(`${p}ios`, `${p}android`);
}
function isAbsorbed(absorbed: string[], dir: string): boolean {
  return absorbed.some((p) => dir === p || dir.startsWith(`${p}/`));
}

function stripGradleComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/** Gradle treats `-`, `_` and `.` in a catalog key as equivalent to the dotted accessor path. */
function normalizeCatalogKey(key: string): string {
  return key.toLowerCase().replace(/[-_.]/g, '.');
}

/**
 * Parses a Gradle version catalog's `[plugins]` table (`gradle/libs.versions.toml`)
 * into normalized-alias → plugin-id, supporting both the table form
 * (`key = { id = "com.android.application", version.ref = "agp" }`) and the
 * shorthand string form (`key = "com.android.application:artifact:1.0"`).
 */
function parseVersionCatalogPlugins(toml: string): Map<string, string> {
  const map = new Map<string, string>();
  const section = toml.match(/\[plugins\]([\s\S]*?)(?=\n\[|$)/)?.[1];
  if (!section) return map;
  const entryPattern = /^([A-Za-z0-9_.-]+)\s*=\s*(\{[^}]*\}|"[^"]*"|'[^']*')/gm;
  for (const m of section.matchAll(entryPattern)) {
    const value = m[2]!;
    const id = (value.match(/id\s*=\s*["']([^"']+)["']/) ?? value.match(/^["']([^"':]+):/))?.[1];
    if (id) map.set(normalizeCatalogKey(m[1]!), id);
  }
  return map;
}

/**
 * Extracts the (balanced-brace) contents of every `plugins { ... }` block in a
 * Gradle file — the only syntactic context where `id(...)`/`alias(...)` actually
 * applies a plugin. A plugin id appearing elsewhere (a `hasPlugin("...")` check,
 * a logged string, an unrelated task) is not a plugin application.
 */
function extractPluginsBlocks(text: string): string {
  const blocks: string[] = [];
  const opener = /\bplugins\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(text))) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') depth--;
      i++;
    }
    blocks.push(text.slice(start, depth === 0 ? i - 1 : i));
    opener.lastIndex = i;
  }
  return blocks.join('\n');
}

/**
 * Start/end offsets of every triple-quoted Groovy string (`"""…"""` / `'''…'''`)
 * in the text — these can legitimately contain a line that *looks* like a
 * standalone `apply plugin: '...'` statement without being one.
 */
function tripleQuotedStringSpans(text: string): [start: number, end: number][] {
  const spans: [number, number][] = [];
  const opener = /"""|'''/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(text))) {
    const delim = m[0];
    const close = text.indexOf(delim, m.index + delim.length);
    const end = close === -1 ? text.length : close + delim.length;
    spans.push([m.index, end]);
    opener.lastIndex = end;
  }
  return spans;
}
function isWithinAnySpan(index: number, spans: [number, number][]): boolean {
  return spans.some(([start, end]) => index >= start && index < end);
}

/**
 * True only for an actual Gradle plugin *application*, not a version-catalog
 * declaration (`id("com.android.application") version "x" apply false`, the
 * standard root-project pattern that makes a plugin available to subprojects
 * without applying it there), never for a reference inside a comment or outside
 * a `plugins { ... }` block, and — when `catalogAliases` is given — resolving
 * `alias(libs.plugins.x.y)` the same way, through `gradle/libs.versions.toml`.
 */
function gradleAppliesPlugin(
  text: string,
  pluginId: 'com.android.application' | 'com.android.library',
  catalogAliases: Map<string, string> = new Map(),
): boolean {
  const clean = stripGradleComments(text);
  const idEscaped = pluginId.replace(/\./g, '\\.');
  // Legacy Groovy `apply plugin: '...'` is a standalone statement, not nested in
  // `plugins {}`, and always applies immediately — no "apply false" form exists for it.
  // Anchored to the whole line so a match inside a string literal or logging call
  // (e.g. `println("... apply plugin: '...' ...")`) is never mistaken for one — and
  // rejected outright when that line sits inside a multiline `"""…"""`/`'''…'''`
  // string, where an entire line can otherwise look like a standalone statement.
  const legacyPattern = new RegExp(
    `^[ \\t]*apply\\s+plugin\\s*:\\s*["']${idEscaped}["']\\s*;?\\s*$`,
    'gm',
  );
  const tripleQuoteSpans = tripleQuotedStringSpans(clean);
  for (const m of clean.matchAll(legacyPattern)) {
    if (!isWithinAnySpan(m.index, tripleQuoteSpans)) return true;
  }

  const pluginsBlocks = extractPluginsBlocks(clean);
  if (!pluginsBlocks) return false;

  const appliesAt = (afterIndex: number): boolean => {
    const tail =
      pluginsBlocks
        .slice(afterIndex, afterIndex + 200)
        .split(/\bid\s*\(|\balias\s*\(|\n\s*\}/)[0] ?? '';
    return !/apply\s*\(?\s*false/.test(tail);
  };

  // Plugins-DSL `id(...)`/`id '...'` — may be followed by `apply false` / `.apply(false)`.
  const idPattern = new RegExp(`id\\s*\\(?\\s*["']${idEscaped}["']\\s*\\)?`, 'g');
  for (const m of pluginsBlocks.matchAll(idPattern)) {
    if (appliesAt(m.index! + m[0].length)) return true;
  }

  // Version-catalog alias — `alias(libs.plugins.<dotted-path>)`, resolved via the catalog.
  if (catalogAliases.size) {
    for (const m of pluginsBlocks.matchAll(/alias\s*\(\s*libs\.plugins\.([A-Za-z0-9._-]+)\s*\)/g)) {
      if (catalogAliases.get(normalizeCatalogKey(m[1]!)) !== pluginId) continue;
      if (appliesAt(m.index! + m[0].length)) return true;
    }
  }
  return false;
}

/**
 * Conservative app/library/unknown call for a React Native / Expo package.json.
 *
 * A publishable native module declares `react-native`/`expo` under
 * `peerDependencies` (never as a direct `dependencies` entry) — that's the
 * ecosystem's own convention, not a guess, so it's the only signal strong enough
 * to call `'library'`. A runnable app has `app.json` (every bare RN or Expo app
 * has one) or depends on `react-native`/`expo` directly. Anything else is
 * `'unknown'` rather than assumed to be an app.
 */
function reactNativeProjectType(
  pkg: PackageJson | null,
  hasAppJson: boolean,
): MobileProjectInfo['projectType'] {
  const deps = pkg?.dependencies ?? {};
  const peerDeps = pkg?.peerDependencies ?? {};
  const inDeps = 'react-native' in deps || 'expo' in deps;
  const peerOnly = ('react-native' in peerDeps || 'expo' in peerDeps) && !inDeps;
  if (peerOnly) return 'library';
  if (hasAppJson || inDeps) return 'app';
  return 'unknown';
}

/**
 * Metadata for a React Native / Expo project at `dir`. Platforms come from the
 * project's own `ios`/`android` folders when present (bare workflow); for a managed
 * Expo app with neither folder, `app.json`'s `expo.platforms` is used if it lists one,
 * otherwise we fall back to Expo's default dual-platform support — explicitly marked
 * unverified, since that default isn't evidence from this specific project. For Expo,
 * `nativeFolders` reports that same ios/android folder evidence directly (independent of
 * whether `app.json` happens to list platforms too), so callers can tell a managed project
 * apart from a prebuilt one even when `targetPlatformsVerified` is true for both.
 */
async function reactNativeProjectInfo(
  root: string,
  tree: WalkResult,
  fileSet: Set<string>,
  dir: string,
  pkg: PackageJson | null,
  isExpo: boolean,
): Promise<MobileProjectInfo> {
  const appJsonPath = dir === '.' ? 'app.json' : `${dir}/app.json`;
  const hasAppJson = fileSet.has(appJsonPath);
  const iosFolder = hasConventionalIosFolder(tree, dir);
  const androidFolder = hasConventionalAndroidFolder(fileSet, dir);
  const platforms: MobileTargetPlatform[] = [];
  if (iosFolder) platforms.push('ios');
  if (androidFolder) platforms.push('android');
  let verified = platforms.length > 0;
  if (platforms.length === 0 && isExpo) {
    const appJson = hasAppJson ? await readText(join(root, appJsonPath)) : null;
    const listed = [...(appJson?.matchAll(/"platforms"\s*:\s*\[([^\]]*)\]/g) ?? [])]
      .flatMap((m) => [...m[1]!.matchAll(/"(ios|android)"/g)])
      .map((m) => m[1] as MobileTargetPlatform);
    if (listed.length) {
      platforms.push(...new Set(listed));
      verified = true;
    } else {
      platforms.push('ios', 'android');
      verified = false;
    }
  }
  return {
    path: dir,
    framework: isExpo ? 'Expo' : 'React Native',
    projectType: reactNativeProjectType(pkg, hasAppJson),
    targetPlatforms: platforms,
    targetPlatformsVerified: verified,
    ...(isExpo ? { nativeFolders: { ios: iosFolder, android: androidFolder } } : {}),
  };
}

/**
 * Cordova/Ionic evidence at `dir` — never a single ambiguous keyword alone: Cordova needs its
 * defining `config.xml` or an actual `cordova`/`cordova-*` dependency; Ionic needs the precise
 * `@ionic/*` npm scope, or a `capacitor.config.*` file paired with an actual `@capacitor/*`
 * dependency (so neither the file nor the dependency alone, which could be incidental, is
 * enough on its own). Harness only ever warns about these — it never scaffolds or runs them.
 */
function detectUnsupportedMobileProject(
  dir: string,
  pkg: PackageJson | null,
  fileSet: Set<string>,
): UnsupportedMobileProjectInfo | null {
  const deps = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies });
  const at = (name: string) => (dir === '.' ? name : `${dir}/${name}`);

  const hasConfigXml = fileSet.has(at('config.xml'));
  const cordovaDeps = deps.filter((d) => d === 'cordova' || d.startsWith('cordova-'));
  if (hasConfigXml || cordovaDeps.length)
    return {
      path: dir,
      framework: 'Cordova',
      evidence: [...(hasConfigXml ? ['config.xml'] : []), ...cordovaDeps],
    };

  const ionicDeps = deps.filter((d) => d.startsWith('@ionic/'));
  const capacitorDeps = deps.filter((d) => d.startsWith('@capacitor/'));
  const hasCapacitorConfig = ['ts', 'js', 'json'].some((ext) =>
    fileSet.has(at(`capacitor.config.${ext}`)),
  );
  if (ionicDeps.length || (hasCapacitorConfig && capacitorDeps.length))
    return {
      path: dir,
      framework: 'Ionic',
      evidence: [
        ...ionicDeps,
        ...capacitorDeps,
        ...(hasCapacitorConfig ? ['capacitor.config'] : []),
      ],
    };

  return null;
}

/** Build a depth-limited outline of the tree for prompts and the UI. */
function outline(files: string[], maxDepth = 2, maxLines = 60): string {
  interface Node {
    children: Map<string, Node>;
    files: number;
  }
  const rootNode: Node = { children: new Map(), files: 0 };
  for (const f of files) {
    const parts = f.split('/');
    let node = rootNode;
    for (let i = 0; i < parts.length - 1 && i < maxDepth; i++) {
      const name = parts[i]!;
      if (!node.children.has(name)) node.children.set(name, { children: new Map(), files: 0 });
      node = node.children.get(name)!;
    }
    node.files++;
  }
  const lines: string[] = [];
  const render = (node: Node, indent: string) => {
    for (const [name, child] of [...node.children.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (lines.length >= maxLines) return;
      const count = child.files ? ` (${child.files} file${child.files === 1 ? '' : 's'})` : '';
      lines.push(`${indent}${name}/${count}`);
      render(child, `${indent}  `);
    }
  };
  render(rootNode, '');
  const topFiles = files.filter((f) => !f.includes('/')).sort();
  for (const f of topFiles.slice(0, 25)) lines.push(f);
  if (topFiles.length > 25) lines.push(`… ${topFiles.length - 25} more files`);
  return lines.join('\n');
}

/**
 * Deterministic project analysis: no LLM involved, safe to run on any folder.
 * Never reads the contents of env files or anything that could hold secrets.
 */
export async function analyzeProject(root: string): Promise<OnboardingReport> {
  const started = Date.now();
  const tree = await walk(root);
  const fileSet = new Set(tree.files);
  const has = (f: string) => fileSet.has(f);
  const notes: string[] = [];
  const frameworks = new Set<string>();
  const packageManagers: string[] = [];
  const mobileProjects: MobileProjectInfo[] = [];
  const unsupportedMobileProjects: UnsupportedMobileProjectInfo[] = [];
  /** `ios`/`android` platform folders already owned by a Flutter/RN project (skip when scanning for nested apps). */
  const absorbedPrefixes: string[] = [];
  const commands: Partial<Record<CommandKey, DetectedCommand>> = {};
  const setCmd = (k: CommandKey, command: string, source: string) => {
    if (!commands[k]) commands[k] = { command, source };
  };

  // ── Languages
  const langCounts = new Map<string, number>();
  for (const [ext, n] of tree.extCounts) {
    const lang = LANGUAGE_BY_EXT[ext];
    if (lang) langCounts.set(lang, (langCounts.get(lang) ?? 0) + n);
  }
  const totalLang = [...langCounts.values()].reduce((a, b) => a + b, 0) || 1;
  const languages = [...langCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, files]) => ({ name, files, share: Math.round((files / totalLang) * 1000) / 10 }));

  // ── JavaScript / TypeScript
  const pkg = await readJson<PackageJson>(join(root, 'package.json'));
  let monorepo: OnboardingReport['monorepo'] = null;
  if (pkg) {
    let pm: string | undefined = pkg.packageManager?.split('@')[0];
    if (!pm) {
      if (has('pnpm-lock.yaml')) pm = 'pnpm';
      else if (has('yarn.lock')) pm = 'yarn';
      else if (has('bun.lockb') || has('bun.lock')) pm = 'bun';
      else if (has('package-lock.json')) pm = 'npm';
    }
    packageManagers.push(pm ?? 'npm');
    if (!pm) notes.push('No lockfile found; assuming npm.');
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const [dep, label] of JS_FRAMEWORKS) if (dep in deps) frameworks.add(label);
    if ('typescript' in deps || has('tsconfig.json')) frameworks.add('TypeScript');
    // Root deps specifically — not the merged `frameworks` set, which a workspace
    // sub-package (handled separately, below) can also contribute to.
    if ('react-native' in deps || 'expo' in deps) {
      mobileProjects.push(
        await reactNativeProjectInfo(root, tree, fileSet, '.', pkg, 'expo' in deps),
      );
      absorbPlatformFolders(absorbedPrefixes, '.');
    } else {
      const unsupported = detectUnsupportedMobileProject('.', pkg, fileSet);
      if (unsupported) unsupportedMobileProjects.push(unsupported);
    }

    const r = runner(pm, {
      present: (LOCKFILES[pm ?? 'npm'] ?? []).some(has),
      yarnBerry: has('.yarnrc.yml'),
    });
    setCmd('install', r.install, pm ? `${pm} lockfile` : 'package.json');
    const scripts = pkg.scripts ?? {};
    const pick = (key: CommandKey, names: string[]) => {
      for (const n of names) {
        const s = scripts[n];
        if (s && !/no test specified/.test(s))
          return setCmd(key, r.script(n), `package.json scripts.${n}`);
      }
    };
    pick('run', ['dev', 'start:dev', 'serve', 'start', 'develop']);
    pick('build', ['build', 'compile']);
    pick('test', ['test', 'test:unit', 'vitest', 'jest']);
    pick('lint', ['lint', 'check', 'typecheck']);

    const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
    const pnpmWs = has('pnpm-workspace.yaml')
      ? await readText(join(root, 'pnpm-workspace.yaml'))
      : null;
    const pnpmGlobs = pnpmWs
      ? [...pnpmWs.matchAll(/^\s*-\s*["']?([^"'\n]+)["']?\s*$/gm)].map((m) => m[1]!.trim())
      : [];
    const globs = ws?.length ? ws : pnpmGlobs;
    if (globs.length || has('turbo.json') || has('nx.json') || has('lerna.json')) {
      const tool = has('turbo.json')
        ? 'Turborepo'
        : has('nx.json')
          ? 'Nx'
          : has('lerna.json')
            ? 'Lerna'
            : `${pm ?? 'npm'} workspaces`;
      const packages = tree.files
        .filter((f) => f.endsWith('/package.json') && f.split('/').length <= 4)
        .map((f) => f.slice(0, -'/package.json'.length))
        .sort();
      monorepo = { tool, packages };
      // Frameworks usually live in the workspace packages, not the root manifest.
      for (const dir of packages.slice(0, 40)) {
        const sub = await readJson<PackageJson>(join(root, dir, 'package.json'));
        const subDeps = { ...sub?.dependencies, ...sub?.devDependencies };
        for (const [dep, label] of JS_FRAMEWORKS) if (dep in subDeps) frameworks.add(label);
        if ('typescript' in subDeps) frameworks.add('TypeScript');
        // Metadata only — a nested app's commands are never derived (no safe nested cwd).
        if ('react-native' in subDeps || 'expo' in subDeps) {
          mobileProjects.push(
            await reactNativeProjectInfo(root, tree, fileSet, dir, sub, 'expo' in subDeps),
          );
          absorbPlatformFolders(absorbedPrefixes, dir);
        } else {
          const unsupported = detectUnsupportedMobileProject(dir, sub, fileSet);
          if (unsupported) unsupportedMobileProjects.push(unsupported);
        }
      }
    }
  } else if (has('deno.json') || has('deno.jsonc')) {
    packageManagers.push('deno');
    frameworks.add('Deno');
    setCmd('run', 'deno task dev', 'deno.json');
    setCmd('test', 'deno test', 'deno.json');
  }

  // ── Python
  const pyproject = has('pyproject.toml') ? await readText(join(root, 'pyproject.toml')) : null;
  const requirements = has('requirements.txt')
    ? await readText(join(root, 'requirements.txt'))
    : null;
  if (pyproject || requirements || has('setup.py') || has('Pipfile')) {
    const pm = has('uv.lock')
      ? 'uv'
      : has('poetry.lock') || /\[tool\.poetry\]/.test(pyproject ?? '')
        ? 'poetry'
        : has('Pipfile')
          ? 'pipenv'
          : 'pip';
    packageManagers.push(pm);
    const text = `${pyproject ?? ''}\n${requirements ?? ''}`;
    for (const [re, label] of PY_FRAMEWORKS) if (re.test(text)) frameworks.add(label);
    const prefix =
      pm === 'uv'
        ? 'uv run '
        : pm === 'poetry'
          ? 'poetry run '
          : pm === 'pipenv'
            ? 'pipenv run '
            : '';
    setCmd(
      'install',
      pm === 'uv'
        ? 'uv sync'
        : pm === 'poetry'
          ? 'poetry install'
          : pm === 'pipenv'
            ? 'pipenv install'
            : requirements
              ? 'pip install -r requirements.txt'
              : 'pip install -e .',
      `${pm} project`,
    );
    if (has('manage.py')) {
      frameworks.add('Django');
      setCmd('run', `${prefix}python manage.py runserver`, 'manage.py');
      setCmd('test', `${prefix}python manage.py test`, 'manage.py');
    } else if (frameworks.has('FastAPI')) {
      const entry = ['main.py', 'app/main.py', 'src/main.py'].find(has);
      if (entry)
        setCmd(
          'run',
          `${prefix}uvicorn ${entry.replace(/\.py$/, '').replace(/\//g, '.')}:app --reload`,
          `${entry} (FastAPI)`,
        );
    } else if (frameworks.has('Flask')) {
      setCmd('run', `${prefix}flask run --debug`, 'Flask');
    } else if (frameworks.has('Streamlit')) {
      const entry = ['app.py', 'main.py', 'streamlit_app.py'].find(has);
      if (entry) setCmd('run', `${prefix}streamlit run ${entry}`, 'Streamlit');
    }
    if (frameworks.has('pytest') || tree.files.some((f) => /(^|\/)tests?\/.*test_.*\.py$/.test(f)))
      setCmd('test', `${prefix}pytest`, 'pytest');
    if (/\bruff\b/.test(text)) setCmd('lint', `${prefix}ruff check .`, 'ruff');
  }

  // ── Go
  const gomod = has('go.mod') ? await readText(join(root, 'go.mod')) : null;
  if (gomod) {
    packageManagers.push('go modules');
    for (const [re, label] of [
      [/gin-gonic\/gin/, 'Gin'],
      [/labstack\/echo/, 'Echo'],
      [/gofiber\/fiber/, 'Fiber'],
      [/go-chi\/chi/, 'chi'],
    ] as const) {
      if (re.test(gomod)) frameworks.add(label);
    }
    setCmd('install', 'go mod download', 'go.mod');
    setCmd('run', has('main.go') ? 'go run .' : 'go run ./...', 'go.mod');
    setCmd('build', 'go build ./...', 'go.mod');
    setCmd('test', 'go test ./...', 'go.mod');
    setCmd('lint', 'go vet ./...', 'go.mod');
  }

  // ── Rust
  const cargo = has('Cargo.toml') ? await readText(join(root, 'Cargo.toml')) : null;
  if (cargo) {
    packageManagers.push('cargo');
    for (const [re, label] of [
      [/\baxum\b/, 'Axum'],
      [/\bactix-web\b/, 'Actix Web'],
      [/\brocket\b/, 'Rocket'],
      [/\btokio\b/, 'Tokio'],
      [/\btauri\b/, 'Tauri'],
    ] as const) {
      if (re.test(cargo)) frameworks.add(label);
    }
    setCmd('run', 'cargo run', 'Cargo.toml');
    setCmd('build', 'cargo build', 'Cargo.toml');
    setCmd('test', 'cargo test', 'Cargo.toml');
    setCmd('lint', 'cargo clippy', 'Cargo.toml');
  }

  // ── JVM / Android (Gradle or Maven)
  const pom = has('pom.xml') ? await readText(join(root, 'pom.xml')) : null;
  const gradleFile = ['build.gradle.kts', 'build.gradle'].find(has);
  const gradle = gradleFile ? await readText(join(root, gradleFile)) : null;
  const appGradleFile = ['app/build.gradle.kts', 'app/build.gradle'].find(has);
  const appGradle = appGradleFile ? await readText(join(root, appGradleFile)) : null;
  const gradleText = `${gradle ?? ''}\n${appGradle ?? ''}`;
  const catalogAliases = has('gradle/libs.versions.toml')
    ? parseVersionCatalogPlugins((await readText(join(root, 'gradle/libs.versions.toml'))) ?? '')
    : new Map<string, string>();
  // Requires the actual Android Gradle Plugin, never just the presence of *a* build.gradle —
  // a bare JVM/Spring-Boot Gradle project must keep detecting exactly as it did before.
  const androidHasApp = gradleAppliesPlugin(gradleText, 'com.android.application', catalogAliases);
  const androidHasLibrary = gradleAppliesPlugin(gradleText, 'com.android.library', catalogAliases);
  if (androidHasApp || androidHasLibrary) {
    frameworks.add('Android');
    packageManagers.push('gradle');
    // Only the checked-in wrapper is trustworthy — we can't assert a global `gradle` is on
    // PATH, and a bare `gradle ...` command would otherwise be a guaranteed-to-fail guess.
    if (has('gradlew')) {
      setCmd('build', './gradlew assembleDebug', appGradleFile ?? gradleFile!);
      setCmd('test', './gradlew testDebugUnitTest', appGradleFile ?? gradleFile!);
    } else {
      notes.push(
        'Android project detected, but no Gradle wrapper (gradlew) was found — add one to get build/test commands.',
      );
    }
    mobileProjects.push({
      path: '.',
      framework: 'Android',
      projectType: androidHasApp ? 'app' : 'library',
      targetPlatforms: ['android'],
      targetPlatformsVerified: true,
    });
  } else if (pom || gradle) {
    const spring = /spring-boot/.test(`${pom ?? ''}${gradle ?? ''}`);
    if (spring) frameworks.add('Spring Boot');
    if (pom) {
      packageManagers.push('maven');
      const mvn = has('mvnw') ? './mvnw' : 'mvn';
      if (spring) setCmd('run', `${mvn} spring-boot:run`, 'pom.xml');
      setCmd('build', `${mvn} package`, 'pom.xml');
      setCmd('test', `${mvn} test`, 'pom.xml');
    } else {
      packageManagers.push('gradle');
      const gw = has('gradlew') ? './gradlew' : 'gradle';
      setCmd('run', spring ? `${gw} bootRun` : `${gw} run`, gradleFile!);
      setCmd('build', `${gw} build`, gradleFile!);
      setCmd('test', `${gw} test`, gradleFile!);
    }
  }

  // ── Ruby / PHP / .NET / Dart
  if (has('Gemfile')) {
    packageManagers.push('bundler');
    const gemfile = (await readText(join(root, 'Gemfile'))) ?? '';
    setCmd('install', 'bundle install', 'Gemfile');
    if (/['"]rails['"]/.test(gemfile)) {
      frameworks.add('Rails');
      setCmd('run', 'bin/rails server', 'Gemfile (Rails)');
      setCmd('test', 'bin/rails test', 'Gemfile (Rails)');
    }
    if (/rspec/.test(gemfile)) setCmd('test', 'bundle exec rspec', 'Gemfile (RSpec)');
  }
  if (has('composer.json')) {
    packageManagers.push('composer');
    setCmd('install', 'composer install', 'composer.json');
    if (has('artisan')) {
      frameworks.add('Laravel');
      setCmd('run', 'php artisan serve', 'artisan');
      setCmd('test', 'php artisan test', 'artisan');
    }
  }
  if (tree.files.some((f) => f.endsWith('.csproj') || f.endsWith('.sln'))) {
    packageManagers.push('dotnet');
    setCmd('run', 'dotnet run', '.csproj');
    setCmd('build', 'dotnet build', '.csproj');
    setCmd('test', 'dotnet test', '.csproj');
  }
  if (has('pubspec.yaml')) {
    packageManagers.push('pub');
    const pub = (await readText(join(root, 'pubspec.yaml'))) ?? '';
    const isFlutter = /\bflutter:/.test(pub);
    if (isFlutter) frameworks.add('Flutter');
    setCmd('install', isFlutter ? 'flutter pub get' : 'dart pub get', 'pubspec.yaml');
    setCmd('test', isFlutter ? 'flutter test' : 'dart test', 'pubspec.yaml');
    if (isFlutter) {
      const isApp = has('lib/main.dart');
      const targetPlatforms: MobileTargetPlatform[] = [];
      if (hasConventionalIosFolder(tree, '.')) targetPlatforms.push('ios');
      if (hasConventionalAndroidFolder(fileSet, '.')) targetPlatforms.push('android');
      if (isApp) {
        // Defaults to the web-server device so the Preview tab works with zero
        // devices configured (dev's Flutter-web-preview integration); the device
        // picker (run-service.ts's withDevice()) retargets this to a real
        // emulator/simulator/phone once one is selected. 'build' below
        // deliberately keeps describing the *native* distributable, not the web
        // preview — `flutter run -d web-server` already builds-and-serves on its
        // own, so Preview never needs a separate 'flutter build web' step. A
        // library/unknown project type never reaches this branch, so it's never
        // made to look like a runnable app.
        setCmd('run', FLUTTER_WEB_RUN, 'pubspec.yaml (Flutter)');
        if (targetPlatforms.length === 1 && targetPlatforms[0] === 'android') {
          setCmd('build', 'flutter build apk', 'pubspec.yaml (Flutter)');
        } else if (targetPlatforms.length > 1) {
          // iOS builds need a signing/codesigning choice we can't infer from the
          // filesystem, so a single unambiguous build command can't be set here.
          notes.push(
            'Flutter project targets multiple platforms — pick a build target, e.g. `flutter build apk` or `flutter build ios`.',
          );
        }
      }
      mobileProjects.push({
        path: '.',
        framework: 'Flutter',
        projectType: isApp ? 'app' : 'library',
        targetPlatforms,
        targetPlatformsVerified: targetPlatforms.length > 0,
      });
      absorbPlatformFolders(absorbedPrefixes, '.');
    }
  }

  // ── iOS (Xcode project / SwiftPM at the repository root)
  const xcodeprojFiles = tree.files.filter((f) =>
    /(^|\/)[^/]+\.xcodeproj\/project\.pbxproj$/.test(f),
  );
  const rootXcodeprojFile = xcodeprojFiles.find((f) => f.split('/').length === 2);
  if (!mobileProjects.some((e) => e.path === '.') && rootXcodeprojFile) {
    const pbx = (await readText(join(root, rootXcodeprojFile))) ?? '';
    const ev = parsePbxEvidence(pbx);
    if (ev.isIOS) {
      frameworks.add('iOS (Xcode)');
      // A root Podfile belongs to this Xcode project; never overwrite an install
      // command another package manager (e.g. npm, for a JS-first repo) already set.
      if (has('Podfile')) setCmd('install', 'pod install', 'Podfile');
      mobileProjects.push({
        path: '.',
        framework: 'iOS (Xcode)',
        projectType: ev.hasApp ? 'app' : ev.hasLib ? 'library' : 'unknown',
        targetPlatforms: ['ios'],
        targetPlatformsVerified: true,
      });
    }
  } else if (!mobileProjects.some((e) => e.path === '.') && has('Package.swift')) {
    const pkg = (await readText(join(root, 'Package.swift'))) ?? '';
    if (/\.iOS\(/.test(pkg)) {
      frameworks.add('Swift Package');
      setCmd('test', 'swift test', 'Package.swift');
      mobileProjects.push({
        path: '.',
        framework: 'Swift Package',
        projectType: 'library',
        targetPlatforms: ['ios'],
        targetPlatformsVerified: true,
      });
    }
  }
  // An `.xcworkspace` is never iOS evidence by its filename alone — only a resolvable
  // reference to a project we've independently confirmed targets iOS counts.
  const rootXcworkspaceFile = tree.files.find((f) =>
    /^[^/]+\.xcworkspace\/contents\.xcworkspacedata$/.test(f),
  );
  if (
    rootXcworkspaceFile &&
    !mobileProjects.some((e) => e.path === '.' && e.framework === 'iOS (Xcode)')
  ) {
    const xml = (await readText(join(root, rootXcworkspaceFile))) ?? '';
    const refs = workspaceReferencedXcodeprojPaths(rootXcworkspaceFile, xml);
    const confirmed = refs.some((r) => xcodeprojFiles.includes(`${r}/project.pbxproj`));
    if (!confirmed)
      notes.push(
        'Found an Xcode workspace but could not confirm an iOS target from its project references.',
      );
  }

  // ── Makefile fallbacks
  if (has('Makefile')) {
    const mk = (await readText(join(root, 'Makefile'))) ?? '';
    const targets = new Set([...mk.matchAll(/^([A-Za-z0-9_-]+):/gm)].map((m) => m[1]!));
    for (const [key, names] of [
      ['run', ['dev', 'run', 'serve', 'start']],
      ['build', ['build']],
      ['test', ['test']],
      ['lint', ['lint']],
      ['install', ['install', 'setup']],
    ] as [CommandKey, string[]][]) {
      const t = names.find((n) => targets.has(n));
      if (t) setCmd(key, `make ${t}`, `Makefile target ${t}`);
    }
  }

  // ── Docker
  const compose = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].find(
    has,
  );
  if (has('Dockerfile') || compose) frameworks.add('Docker');
  if (compose && !commands.run) setCmd('run', 'docker compose up', compose);

  // ── Env files (names only)
  const envFiles = tree.files
    .filter((f) => /(^|\/)\.env(\.[^/]+)?$/.test(f) || /(^|\/)[^/]*\.env$/.test(f))
    .sort();

  // ── Conventions
  const conventions: string[] = [];
  const conv = (cond: boolean, text: string) => cond && conventions.push(text);
  const tsconfig = has('tsconfig.json') ? await readText(join(root, 'tsconfig.json')) : null;
  conv(!!tsconfig && /"strict"\s*:\s*true/.test(tsconfig), 'TypeScript strict mode is enabled');
  conv(
    tree.files.some((f) => /^(\.?eslint\.config\.[cm]?[jt]s|\.eslintrc(\.\w+)?)$/.test(f)),
    'ESLint is configured',
  );
  conv(
    tree.files.some((f) => /^(\.prettierrc(\.\w+)?|prettier\.config\.[cm]?[jt]s)$/.test(f)),
    'Prettier is configured',
  );
  conv(has('biome.json') || has('biome.jsonc'), 'Biome is configured for lint/format');
  conv(has('.editorconfig'), 'EditorConfig is present');
  conv(/\bruff\b/.test(pyproject ?? ''), 'Ruff is used for Python linting');
  conv(/\bblack\b/.test(pyproject ?? ''), 'Black is used for Python formatting');
  conv(/\bmypy\b/.test(pyproject ?? ''), 'mypy type checking is configured');
  conv(
    tree.files.some((f) => f.startsWith('.husky/')) || existsSync(join(root, '.husky')),
    'Git hooks via Husky',
  );
  conv(
    tree.files.some((f) => /^(commitlint\.config\.[cm]?[jt]s|\.commitlintrc(\.\w+)?)$/.test(f)),
    'Conventional commits enforced (commitlint)',
  );
  conv(
    tree.files.some((f) => f.startsWith('.github/workflows/')),
    'CI via GitHub Actions',
  );
  conv(has('.gitlab-ci.yml'), 'CI via GitLab CI');
  const testFiles = tree.files.filter((f) =>
    /(\.|_)(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$/.test(f),
  );
  if (testFiles.length) {
    const colocated = testFiles.filter(
      (f) => !/(^|\/)(tests?|__tests__|spec|e2e)\//.test(f),
    ).length;
    conventions.push(
      `${testFiles.length} test files, ${colocated > testFiles.length / 2 ? 'mostly co-located with source' : 'in dedicated test folders'}`,
    );
  } else if (tree.files.length > 0) {
    notes.push('No test files detected.');
  }
  conv(has('README.md') || has('README'), 'README present');
  conv(has('CONTRIBUTING.md'), 'CONTRIBUTING guide present');
  conv(
    has('CLAUDE.md') || has('AGENTS.md'),
    'Agent instructions file present (CLAUDE.md / AGENTS.md)',
  );

  // ── Git
  const gitInfo: OnboardingReport['git'] = {
    isRepo: false,
    branch: null,
    remote: null,
    dirty: null,
    lastCommit: null,
  };
  if (await isRepoRoot(root)) {
    gitInfo.isRepo = true;
    const g = git(root);
    try {
      const status = await g.status();
      gitInfo.branch = status.current ?? null;
      gitInfo.dirty = !status.isClean();
    } catch {
      /* unborn branch etc. */
    }
    try {
      const remotes = await g.getRemotes(true);
      const origin = remotes.find((r) => r.name === 'origin') ?? remotes[0];
      gitInfo.remote = redactRemote(origin?.refs.fetch);
    } catch {
      /* no remotes */
    }
    try {
      const log = await g.log({ maxCount: 1 });
      if (log.latest)
        gitInfo.lastCommit = {
          hash: log.latest.hash.slice(0, 10),
          message: log.latest.message,
          date: log.latest.date,
        };
    } catch {
      /* no commits yet */
    }
  }

  // Git housekeeping files (e.g. the .gitignore AI Harness writes) don't count as content.
  const isEmpty = tree.files.every((f) => HOUSEKEEPING_FILES.has(f));
  if (isEmpty) notes.push('The folder is empty — agents will scaffold it from your requirements.');
  if (tree.truncated) notes.push('Large repository: analysis sampled the first 20,000 files.');
  if (!commands.run && !isEmpty)
    notes.push('No run command detected — set one below so AI Harness can start the project.');

  // ── Nested mobile projects (metadata only — a nested app's commands are never
  // derived into `commands`, since AI Harness has no notion of a nested working
  // directory to run them in). Skips anything already absorbed into a project above.
  const nestedPubspecs = tree.files.filter(
    (f) => f.endsWith('/pubspec.yaml') && f !== 'pubspec.yaml',
  );
  for (const f of nestedPubspecs.slice(0, 10)) {
    const dir = f.slice(0, -'/pubspec.yaml'.length);
    if (isAbsorbed(absorbedPrefixes, dir)) continue;
    const pub = (await readText(join(root, f))) ?? '';
    if (!/\bflutter:/.test(pub)) continue;
    const isApp = fileSet.has(`${dir}/lib/main.dart`);
    const targetPlatforms: MobileTargetPlatform[] = [];
    if (hasConventionalIosFolder(tree, dir)) targetPlatforms.push('ios');
    if (hasConventionalAndroidFolder(fileSet, dir)) targetPlatforms.push('android');
    mobileProjects.push({
      path: dir,
      framework: 'Flutter',
      projectType: isApp ? 'app' : 'library',
      targetPlatforms,
      targetPlatformsVerified: targetPlatforms.length > 0,
    });
    absorbPlatformFolders(absorbedPrefixes, dir);
  }

  const nestedPackageJsons = tree.files.filter(
    (f) => f.endsWith('/package.json') && f !== 'package.json' && !f.includes('node_modules/'),
  );
  for (const f of nestedPackageJsons.slice(0, 20)) {
    const dir = f.slice(0, -'/package.json'.length);
    if (isAbsorbed(absorbedPrefixes, dir) || mobileProjects.some((e) => e.path === dir)) continue;
    const sub = await readJson<PackageJson>(join(root, f));
    const subDeps = { ...sub?.dependencies, ...sub?.devDependencies };
    const isExpo = 'expo' in subDeps;
    if (!isExpo && !('react-native' in subDeps)) continue;
    mobileProjects.push(await reactNativeProjectInfo(root, tree, fileSet, dir, sub, isExpo));
    absorbPlatformFolders(absorbedPrefixes, dir);
  }

  const nestedXcodeprojFiles = xcodeprojFiles.filter((f) => f.split('/').length > 2);
  for (const f of nestedXcodeprojFiles.slice(0, 20)) {
    const dir = f.split('/').slice(0, -2).join('/'); // drop "X.xcodeproj/project.pbxproj"
    if (!dir || isAbsorbed(absorbedPrefixes, dir) || mobileProjects.some((e) => e.path === dir))
      continue;
    const pbx = (await readText(join(root, f))) ?? '';
    const ev = parsePbxEvidence(pbx);
    if (!ev.isIOS) continue;
    mobileProjects.push({
      path: dir,
      framework: 'iOS (Xcode)',
      projectType: ev.hasApp ? 'app' : ev.hasLib ? 'library' : 'unknown',
      targetPlatforms: ['ios'],
      targetPlatformsVerified: true,
    });
  }

  const nestedGradleFiles = tree.files.filter(
    (f) =>
      (/\/app\/build\.gradle(\.kts)?$/.test(f) || /\/build\.gradle(\.kts)?$/.test(f)) &&
      !['build.gradle', 'build.gradle.kts', 'app/build.gradle', 'app/build.gradle.kts'].includes(f),
  );
  for (const f of nestedGradleFiles.slice(0, 20)) {
    const dir = /\/app\/build\.gradle(\.kts)?$/.test(f)
      ? f.replace(/\/app\/build\.gradle(\.kts)?$/, '')
      : f.replace(/\/build\.gradle(\.kts)?$/, '');
    if (!dir || isAbsorbed(absorbedPrefixes, dir) || mobileProjects.some((e) => e.path === dir))
      continue;
    const text = (await readText(join(root, f))) ?? '';
    // A nested Gradle project is typically its own independent build (own
    // settings.gradle), so it resolves aliases through its own catalog, not the
    // repository root's — root-project catalog handling above is unaffected.
    const nestedCatalogPath = `${dir}/gradle/libs.versions.toml`;
    const nestedCatalogAliases = fileSet.has(nestedCatalogPath)
      ? parseVersionCatalogPlugins((await readText(join(root, nestedCatalogPath))) ?? '')
      : new Map<string, string>();
    const hasApp = gradleAppliesPlugin(text, 'com.android.application', nestedCatalogAliases);
    const hasLibrary = gradleAppliesPlugin(text, 'com.android.library', nestedCatalogAliases);
    if (!hasApp && !hasLibrary) continue;
    mobileProjects.push({
      path: dir,
      framework: 'Android',
      projectType: hasApp ? 'app' : 'library',
      targetPlatforms: ['android'],
      targetPlatformsVerified: true,
    });
  }

  return {
    analyzedAt: Date.now(),
    durationMs: Date.now() - started,
    languages,
    frameworks: [...frameworks],
    packageManagers: [...new Set(packageManagers)],
    monorepo,
    commands,
    structure: outline(tree.files),
    envFiles,
    conventions,
    git: gitInfo,
    stats: { files: tree.files.length, dirs: tree.dirs, truncated: tree.truncated },
    notes,
    mobileProjects: mobileProjects.length ? mobileProjects : undefined,
    unsupportedMobileProjects: unsupportedMobileProjects.length
      ? unsupportedMobileProjects
      : undefined,
  };
}

/** Stack chips for the dashboard: top frameworks first, then primary languages. */
export function stackFromReport(r: OnboardingReport): string[] {
  const langs = r.languages
    .filter((l) => !SECONDARY_LANGS.has(l.name) && l.share >= 5)
    .map((l) => l.name);
  const fw = r.frameworks.filter(
    (f) =>
      ![
        'TypeScript',
        'Vitest',
        'Jest',
        'Playwright',
        'Cypress',
        'Storybook',
        'pytest',
        'Pydantic',
      ].includes(f),
  );
  const out = [...fw.slice(0, 4), ...langs.filter((l) => !fw.includes(l))];
  return [...new Set(out)].slice(0, 6);
}

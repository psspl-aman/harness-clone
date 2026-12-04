import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';

/**
 * Compare two filesystem paths for identity across platforms. `git` reports paths
 * with forward slashes (and sometimes a different case or 8.3 short form than Node),
 * so a raw `===` against a Node path wrongly fails on Windows. Canonicalise both
 * (real path, then normalise separators/case on Windows) before comparing.
 */
function samePath(a: string, b: string): boolean {
  const canon = (p: string) => {
    let out = p;
    try {
      out = realpathSync.native(p);
    } catch {
      /* path may not exist yet; fall back to the raw value */
    }
    return process.platform === 'win32' ? out.replace(/\\/g, '/').toLowerCase() : out;
  };
  return canon(a) === canon(b);
}

/** Patterns AI Harness always keeps out of git. */
export const SECRET_IGNORE_PATTERNS = [
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '!.env.dist',
  '*.pem',
  '*.key',
  '*.p12',
  '.npmrc',
  '*.keystore',
  '!app/debug.keystore',
  '!**/android/app/debug.keystore',
  '*.jks',
  '*.p8',
  '*.mobileprovision',
  'key.properties',
  'key.properties.*',
  '!key.properties.example',
  '!key.properties.sample',
  '!key.properties.template',
  '!key.properties.dist',
  'keystore.properties',
  'keystore.properties.*',
  '!keystore.properties.example',
  '!keystore.properties.sample',
  '!keystore.properties.template',
  '!keystore.properties.dist',
  '*firebase-adminsdk*.json',
];
const HEAVY_DIRS = [
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.next',
  'dist',
  'build',
];
const SECRET_FILE_RE =
  /(^|\/)(\.env(\..+)?|.+\.(pem|key|p12|keystore|jks|p8|mobileprovision)|\.npmrc|(?:key|keystore)\.properties(\..+)?|[^/]*firebase-adminsdk[^/]*\.json)$/i;
/**
 * Config templates that document variables with placeholder values. Projects are expected
 * to commit these (reviewers check for them), so they are not treated as secrets.
 */
const ENV_TEMPLATE_RE =
  /(^|\/)(?:\.env|(?:key|keystore)\.properties)\.(example|sample|template|dist)$/i;
/**
 * Standard Android debug signing keystore paths (root `app/` or Flutter/RN/Expo/monorepo
 * `.../android/app/`). Root-level or arbitrary `debug.keystore` files stay blocked.
 */
const ANDROID_DEBUG_KEYSTORE_RE = /^(?:app\/debug\.keystore|(?:.+\/)?android\/app\/debug\.keystore)$/i;

/** True only for repo-relative standard Android debug signing keystore paths. */
export function isStandardAndroidDebugKeystore(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  return ANDROID_DEBUG_KEYSTORE_RE.test(normalized);
}

/** True for paths that may hold real secrets and must never be committed or displayed. */
export function isSecretFile(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (ENV_TEMPLATE_RE.test(normalized) || isStandardAndroidDebugKeystore(normalized)) return false;
  return SECRET_FILE_RE.test(normalized);
}

const FALLBACK_IDENTITY = ['user.name=AI Harness', 'user.email=ai-harness@localhost'];

export function git(dir: string, config: string[] = []): SimpleGit {
  return simpleGit({ baseDir: dir, config, timeout: { block: 120_000 } });
}

/** True when `dir` is the root of its own repository (not merely nested in one). */
export async function isRepoRoot(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, '.git'))) return false;
  try {
    const top = (await git(dir).revparse(['--show-toplevel'])).trim();
    return samePath(top, dir);
  } catch {
    return false;
  }
}

/** Use the user's git identity when configured; otherwise a neutral fallback for AI Harness's own commits. */
export async function identityConfig(dir: string): Promise<string[]> {
  try {
    const email = await git(dir).raw(['config', '--get', 'user.email']);
    if (email.trim()) return [];
  } catch {
    /* not configured */
  }
  return FALLBACK_IDENTITY;
}

/** Ensure .gitignore excludes secrets (and heavy dirs that exist); returns lines added. */
export async function ensureSafeGitignore(dir: string): Promise<string[]> {
  const path = join(dir, '.gitignore');
  const current = existsSync(path) ? await readFile(path, 'utf8') : '';
  const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const wanted = [
    ...SECRET_IGNORE_PATTERNS,
    ...HEAVY_DIRS.filter((d) => existsSync(join(dir, d))).map((d) => `${d}/`),
  ];
  const missing = wanted.filter((l) => !have.has(l) && !have.has(l.replace(/\/$/, '')));
  if (missing.length === 0) return [];
  const block = `${current && !current.endsWith('\n') ? '\n' : ''}\n# Added by AI Harness — keep secrets and build output out of git\n${missing.join('\n')}\n`;
  if (current) await appendFile(path, block);
  else await writeFile(path, block.trimStart());
  return missing;
}

/**
 * `git init` (branch main) plus an initial commit so worktrees can branch from it.
 * Secret-looking files are never committed, even if .gitignore would allow them.
 */
export async function initRepo(
  dir: string,
  opts: { commitExisting: boolean },
): Promise<{ branch: string; committedFiles: number }> {
  await git(dir).init(['--initial-branch=main']);
  await ensureSafeGitignore(dir);
  const g = git(dir, await identityConfig(dir));
  if (opts.commitExisting) {
    await g.add(['-A']);
    const staged = (await g.diff(['--cached', '--name-only'])).split('\n').filter(Boolean);
    const leaked = staged.filter((f) => isSecretFile(f));
    if (leaked.length) await g.raw(['rm', '--cached', '--quiet', '--', ...leaked]);
  } else {
    await g.add(['.gitignore']);
  }
  const staged = (await g.diff(['--cached', '--name-only'])).split('\n').filter(Boolean);
  await g.commit(
    opts.commitExisting
      ? 'chore: initial commit (AI Harness)'
      : 'chore: initialize project (AI Harness)',
    undefined,
    {
      '--allow-empty': null,
    },
  );
  return { branch: 'main', committedFiles: staged.length };
}

export async function currentBranch(dir: string): Promise<string | null> {
  try {
    const b = (await git(dir).revparse(['--abbrev-ref', 'HEAD'])).trim();
    return b && b !== 'HEAD' ? b : null;
  } catch {
    return null;
  }
}

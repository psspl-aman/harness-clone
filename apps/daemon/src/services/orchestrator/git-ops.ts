import type { DiffFileDto, TaskDiffDto } from '@ai-harness/shared';
import { execa } from 'execa';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { identityConfig, isSecretFile } from '../git';

const MAX_PATCH = 400_000;

/** Run git; throws with stderr on failure unless `allowFail`. */
async function git(
  cwd: string,
  args: string[],
  opts: { allowFail?: boolean; env?: Record<string, string> } = {},
) {
  // Force LF handling for every managed-repo operation. The user's global git may
  // have core.autocrlf=true (the Windows default), which would rewrite agent-authored
  // file contents to CRLF on checkout and corrupt diffs/commits across platforms.
  const r = await execa('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args], {
    cwd,
    reject: false,
    env: { GIT_TERMINAL_PROMPT: '0', ...opts.env },
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.exitCode !== 0 && !opts.allowFail) {
    throw new Error(
      `git ${args[0]} failed: ${String(r.stderr || r.stdout)
        .trim()
        .split('\n')
        .slice(-3)
        .join(' ')}`,
    );
  }
  return { code: r.exitCode ?? 1, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
}

const identityArgs = async (dir: string) => (await identityConfig(dir)).flatMap((c) => ['-c', c]);

export const slugBranch = (key: string, title: string) =>
  `af/${key.toLowerCase()}-${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)}`.replace(/-$/, '');

export async function revParse(dir: string, ref: string): Promise<string | null> {
  const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    allowFail: true,
  });
  return r.code === 0 ? r.out.trim() : null;
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await revParse(repo, `refs/heads/${branch}`)) !== null;
}

/**
 * Create (or reuse after a restart) the task worktree on its own branch.
 * Returns the commit the branch started from.
 */
export async function ensureWorktree(
  repo: string,
  path: string,
  branch: string,
  base: string,
): Promise<{ baseCommit: string; created: boolean }> {
  const baseCommit = await revParse(repo, base);
  if (!baseCommit) throw new Error(`Base branch ${base} not found`);
  if (existsSync(path) && (await revParse(path, 'HEAD'))) return { baseCommit, created: false };
  await git(repo, ['worktree', 'prune']);
  mkdirSync(dirname(path), { recursive: true });
  if (await branchExists(repo, branch)) await git(repo, ['worktree', 'add', path, branch]);
  else await git(repo, ['worktree', 'add', '-b', branch, path, base]);
  return { baseCommit, created: true };
}

/** Merge branches that aren't in the worktree yet (e.g. unmerged dependency PR branches). */
export async function mergeBranchesInto(worktree: string, branches: string[]): Promise<void> {
  for (const b of branches) {
    const merged = await git(worktree, ['merge-base', '--is-ancestor', b, 'HEAD'], {
      allowFail: true,
    });
    if (merged.code === 0) continue;
    const r = await git(
      worktree,
      [...(await identityArgs(worktree)), 'merge', '--no-edit', '--no-ff', b],
      { allowFail: true },
    );
    if (r.code !== 0) {
      await git(worktree, ['merge', '--abort'], { allowFail: true });
      throw new Error(`Could not merge dependency branch ${b} into the task branch`);
    }
  }
}

/** Merge `commit` into the worktree's branch (fast-forward when possible). False on conflicts. */
export async function mergeInto(worktree: string, commit: string): Promise<boolean> {
  if (await isAncestor(worktree, commit, 'HEAD')) return true;
  const r = await git(worktree, [...(await identityArgs(worktree)), 'merge', '--no-edit', commit], {
    allowFail: true,
  });
  if (r.code === 0) return true;
  await git(worktree, ['merge', '--abort'], { allowFail: true });
  return false;
}

/**
 * Secret-looking files in the working tree that `commitAll` keeps out of git: untracked
 * and not covered by .gitignore. Derived from the worktree, so it survives restarts.
 */
export async function withheldSecrets(worktree: string): Promise<string[]> {
  const out = (await git(worktree, ['ls-files', '--others', '--exclude-standard', '-z'])).out;
  return out.split('\0').filter((f) => f && isSecretFile(f));
}

/** Stage everything, never secrets, and commit. Returns the new commit or null when nothing changed. */
export async function commitAll(
  worktree: string,
  message: string,
): Promise<{ commit: string | null; files: string[]; skippedSecrets: string[] }> {
  await git(worktree, ['add', '-A']);
  const staged = (await git(worktree, ['diff', '--cached', '--name-only'])).out
    .split('\n')
    .filter(Boolean);
  const secrets = staged.filter((f) => isSecretFile(f));
  if (secrets.length) await git(worktree, ['rm', '--cached', '--quiet', '--', ...secrets]);
  const files = staged.filter((f) => !secrets.includes(f));
  if (!files.length) return { commit: null, files: [], skippedSecrets: secrets };
  await git(worktree, [...(await identityArgs(worktree)), 'commit', '--no-verify', '-m', message]);
  return { commit: await revParse(worktree, 'HEAD'), files, skippedSecrets: secrets };
}

export async function diff(dir: string, from: string, to = 'HEAD'): Promise<TaskDiffDto> {
  const numstat = (await git(dir, ['diff', '--numstat', '-M', from, to])).out;
  const status = (await git(dir, ['diff', '--name-status', '-M', from, to])).out;
  const statusByPath = new Map<string, DiffFileDto['status']>();
  for (const line of status.split('\n').filter(Boolean)) {
    const [code, ...paths] = line.split('\t');
    const path = paths.at(-1)!;
    statusByPath.set(
      path,
      code!.startsWith('A')
        ? 'added'
        : code!.startsWith('D')
          ? 'deleted'
          : code!.startsWith('R')
            ? 'renamed'
            : 'modified',
    );
  }
  const files: DiffFileDto[] = numstat
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [add, del, ...rest] = line.split('\t');
      const raw = rest.join('\t');
      // Renames appear as "old => new" or "dir/{a => b}/f".
      const path = raw.includes('=>')
        ? raw.replace(/\{[^}]*=> ([^}]*)\}/, '$1').replace(/^.* => /, '')
        : raw;
      return {
        path,
        status: statusByPath.get(path) ?? 'modified',
        additions: Number(add) || 0,
        deletions: Number(del) || 0,
      };
    });
  const patch = (await git(dir, ['diff', '-M', from, to])).out;
  return {
    base: from,
    head: await revParse(dir, to),
    files,
    patch: patch.slice(0, MAX_PATCH),
    truncated: patch.length > MAX_PATCH,
  };
}

export async function removeWorktree(repo: string, path: string): Promise<void> {
  if (existsSync(path))
    await git(repo, ['worktree', 'remove', '--force', path], { allowFail: true });
  await git(repo, ['worktree', 'prune'], { allowFail: true });
}

/** A throwaway checkout of `ref` with no branch of its own. Replaces anything left at `path`. */
export async function addDetachedWorktree(repo: string, path: string, ref: string): Promise<void> {
  await discardWorktree(repo, path);
  mkdirSync(dirname(path), { recursive: true });
  await git(repo, ['worktree', 'add', '--detach', path, ref]);
}

/** Remove a throwaway worktree even when git can't (e.g. a half-created one). */
export async function discardWorktree(repo: string, path: string): Promise<void> {
  await removeWorktree(repo, path);
  if (!existsSync(path)) return;
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  await git(repo, ['worktree', 'prune'], { allowFail: true });
}

export async function deleteBranch(repo: string, branch: string): Promise<void> {
  await git(repo, ['branch', '-D', branch], { allowFail: true });
}

/** Path of the worktree that has `branch` checked out, if any. */
async function checkoutOf(repo: string, branch: string): Promise<string | null> {
  const out = (await git(repo, ['worktree', 'list', '--porcelain'])).out;
  let path: string | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

export type MergeOutcome =
  | { status: 'merged'; commit: string }
  | { status: 'conflict'; files: string[] }
  /** Uncommitted changes in `path` touch files the merge would change (listed in `files`). */
  | { status: 'dirty'; path: string; files: string[] };

/** "a, b and 3 more" — a short, human list of file paths for messages. */
export function listFiles(files: string[], max = 3): string {
  const shown = files.slice(0, max);
  const more = files.length - shown.length;
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  return shown.length > 1
    ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
    : (shown[0] ?? 'some files');
}

type MergeTree = { status: 'clean'; tree: string } | { status: 'conflict'; files: string[] };

/** Compute the merge of `branch` into `working` without touching any working tree. */
async function mergeTree(repo: string, working: string, branch: string): Promise<MergeTree> {
  const mt = await git(repo, ['merge-tree', '--write-tree', '--name-only', working, branch], {
    allowFail: true,
  });
  const [tree, ...rest] = mt.out.split('\n');
  if (mt.code === 1) {
    // Conflicted paths are listed until the first blank line; messages follow.
    const end = rest.indexOf('');
    return {
      status: 'conflict',
      files: [...new Set(rest.slice(0, end < 0 ? undefined : end))].slice(0, 50),
    };
  }
  if (mt.code !== 0) throw new Error(`git merge-tree failed: ${mt.err.trim()}`);
  return { status: 'clean', tree: tree!.trim() };
}

/** Paths with uncommitted changes in a working tree: modified, staged, untracked, both sides of renames. */
export async function uncommittedPaths(dir: string): Promise<string[]> {
  const out = (await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).out;
  const paths: string[] = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // Renames and copies are followed by their original path.
    if (entry[0] === 'R' || entry[0] === 'C') paths.push(parts[++i] ?? '');
  }
  return paths.filter(Boolean);
}

/**
 * Merge the task branch into the working branch without disturbing the user.
 * The result is computed first with `git merge-tree`, so a conflict never touches
 * any working tree. If the working branch is checked out, the merge runs there only
 * when none of the user's uncommitted files are among the files it changes (an
 * install that rewrote a lockfile no longer blocks unrelated work); otherwise the
 * branch ref is advanced directly.
 */
export async function mergeIntoWorking(
  repo: string,
  branch: string,
  working: string,
  message: string,
): Promise<MergeOutcome> {
  const old = await revParse(repo, `refs/heads/${working}`);
  if (!old) throw new Error(`Working branch ${working} not found`);
  const merged = await mergeTree(repo, working, branch);
  if (merged.status === 'conflict') return merged;

  const checkout = await checkoutOf(repo, working);
  if (checkout) {
    const overlap = await overlapWithLocal(checkout, merged.tree);
    if (overlap.length) return { status: 'dirty', path: checkout, files: overlap };
    const r = await git(
      checkout,
      [...(await identityArgs(checkout)), 'merge', '--no-ff', '--no-edit', '-m', message, branch],
      { allowFail: true },
    );
    if (r.code !== 0) {
      // merge-tree said clean, so this is unexpected: never leave a half-done merge behind.
      if (await revParse(checkout, 'MERGE_HEAD'))
        await git(checkout, ['merge', '--abort'], { allowFail: true });
      throw new Error(
        `git merge failed: ${(r.err || r.out).trim().split('\n').slice(-3).join(' ')}`,
      );
    }
    return { status: 'merged', commit: (await revParse(checkout, 'HEAD'))! };
  }

  const head = (await revParse(repo, `refs/heads/${branch}`))!;
  const commit = (
    await git(repo, [
      ...(await identityArgs(repo)),
      'commit-tree',
      merged.tree,
      '-p',
      old,
      '-p',
      head,
      '-m',
      message,
    ])
  ).out.trim();
  await git(repo, ['update-ref', `refs/heads/${working}`, commit, old]);
  return { status: 'merged', commit };
}

/** Uncommitted files in `checkout` that moving HEAD to `tree` would change. */
async function overlapWithLocal(checkout: string, tree: string): Promise<string[]> {
  const local = await uncommittedPaths(checkout);
  if (!local.length) return [];
  const changes = new Set(
    (await git(checkout, ['diff', '--name-only', '-z', 'HEAD', tree])).out
      .split('\0')
      .filter(Boolean),
  );
  return local.filter((f) => changes.has(f));
}

/** First line of a commit's message. */
export async function commitSubject(repo: string, commit: string): Promise<string> {
  return (await git(repo, ['log', '-1', '--format=%s', commit])).out.trim();
}

/**
 * Undo a merge commit on the working branch with a new revert commit. Computed with
 * `git merge-tree` first, so a conflict never touches anything. When the branch is checked
 * out it moves by fast-forward, so your unrelated uncommitted (and staged) work stays as it is.
 * If the changes are already gone (e.g. you reverted by hand), no commit is added.
 */
export async function revertMerge(
  repo: string,
  mergeCommit: string,
  working: string,
  message: string,
): Promise<MergeOutcome> {
  const head = await revParse(repo, `refs/heads/${working}`);
  if (!head) throw new Error(`Branch ${working} not found`);
  if (!(await isAncestor(repo, mergeCommit, head)))
    throw new Error(`${working} no longer contains merge ${mergeCommit.slice(0, 7)}`);
  const identity = await identityArgs(repo);
  const commitTree = async (tree: string, parent: string, msg: string) =>
    (await git(repo, [...identity, 'commit-tree', tree, '-p', parent, '-m', msg])).out.trim();
  // Revert = merge a commit that sits right after the merge and has the tree from before it.
  const before = await commitTree(`${mergeCommit}^1^{tree}`, mergeCommit, message);
  const result = await mergeTree(repo, working, before);
  if (result.status === 'conflict') return result;
  const headTree = (await git(repo, ['rev-parse', `${head}^{tree}`])).out.trim();
  if (result.tree === headTree) return { status: 'merged', commit: head };

  const checkout = await checkoutOf(repo, working);
  if (checkout) {
    const overlap = await overlapWithLocal(checkout, result.tree);
    if (overlap.length) return { status: 'dirty', path: checkout, files: overlap };
  }
  const commit = await commitTree(result.tree, head, message);
  if (checkout) {
    const r = await git(checkout, ['merge', '--ff-only', '--quiet', commit], { allowFail: true });
    if (r.code !== 0)
      throw new Error(`Could not update ${working}: ${(r.err || r.out).trim().split('\n').at(-1)}`);
  } else {
    await git(repo, ['update-ref', `refs/heads/${working}`, commit, head]);
  }
  return { status: 'merged', commit };
}

export async function isAncestor(repo: string, ancestor: string, of: string): Promise<boolean> {
  return (
    (await git(repo, ['merge-base', '--is-ancestor', ancestor, of], { allowFail: true })).code === 0
  );
}

export async function mergeBase(dir: string, a: string, b: string): Promise<string | null> {
  const r = await git(dir, ['merge-base', a, b], { allowFail: true });
  return r.code === 0 ? r.out.trim() : null;
}

export interface ChangedPath {
  /** A: only in `to`; D: only in `from`; M: in both. Renames count as D + A. */
  status: 'A' | 'M' | 'D';
  path: string;
}

/** Files that differ between two commits, without rename detection. */
export async function changedPaths(dir: string, from: string, to = 'HEAD'): Promise<ChangedPath[]> {
  const out = (await git(dir, ['diff', '--name-status', '--no-renames', '-z', from, to])).out;
  const parts = out.split('\0').filter(Boolean);
  const files: ChangedPath[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i]![0];
    files.push({ status: code === 'A' ? 'A' : code === 'D' ? 'D' : 'M', path: parts[i + 1]! });
  }
  return files;
}

/** Every file in a commit. */
export async function listTree(dir: string, commit: string): Promise<string[]> {
  return (await git(dir, ['ls-tree', '-r', '-z', '--name-only', commit])).out
    .split('\0')
    .filter(Boolean);
}

/** True when tracked files have no uncommitted changes (untracked files are ignored). */
export async function isClean(dir: string): Promise<boolean> {
  const r = await git(dir, ['status', '--porcelain', '--untracked-files=no']);
  return r.out.trim() === '';
}

/**
 * Make `paths` in the working tree match `source`: paths that exist there are restored
 * from it, the rest are deleted. The index is left alone.
 */
export async function setPathsTo(dir: string, source: string, paths: string[]): Promise<void> {
  const present = new Set<string>();
  for (const chunk of chunks(paths))
    for (const p of (
      await git(dir, ['ls-tree', '-r', '-z', '--name-only', source, '--', ...chunk])
    ).out.split('\0'))
      if (p) present.add(p);
  for (const chunk of chunks(paths.filter((p) => present.has(p))))
    await git(dir, ['restore', `--source=${source}`, '--worktree', '--', ...chunk]);
  for (const p of paths) if (!present.has(p)) rmSync(join(dir, p), { force: true });
}

/** Split long path lists so git's argv stays well under OS limits. */
function chunks<T>(items: T[], size = 200): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Keep only the files of a unified diff whose (new) path matches `keep`. */
export function filterPatch(patch: string, keep: (path: string) => boolean): string {
  return patch
    .split(/^(?=diff --git )/m)
    .filter((part) => {
      const m = /^diff --git a\/.+? b\/(.+)$/m.exec(part);
      return !!m && keep(m[1]!);
    })
    .join('');
}

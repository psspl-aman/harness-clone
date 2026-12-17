import type { BrowserCheckDto, PipelineState } from '@ai-harness/shared';
import * as gitops from './git-ops';
import { isKeptPath, isTestPath } from './tests-catch-change';

export type BeforeCheck = NonNullable<PipelineState['browserBefore']>;

/** Files that don't make an app by themselves. */
const NOT_APP_RE = /(^|\/)(\.[^/]+|licen[cs]e[^/]*|[^/]+\.(md|mdx|markdown|txt))$/i;
const isSource = (p: string) => !isTestPath(p) && !isKeptPath(p);

/**
 * Check the app as it was at the task's base commit, for the "before" screenshot.
 *
 * Same approach as the fail-before check: inside the task's own worktree (never your checkout)
 * the changed source files are put back to the base commit, the app is checked, and the files
 * are restored. Installed dependencies and .env files are already there, so nothing has to be
 * installed. Dependency manifests stay as the task left them.
 */
export async function checkBefore(
  worktree: string,
  base: string,
  check: () => Promise<BrowserCheckDto>,
  /** Called with the base commit just before the files are swapped, and null once restored. */
  onSwap: (commit: string | null) => void = () => {},
): Promise<BeforeCheck> {
  const none = (reason: string, errors: string[] = []): BeforeCheck => ({
    commit: base,
    screenshot: false,
    reason,
    errors,
    at: Date.now(),
  });
  if (!(await gitops.listTree(worktree, base)).some((p) => isSource(p) && !NOT_APP_RE.test(p)))
    return none('There was no app before this task.');
  const changed = (await gitops.changedPaths(worktree, base)).map((c) => c.path).filter(isSource);
  if (!changed.length) return none('This task didn’t change the app’s own files.');
  const dirty = new Set(await gitops.uncommittedPaths(worktree));
  if (changed.some((p) => dirty.has(p))) return none('The task has uncommitted changes.');

  let r: BrowserCheckDto;
  onSwap(base);
  try {
    await gitops.setPathsTo(worktree, base, changed);
    r = await check();
  } catch (err) {
    r = { status: 'skipped', reason: (err as Error).message, at: Date.now() };
  } finally {
    // Always put the task's files back, even if the check was aborted or threw.
    await gitops.setPathsTo(worktree, 'HEAD', changed);
    onSwap(null);
  }
  if (r.status === 'skipped')
    return none(`The app couldn’t be opened as it was before: ${r.reason}`);
  if (!r.screenshot)
    return none(
      r.url ? 'The page was blank before this task.' : 'The app didn’t start before this task.',
      r.errors,
    );
  return { commit: base, screenshot: true, reason: null, errors: r.errors, at: r.at };
}

/** Put the task's files back after a crash during `checkBefore`. */
export async function restoreSources(worktree: string, base: string): Promise<void> {
  const changed = (await gitops.changedPaths(worktree, base)).map((c) => c.path).filter(isSource);
  await gitops.setPathsTo(worktree, 'HEAD', changed);
}

/** Remove what running the app wrote into the worktree, so it isn't committed with the task. */
export async function discardNewChanges(worktree: string, known: string[]): Promise<void> {
  const before = new Set(known);
  const fresh = (await gitops.uncommittedPaths(worktree)).filter(
    (p) => !before.has(p) && !p.endsWith('/'),
  );
  if (fresh.length) await gitops.setPathsTo(worktree, 'HEAD', fresh);
}

/** Ports, line numbers and timings differ between two runs of the same failure. */
const gist = (errors: string[]) => (errors[0] ?? '').replace(/\d+/g, '#').slice(0, 300);

/** The app fails the same way without the task's change, so the task isn't what broke it. */
export const failedAlready = (after: BrowserCheckDto, before: BeforeCheck): boolean =>
  after.status === 'failed' &&
  before.errors.length > 0 &&
  (gist(after.errors) === gist(before.errors) || (!after.url && !before.screenshot));

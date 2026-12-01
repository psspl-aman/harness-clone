import { statSync } from 'node:fs';
import { basename, join } from 'node:path';

/** A service folder as stored: relative to the project root, no "./" or trailing slash; null = root. */
export type ServiceCwd = string | null;

const isDir = (abs: string): boolean => {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
};

/** "./api/" → "api", "" / "." → null. Pure: doesn't look at the disk. */
export function tidyServiceCwd(cwd: string | null | undefined): ServiceCwd {
  return (
    cwd
      ?.trim()
      .replace(/\\/g, '/')
      .replace(/^(\.\/)+/, '')
      .replace(/\/+$/, '')
      .replace(/^\.$/, '') || null
  );
}

/**
 * Tidy a service folder and fix a common mix-up: naming the project folder itself
 * ("shop" or "shop/api" for a project at …/shop). When that folder doesn't exist inside
 * the project, the leading project name is dropped, so it resolves from the root.
 */
export function resolveServiceCwd(root: string, cwd: string | null | undefined): ServiceCwd {
  const tidy = tidyServiceCwd(cwd);
  if (!tidy || isDir(join(root, tidy))) return tidy;
  const [first, ...rest] = tidy.split('/');
  return first === basename(root) ? rest.join('/') || null : tidy;
}

/** Folders among `cwds` that aren't directories inside `root` (the root itself always exists). */
export function missingServiceFolders(root: string, cwds: ServiceCwd[]): string[] {
  return cwds.filter((c): c is string => c !== null && !isDir(join(root, c)));
}

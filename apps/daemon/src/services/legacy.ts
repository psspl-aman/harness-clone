import type { LegacyCodebase } from '@ai-harness/shared';

/** How prompts refer to the old code: the exact commit the rebuild started from. */
function where(legacy: LegacyCodebase): string {
  const short = legacy.commit.slice(0, 12);
  return legacy.branch ? `branch \`${legacy.branch}\` (commit ${short})` : `commit ${short}`;
}

/**
 * The instruction every agent of a rebuild project gets about the old code: read-only access
 * through git when the user allowed it, otherwise keep away from it.
 */
export function legacyInstructions(legacy: LegacyCodebase): string {
  const base = `This project is a rebuild: you are building a NEW codebase that replaces the old one. The old code is on ${where(legacy)}; it is not in this folder.`;
  if (legacy.access === 'ignore')
    return `${base} The user wants it ignored: do not read it, check it out or reuse it.`;
  return `${base} You may read it as a reference for behaviour, data and business rules — e.g. \`git ls-tree -r --name-only ${legacy.commit}\` and \`git show ${legacy.commit}:<path>\` — but never check it out, merge it or modify it, and do not copy its structure or stack unless the requirement asks for that.`;
}

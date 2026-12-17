import type { PipelineState, ScreenshotKind } from '@ai-harness/shared';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Screenshots live in the AI Harness data folder, never in the repo. */
export const screenshotDir = (home: string, projectId: string) =>
  join(home, 'artifacts', 'screenshots', projectId);
export const screenshotPath = (
  home: string,
  projectId: string,
  taskId: string,
  kind: ScreenshotKind,
) => join(screenshotDir(home, projectId), `${taskId}-${kind}.jpg`);

/**
 * Put a task's screenshots into its report, under "Browser check". They're embedded as data
 * URIs when the report is read, so a downloaded or exported report has no files to lose.
 */
export function embedScreenshots(
  content: string,
  home: string,
  task: { id: string; projectId: string; pipelineState: PipelineState },
): string {
  const { browserCheck: after, browserBefore: before } = task.pipelineState;
  const image = (kind: ScreenshotKind, label: string, wanted: boolean | undefined) => {
    const path = screenshotPath(home, task.projectId, task.id, kind);
    if (!wanted || !existsSync(path)) return null;
    return `![${label}](data:image/jpeg;base64,${readFileSync(path).toString('base64')})`;
  };
  const a = image('after', 'After this task', after?.status !== 'skipped' && after?.screenshot);
  if (!a) return content;
  const b = image('before', 'Before this task', before?.screenshot);
  const block = b
    ? `| Before | After |\n|---|---|\n| ${b} | ${a} |`
    : `${before?.reason ? `_No “before” screenshot: ${before.reason}_\n\n` : ''}${a}`;
  // The last one: the Documenter's own text comes earlier and could use the same heading.
  const at = content.lastIndexOf('\n## Browser check\n');
  if (at < 0) return content;
  const end = content.indexOf('\n## ', at + 1);
  return end < 0
    ? `${content.trimEnd()}\n\n${block}\n`
    : `${content.slice(0, end).trimEnd()}\n\n${block}\n${content.slice(end)}`;
}

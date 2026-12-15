import type { PipelineFileDto, PipelineKind } from '@ai-harness/shared';
import { execa } from 'execa';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { which } from '../engines/binary';

/** Fixed-location pipeline files (GitHub workflows are listed from their folder). */
const FILES: { path: string; kind: PipelineKind; label: string }[] = [
  { path: '.gitlab-ci.yml', kind: 'gitlab-ci', label: 'GitLab CI' },
  { path: 'bitbucket-pipelines.yml', kind: 'bitbucket', label: 'Bitbucket Pipelines' },
  { path: 'azure-pipelines.yml', kind: 'azure', label: 'Azure Pipelines' },
  { path: '.circleci/config.yml', kind: 'circleci', label: 'CircleCI' },
  { path: 'docker-compose.yml', kind: 'docker-compose', label: 'Docker Compose' },
  { path: 'docker-compose.yaml', kind: 'docker-compose', label: 'Docker Compose' },
  { path: 'compose.yml', kind: 'docker-compose', label: 'Docker Compose' },
  { path: 'compose.yaml', kind: 'docker-compose', label: 'Docker Compose' },
  { path: 'render.yaml', kind: 'other', label: 'Render blueprint' },
  { path: 'app.yaml', kind: 'other', label: 'Google App Engine' },
  { path: 'cloudbuild.yaml', kind: 'other', label: 'Google Cloud Build' },
  { path: 'cloudbuild.yml', kind: 'other', label: 'Google Cloud Build' },
  { path: 'amplify.yml', kind: 'other', label: 'AWS Amplify' },
  { path: 'buildspec.yml', kind: 'other', label: 'AWS CodeBuild' },
  { path: 'appspec.yml', kind: 'other', label: 'AWS CodeDeploy' },
];

const MAX_BYTES = 512 * 1024;
const DEPLOYS =
  /\b(deploy|release|publish|vercel|firebase|netlify|surge|rsync|scp|ssh|kubectl|helm|heroku|flyctl|gh-pages|pages|docker\s+push|aws\s|gcloud|az\s+webapp|terraform\s+apply)\b/i;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
const uniq = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];

/** GitHub Actions: `on:` as a string, a list or a map. */
function githubTriggers(doc: Obj) {
  const on = doc.on ?? doc.true; // YAML 1.1 parsers read a bare `on` as true
  const events = isObj(on) ? Object.keys(on) : strings(on);
  const push = isObj(on) ? on.push : undefined;
  const branches = isObj(push) ? strings(push.branches) : [];
  return {
    runsOnPush: events.includes('push'),
    manual: events.includes('workflow_dispatch'),
    branches,
  };
}

/** GitLab CI: branches named in `only:` / `rules: - if: $CI_COMMIT_BRANCH == "x"` across jobs. */
function gitlabTriggers(doc: Obj, text: string) {
  const branches: string[] = [];
  let manual = false;
  for (const [key, job] of Object.entries(doc)) {
    if (key.startsWith('.') || !isObj(job)) continue;
    branches.push(...strings(job.only).filter((b) => !/^(merge_requests|tags|branches)$/.test(b)));
    if (isObj(job.only)) branches.push(...strings(job.only.refs));
    if (job.when === 'manual') manual = true;
  }
  for (const m of text.matchAll(/\$CI_COMMIT_(?:BRANCH|REF_NAME)\s*==\s*["']([^"']+)["']/g))
    branches.push(m[1]!);
  if (/\$CI_DEFAULT_BRANCH/.test(text) && !branches.length) branches.push('(default branch)');
  if (/when:\s*manual/.test(text)) manual = true;
  return { runsOnPush: true, manual, branches };
}

function bitbucketTriggers(doc: Obj) {
  const p = isObj(doc.pipelines) ? doc.pipelines : {};
  const branches = isObj(p.branches) ? Object.keys(p.branches) : [];
  return {
    runsOnPush: !!p.default || branches.length > 0,
    manual: isObj(p.custom),
    branches,
  };
}

function azureTriggers(doc: Obj) {
  const t = doc.trigger;
  const branches = isObj(t) && isObj(t.branches) ? strings(t.branches.include) : strings(t);
  return { runsOnPush: t !== 'none', manual: false, branches };
}

/** CircleCI: every `filters: branches: only:` in the workflows. */
function circleTriggers(text: string, doc: Obj) {
  const branches: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isObj(v)) {
      if (isObj(v.filters) && isObj(v.filters.branches))
        branches.push(...strings(v.filters.branches.only));
      Object.values(v).forEach(walk);
    }
  };
  walk(doc.workflows);
  return { runsOnPush: true, manual: /type:\s*approval/.test(text), branches };
}

/** Read one file: parse it, then work out when it runs and whether it deploys. */
function inspect(
  dir: string,
  path: string,
  kind: PipelineKind,
  label: string,
  committedText?: string,
): PipelineFileDto {
  const base: PipelineFileDto = {
    path,
    kind,
    label,
    name: null,
    branches: [],
    manual: false,
    deploys: false,
    runsOnPush: false,
    error: null,
  };
  let text = committedText;
  try {
    if (text === undefined) {
      const abs = join(dir, path);
      if (statSync(abs).size > MAX_BYTES) return { ...base, error: 'Too large to check' };
      text = readFileSync(abs, 'utf8');
    }
    if (Buffer.byteLength(text) > MAX_BYTES) return { ...base, error: 'Too large to check' };
  } catch {
    return { ...base, error: 'Could not read the file' };
  }
  const parsed = parseDocument(text, { prettyErrors: true, uniqueKeys: false });
  const err = parsed.errors[0];
  if (err) {
    const line = err.linePos?.[0]?.line;
    const msg = err.message.split('\n')[0]!.replace(/ at line \d+, column \d+:?$/, '');
    return { ...base, error: line ? `Line ${line}: ${msg}` : msg };
  }
  const doc = parsed.toJS({ maxAliasCount: 100 }) as unknown;
  if (!isObj(doc)) return { ...base, error: 'Empty, or not a YAML map' };
  const name = typeof doc.name === 'string' ? doc.name : null;
  const deploys = DEPLOYS.test(path) || DEPLOYS.test(name ?? '') || DEPLOYS.test(text);
  const t =
    kind === 'github-actions'
      ? githubTriggers(doc)
      : kind === 'gitlab-ci'
        ? gitlabTriggers(doc, text)
        : kind === 'bitbucket'
          ? bitbucketTriggers(doc)
          : kind === 'azure'
            ? azureTriggers(doc)
            : kind === 'circleci'
              ? circleTriggers(text, doc)
              : { runsOnPush: false, manual: false, branches: [] as string[] };
  return {
    ...base,
    name,
    deploys: kind === 'docker-compose' ? false : deploys,
    runsOnPush: t.runsOnPush,
    manual: t.manual,
    branches: uniq(t.branches),
  };
}

/** Every CI/CD and deploy YAML file in a project, checked. */
export function detectPipelines(dir: string): PipelineFileDto[] {
  if (!dir || !existsSync(dir)) return [];
  const out: PipelineFileDto[] = [];
  const wf = join(dir, '.github', 'workflows');
  try {
    for (const f of readdirSync(wf).sort())
      if (/\.ya?ml$/i.test(f))
        out.push(inspect(dir, `.github/workflows/${f}`, 'github-actions', 'GitHub Actions'));
  } catch {
    // No workflows folder.
  }
  for (const f of FILES)
    if (existsSync(join(dir, f.path))) out.push(inspect(dir, f.path, f.kind, f.label));
  return out;
}

/** Pipeline YAML from the exact commit being pushed, including workflows on another branch. */
export async function detectPipelinesAtCommit(
  dir: string,
  commit: string,
): Promise<PipelineFileDto[]> {
  const binary = await which('git');
  if (!binary) throw new Error('Git is not installed');
  const listing = await execa(binary, ['ls-tree', '-rz', '--name-only', commit], { cwd: dir });
  const paths = listing.stdout.split('\0');
  const workflows = paths
    .filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path))
    .sort()
    .map((path) => ({ path, kind: 'github-actions' as const, label: 'GitHub Actions' }));
  const files = [...workflows, ...FILES.filter((file) => paths.includes(file.path))];
  return Promise.all(
    files.map(async (file) => {
      const contents = await execa(binary, ['show', `${commit}:${file.path}`], { cwd: dir });
      return inspect(dir, file.path, file.kind, file.label, contents.stdout);
    }),
  );
}

/** The pipeline file a deploy follows; the first one that deploys on push when none is picked. */
export function pickPipeline(
  pipelines: PipelineFileDto[],
  file: string | null | undefined,
): PipelineFileDto | null {
  if (file) return pipelines.find((p) => p.path === file) ?? null;
  return (
    pipelines.find((p) => p.runsOnPush && p.deploys) ?? pipelines.find((p) => p.runsOnPush) ?? null
  );
}

/** The real branch a push should go to so the pipeline runs (patterns like `release/*` don't count). */
export function pipelineBranch(p: PipelineFileDto | null): string | null {
  return p?.branches.find((b) => /^[\w./-]+$/.test(b) && !b.startsWith('(')) ?? null;
}

/** For agent prompts: which files keep the project building and deploying. */
export function pipelineNotes(pipelines: PipelineFileDto[]): string[] {
  return pipelines.map((p) => {
    const when = p.runsOnPush
      ? p.branches.length
        ? `runs on push to ${p.branches.join(', ')}`
        : 'runs on push'
      : p.kind === 'docker-compose'
        ? 'defines how the app runs in containers'
        : 'deploy configuration';
    return `\`${p.path}\` (${p.label}${p.name ? `: ${p.name}` : ''}) — ${when}${p.deploys ? ', deploys' : ''}`;
  });
}

/** Pipeline files a task left as invalid YAML that were fine (or absent) on the working branch. */
export function brokenPipelines(baseDir: string, worktree: string): PipelineFileDto[] {
  const before = new Map(detectPipelines(baseDir).map((p) => [p.path, p.error]));
  return detectPipelines(worktree).filter((p) => p.error && !before.get(p.path));
}

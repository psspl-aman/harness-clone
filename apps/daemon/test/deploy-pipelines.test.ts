import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  brokenPipelines,
  detectPipelines,
  detectPipelinesAtCommit,
  pickPipeline,
  pipelineBranch,
  pipelineNotes,
} from '../src/services/deploy-pipelines';
import { developerPrompt, type RoleContext } from '../src/services/orchestrator/prompts';
import { GIT_ID, tempDir } from './helpers';

const DEPLOY_WORKFLOW = `name: Deploy
on:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm run build
      - run: npx vercel deploy --prod --token \${{ secrets.VERCEL_TOKEN }}
`;
const CI_WORKFLOW = `name: CI
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;

describe('pipeline files', () => {
  let dir: string;
  const write = (path: string, text: string, root = dir) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  beforeEach(() => {
    dir = tempDir('af-pipelines-');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  it('finds GitHub workflows and reads their triggers', () => {
    write('.github/workflows/deploy.yml', DEPLOY_WORKFLOW);
    write('.github/workflows/ci.yaml', CI_WORKFLOW);
    write('.github/workflows/README.md', '# not a workflow');
    const found = detectPipelines(dir);
    expect(found.map((p) => p.path)).toEqual([
      '.github/workflows/ci.yaml',
      '.github/workflows/deploy.yml',
    ]);
    expect(found[1]).toMatchObject({
      kind: 'github-actions',
      label: 'GitHub Actions',
      name: 'Deploy',
      branches: ['main'],
      manual: true,
      deploys: true,
      runsOnPush: true,
      error: null,
    });
    expect(found[0]).toMatchObject({ name: 'CI', branches: [], deploys: false, runsOnPush: true });
    // The deploy workflow wins, and pushing to main starts it.
    const picked = pickPipeline(found, null);
    expect(picked?.path).toBe('.github/workflows/deploy.yml');
    expect(pipelineBranch(picked)).toBe('main');
  });

  it('reads GitLab, Bitbucket and Compose files', () => {
    write(
      '.gitlab-ci.yml',
      `stages: [build, deploy]
.template: { image: node }
deploy_prod:
  stage: deploy
  script: [ "ssh deploy@server ./release.sh" ]
  rules:
    - if: $CI_COMMIT_BRANCH == "production"
      when: manual
`,
    );
    write(
      'bitbucket-pipelines.yml',
      `pipelines:
  branches:
    release:
      - step: { script: [ "npm run deploy" ] }
`,
    );
    write('compose.yaml', 'services:\n  web:\n    build: .\n    ports: ["3000:3000"]\n');
    const byKind = Object.fromEntries(detectPipelines(dir).map((p) => [p.kind, p]));
    expect(byKind['gitlab-ci']).toMatchObject({
      branches: ['production'],
      manual: true,
      deploys: true,
    });
    expect(byKind.bitbucket).toMatchObject({ branches: ['release'], runsOnPush: true });
    expect(byKind['docker-compose']).toMatchObject({ deploys: false, runsOnPush: false });
  });

  it('reports invalid YAML with its line, and only blames a task for files it broke', () => {
    write('.github/workflows/deploy.yml', DEPLOY_WORKFLOW);
    const work = tempDir('af-pipelines-wt-');
    try {
      write('.github/workflows/deploy.yml', 'on:\n  push:\n branches: [main]\n  bad: [\n', work);
      const [broken] = detectPipelines(work);
      expect(broken!.error).toMatch(/^Line \d+: /);
      expect(brokenPipelines(dir, work).map((p) => p.path)).toEqual([
        '.github/workflows/deploy.yml',
      ]);
      // Already broken on the working branch: not this task's fault.
      expect(brokenPipelines(work, work)).toEqual([]);
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('reads committed GitHub and GitLab YAML independently of working-copy changes', async () => {
    write('.github/workflows/deploy.yml', DEPLOY_WORKFLOW);
    write('.gitlab-ci.yml', 'deploy:\n  script: npm run deploy\n');
    const expected = detectPipelines(dir);
    const git = (...args: string[]) =>
      execFileSync('git', [...GIT_ID, ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'Add pipelines');
    const commit = git('rev-parse', 'HEAD');

    write('.github/workflows/deploy.yml', 'on: [\n');
    write('.github/workflows/untracked.yml', 'on: [\n');
    rmSync(join(dir, '.gitlab-ci.yml'));
    expect(await detectPipelinesAtCommit(dir, commit)).toEqual(expected);

    git('add', '.github/workflows/deploy.yml');
    git('commit', '-qm', 'Break committed workflow');
    write('.github/workflows/deploy.yml', DEPLOY_WORKFLOW);
    const committed = await detectPipelinesAtCommit(dir, git('rev-parse', 'HEAD'));
    expect(committed[0]!.error).toMatch(/^Line \d+:/);
    expect(committed.some((file) => file.path.endsWith('untracked.yml'))).toBe(false);
    expect(committed.find((file) => file.kind === 'gitlab-ci')?.error).toBeNull();
  });

  it('tells agents to keep the pipelines working', () => {
    write('.github/workflows/deploy.yml', DEPLOY_WORKFLOW);
    const notes = pipelineNotes(detectPipelines(dir));
    expect(notes).toEqual([
      '`.github/workflows/deploy.yml` (GitHub Actions: Deploy) — runs on push to main, deploys',
    ]);
    const ctx = {
      project: {
        name: 'Shop',
        description: null,
        stack: ['Node'],
        commands: {},
        conventions: [],
        legacy: null,
        pipelines: notes,
      },
      memory: [],
      memoryBudget: 1000,
      task: {
        key: 'SHOP-1',
        title: 'Switch to pnpm',
        type: 'chore',
        priority: 'medium',
        complexity: 's',
        description: '',
        acceptanceCriteria: [],
        subtasks: [],
        affectedAreas: [],
      },
      dependencies: [],
      branch: 'af/shop-1',
      workingBranch: 'main',
      notes: [],
    } as unknown as RoleContext;
    const prompt = developerPrompt(ctx);
    expect(prompt).toContain('## CI/CD pipelines (keep them working)');
    expect(prompt).toContain('.github/workflows/deploy.yml');
    expect(prompt).toMatch(/Never delete, disable or weaken them/);
  });
});

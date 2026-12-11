'use client';

import type {
  DeployConfig,
  DeployOverviewDto,
  DeployTarget,
  DeploymentDto,
  PipelineFileDto,
  ProjectDetail,
  SshAuth,
  SshStrategy,
  SshTestResult,
} from '@ai-harness/shared';
import { checkPrivateKey } from '@ai-harness/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  CircleSlash,
  ExternalLink,
  Flame,
  GitBranch,
  KeyRound,
  Loader2,
  Paperclip,
  PlugZap,
  Rocket,
  Save,
  ScrollText,
  Server,
  Square,
  TerminalSquare,
  Trash2,
  Triangle,
  TriangleAlert,
  Workflow,
  XCircle,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useWorkspaceUi } from '@/components/workspace/store';
import { api, ApiClientError, qk } from '@/lib/api';
import { formatDuration, timeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';

const errMsg = (e: unknown) => (e instanceof ApiClientError ? e.message : String(e));
// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '');

export const TARGETS: Record<DeployTarget, { label: string; icon: typeof Rocket; blurb: string }> =
  {
    vercel: {
      label: 'Vercel',
      icon: Triangle,
      blurb: 'Next.js, React, Vue, static sites and Flutter web',
    },
    firebase: {
      label: 'Firebase Hosting',
      icon: Flame,
      blurb: 'Static sites and Flutter web, plus functions',
    },
    git: {
      label: 'Git push',
      icon: GitBranch,
      blurb: 'Push to a branch your host deploys from — any project',
    },
    ssh: {
      label: 'SSH server',
      icon: Server,
      blurb: 'Your own server or VPS: upload or git pull, then restart',
    },
    pipeline: {
      label: 'CI/CD pipeline',
      icon: Workflow,
      blurb: 'The project’s own YAML pipeline — GitHub Actions, GitLab CI…',
    },
    custom: {
      label: 'Custom command',
      icon: TerminalSquare,
      blurb: 'Netlify, rsync, Docker, a script…',
    },
  };

export function useDeploy(projectId: string) {
  return useQuery({
    queryKey: qk.deploy(projectId),
    queryFn: () => api.deploy.overview(projectId),
  });
}

/** Start a deploy (the header button and the Deploy tab share it). */
export function useStartDeploy(projectId: string) {
  const showTerminal = useWorkspaceUi((s) => s.showTerminal);
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.deploy.start(projectId),
    onSuccess: (d) => {
      qc.setQueryData<DeployOverviewDto>(qk.deploy(projectId), (o) =>
        o && !o.deployments.some((x) => x.id === d.id)
          ? { ...o, deployments: [d, ...o.deployments] }
          : o,
      );
      if (d.terminalId) showTerminal(d.terminalId);
    },
    onError: (e) => toast.error('Could not start the deploy', { description: errMsg(e) }),
  });
}

type Draft = DeployConfig & {
  token: string;
  clearToken: boolean;
  /** SSH: a new password / key passphrase (empty keeps the saved one unless cleared). */
  password: string;
  clearPassword: boolean;
};

/** What the draft's secrets add to a save / test request. */
function secretFields(d: Draft) {
  return {
    ...(d.token.trim() ? { token: d.token.trim() } : d.clearToken ? { token: null } : {}),
    ...(d.password ? { password: d.password } : d.clearPassword ? { password: null } : {}),
  };
}

/** Set up where the project deploys, deploy it, and see past deploys. */
export function DeployTab({ project }: { project: ProjectDetail }) {
  const q = useDeploy(project.id);
  if (q.isPending)
    return (
      <div className="mx-auto max-w-4xl space-y-4 p-4 md:p-6">
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </div>
    );
  if (q.isError || !q.data)
    return <p className="text-destructive p-6 text-sm">Could not load deploy settings.</p>;
  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4 md:p-6">
      <ConfigCard key={JSON.stringify(q.data.config)} project={project} data={q.data} />
      {q.data.pipelines.length > 0 && <PipelinesCard pipelines={q.data.pipelines} />}
      <HistoryCard projectId={project.id} data={q.data} />
    </div>
  );
}

function ConfigCard({ project, data }: { project: ProjectDetail; data: DeployOverviewDto }) {
  const qc = useQueryClient();
  const saved = data.config;
  const initial: Draft = {
    ...(saved ?? data.defaults[data.suggested ?? 'vercel']),
    token: '',
    clearToken: false,
    password: '',
    clearPassword: false,
  };
  const [draft, setDraft] = useState<Draft>(initial);
  const [touched, setTouched] = useState(!saved);
  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setTouched(true);
  };
  const pickTarget = (target: DeployTarget) => {
    if (target === draft.target) return;
    const base = saved?.target === target ? saved : data.defaults[target];
    set({
      ...base,
      auto: draft.auto,
      autoBranch: draft.autoBranch,
      token: '',
      clearToken: false,
      password: '',
      clearPassword: false,
    });
  };
  const deploy = useStartDeploy(project.id);
  const running = data.deployments.find((d) => d.status === 'running');

  const save = useMutation({
    mutationFn: () => {
      const { token: _t, clearToken: _c, password: _p, clearPassword: _cp, ...config } = draft;
      return api.deploy.saveConfig(project.id, { ...config, ...secretFields(draft) });
    },
    onSuccess: (o) => {
      qc.setQueryData(qk.deploy(project.id), o);
      toast.success('Deploy settings saved', {
        description: o.config?.auto
          ? `New commits on ${o.config.watchBranch} deploy automatically.`
          : undefined,
      });
    },
    onError: (e) => toast.error('Could not save', { description: errMsg(e) }),
  });
  const remove = useMutation({
    mutationFn: () => api.deploy.removeConfig(project.id),
    onSuccess: (o) => qc.setQueryData(qk.deploy(project.id), o),
    onError: (e) => toast.error('Could not remove', { description: errMsg(e) }),
  });

  const tokenEnv =
    draft.target === 'vercel'
      ? 'VERCEL_TOKEN'
      : draft.target === 'firebase'
        ? 'FIREBASE_TOKEN'
        : draft.target === 'custom'
          ? 'DEPLOY_TOKEN'
          : null;
  const hasSavedToken = !!saved?.hasToken && saved.target === draft.target && !draft.clearToken;
  const hasBuild = !!project.commands.build?.trim();
  const hasTest = !!project.commands.test?.trim();
  const branches = data.branches;
  const watch = draft.autoBranch || project.workingBranch || project.defaultBranch || '';

  return (
    <Card className="gap-4 shadow-xs">
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <Rocket className="text-primary size-4" /> Deploy
          </CardTitle>
          <CardDescription>
            Where the project goes live. Deploy by hand, or automatically whenever a branch gets new
            commits (for example when a task is merged).
          </CardDescription>
        </div>
        {saved && (
          <Button
            size="sm"
            onClick={() => deploy.mutate()}
            disabled={deploy.isPending || !!running || touched}
            title={touched ? 'Save your changes first' : undefined}
            data-testid="deploy-now"
          >
            {deploy.isPending || running ? <Loader2 className="animate-spin" /> : <Rocket />}
            {running ? 'Deploying…' : 'Deploy now'}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Deploy target">
          {(Object.keys(TARGETS) as DeployTarget[]).map((t) => {
            const { label, icon: Icon, blurb } = TARGETS[t];
            return (
              <button
                key={t}
                type="button"
                role="radio"
                aria-checked={draft.target === t}
                onClick={() => pickTarget(t)}
                className={cn(
                  'hover:bg-accent/50 flex items-start gap-3 rounded-lg border p-3 text-left transition-colors',
                  draft.target === t && 'border-primary bg-accent/40 ring-primary/30 ring-2',
                )}
              >
                <Icon className="text-primary mt-0.5 size-4 shrink-0" />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {label}
                    {data.suggested === t && (
                      <Badge variant="secondary" className="text-[10px]">
                        Detected
                      </Badge>
                    )}
                  </span>
                  <span className="text-muted-foreground block text-xs">{blurb}</span>
                </span>
              </button>
            );
          })}
        </div>

        {draft.target === 'vercel' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Folder to upload" hint="Empty = the whole project (Vercel builds it).">
              <Input
                value={draft.dir ?? ''}
                placeholder={project.isFlutter ? 'build/web' : '(project root)'}
                onChange={(e) => set({ dir: e.target.value || null })}
              />
            </Field>
            <Field label="Environment" hint="Preview deploys get their own URL.">
              <label className="flex h-9 items-center gap-2 text-sm">
                <Switch
                  checked={draft.production}
                  onCheckedChange={(v) => set({ production: v })}
                />
                {draft.production ? 'Production' : 'Preview'}
              </label>
            </Field>
            {!data.cli.vercel && (
              <Note>
                The Vercel CLI isn’t installed, so deploys run it with <code>npx</code> (slower the
                first time). <code>npm i -g vercel</code> to install it.
              </Note>
            )}
          </div>
        )}

        {draft.target === 'firebase' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Firebase project id" hint="Empty = the default in .firebaserc.">
              <Input
                value={draft.firebaseProject ?? ''}
                placeholder="my-app-1234"
                onChange={(e) => set({ firebaseProject: e.target.value.trim() || null })}
              />
            </Field>
            <Field label="What to deploy" hint="Passed to --only.">
              <Input
                value={draft.firebaseOnly ?? ''}
                placeholder="hosting"
                onChange={(e) => set({ firebaseOnly: e.target.value.trim() || null })}
              />
            </Field>
            {!data.detected.firebaseJson && (
              <Note warn>
                There’s no <code>firebase.json</code> in the project. Run{' '}
                <code>firebase init hosting</code> in it once (public folder{' '}
                <code>{project.isFlutter ? 'build/web' : 'dist'}</code>).
              </Note>
            )}
          </div>
        )}

        {draft.target === 'git' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <RemoteField data={data} draft={draft} set={set} />
            <Field label="Deploy branch" hint="Created on the remote if it doesn't exist.">
              <Input
                value={draft.gitBranch ?? ''}
                placeholder="production"
                onChange={(e) => set({ gitBranch: e.target.value.trim() || null })}
              />
            </Field>
            <Note>
              Connect your host to this branch once — Vercel, Netlify, Render, Cloudflare Pages,
              GitHub Pages or your server’s git hook — and every push deploys.
              {!data.remotes.length &&
                ' This project has no git remote yet: add one in the Git tab.'}
            </Note>
          </div>
        )}

        {draft.target === 'pipeline' && <PipelineFields data={data} draft={draft} set={set} />}

        {draft.target === 'ssh' && (
          <SshFields
            project={project}
            data={data}
            draft={draft}
            set={set}
            hasSavedKey={hasSavedToken}
            hasSavedPassword={
              !!saved?.hasPassword && saved.target === 'ssh' && !draft.clearPassword
            }
          />
        )}

        {draft.target === 'custom' && (
          <Field label="Deploy command" hint="Runs in the project folder.">
            <Input
              className="font-mono text-xs"
              value={draft.command ?? ''}
              placeholder="netlify deploy --prod --dir=dist"
              onChange={(e) => set({ command: e.target.value || null })}
            />
          </Field>
        )}

        {tokenEnv && (
          <Field
            label={`Token (${tokenEnv})`}
            hint={
              draft.target === 'vercel'
                ? 'Optional: create one at vercel.com/account/tokens. Without it, the CLI uses this machine’s `vercel login`.'
                : draft.target === 'firebase'
                  ? 'Optional: from `firebase login:ci`. Without it, the CLI uses this machine’s `firebase login`.'
                  : 'Optional: passed to your command as DEPLOY_TOKEN.'
            }
          >
            <div className="flex gap-2">
              <Input
                type="password"
                autoComplete="off"
                value={draft.token}
                placeholder={hasSavedToken ? '•••••••• saved' : 'Paste a token'}
                onChange={(e) => set({ token: e.target.value })}
              />
              {hasSavedToken && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => set({ clearToken: true, token: '' })}
                >
                  Clear
                </Button>
              )}
            </div>
          </Field>
        )}

        <div className="space-y-2">
          <Label className="text-xs font-medium">Before deploying</Label>
          <label className={cn('flex items-center gap-2 text-sm', !hasTest && 'opacity-50')}>
            <Checkbox
              checked={draft.runTests}
              disabled={!hasTest}
              onCheckedChange={(v) => set({ runTests: v === true })}
            />
            Run tests{' '}
            <code className="text-muted-foreground text-xs">
              {project.commands.test ?? '(no test command)'}
            </code>
          </label>
          <label className={cn('flex items-center gap-2 text-sm', !hasBuild && 'opacity-50')}>
            <Checkbox
              checked={draft.runBuild}
              disabled={!hasBuild}
              onCheckedChange={(v) => set({ runBuild: v === true })}
            />
            Build{' '}
            <code className="text-muted-foreground text-xs">
              {project.commands.build ?? '(no build command)'}
            </code>
          </label>
        </div>

        <div className="space-y-2 rounded-lg border p-3">
          <label className="flex items-center gap-2 text-sm font-medium">
            <Switch checked={draft.auto} onCheckedChange={(v) => set({ auto: v })} />
            Auto deploy
          </label>
          <p className="text-muted-foreground text-xs">
            Deploys by itself when the branch gets new commits — a merged task, a commit, a pull.
            Commits already there when you switch it on aren’t deployed.
          </p>
          {draft.auto && (
            <Field label="Watch branch">
              <Select
                value={watch || undefined}
                onValueChange={(v) => set({ autoBranch: v === project.workingBranch ? null : v })}
              >
                <SelectTrigger className="w-full sm:w-72">
                  <SelectValue placeholder="Pick a branch" />
                </SelectTrigger>
                <SelectContent>
                  {[...new Set([watch, ...branches].filter(Boolean))].map((b) => (
                    <SelectItem key={b} value={b}>
                      {b}
                      {b === project.workingBranch ? ' (working branch)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        </div>

        {saved && !touched && (
          <div className="bg-muted/50 rounded-md px-3 py-2">
            <p className="text-muted-foreground mb-1 text-[11px] font-medium">Runs</p>
            <code className="block font-mono text-xs break-all">{saved.commandPreview}</code>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => save.mutate()}
            disabled={save.isPending || (!touched && !!saved)}
          >
            {save.isPending ? <Loader2 className="animate-spin" /> : <Save />}
            {saved ? 'Save' : 'Set up deploy'}
          </Button>
          {saved && touched && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setDraft(initial);
                setTouched(false);
              }}
            >
              Discard
            </Button>
          )}
          {saved && (
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground ml-auto"
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
            >
              <Trash2 /> Remove
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

type SetDraft = (patch: Partial<Draft>) => void;

function RemoteField({
  data,
  draft,
  set,
}: {
  data: DeployOverviewDto;
  draft: Draft;
  set: SetDraft;
}) {
  return (
    <Field label="Remote">
      {data.remotes.length ? (
        <Select value={draft.gitRemote ?? 'origin'} onValueChange={(v) => set({ gitRemote: v })}>
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {data.remotes.map((r) => (
              <SelectItem key={r} value={r}>
                {r}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input
          value={draft.gitRemote ?? ''}
          placeholder="origin"
          onChange={(e) => set({ gitRemote: e.target.value.trim() || null })}
        />
      )}
    </Field>
  );
}

/** Deploy through the project's own pipeline: push to the branch it runs on. */
function PipelineFields({
  data,
  draft,
  set,
}: {
  data: DeployOverviewDto;
  draft: Draft;
  set: SetDraft;
}) {
  const usable = data.pipelines.filter((p) => p.runsOnPush);
  const chosen = usable.find((p) => p.path === draft.pipelineFile) ?? usable[0] ?? null;
  if (!usable.length)
    return (
      <Note warn>
        No pipeline that runs on a push was found. AI Harness looks for{' '}
        <code>.github/workflows/*.yml</code>, <code>.gitlab-ci.yml</code>,{' '}
        <code>bitbucket-pipelines.yml</code>, <code>azure-pipelines.yml</code> and{' '}
        <code>.circleci/config.yml</code>.
      </Note>
    );
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Pipeline" hint={chosen ? pipelineWhen(chosen) : undefined}>
        <Select
          value={chosen?.path}
          onValueChange={(path) => {
            const p = usable.find((x) => x.path === path);
            set({
              pipelineFile: path,
              ...(p?.branches[0] && /^[\w./-]+$/.test(p.branches[0])
                ? { gitBranch: p.branches[0] }
                : {}),
            });
          }}
        >
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {usable.map((p) => (
              <SelectItem key={p.path} value={p.path}>
                {p.name ?? p.path} · {p.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Push to branch" hint="Pushing here starts the pipeline.">
        <Input
          value={draft.gitBranch ?? ''}
          placeholder={chosen?.branches[0] ?? 'main'}
          onChange={(e) => set({ gitBranch: e.target.value.trim() || null })}
        />
      </Field>
      <RemoteField data={data} draft={draft} set={set} />
      {chosen?.error && (
        <Note warn>
          <code>{chosen.path}</code> isn’t valid YAML ({chosen.error}). Deploys stay blocked until
          it’s fixed.
        </Note>
      )}
      <Note>
        Before each deploy, every pipeline file is checked; a broken one is never pushed.{' '}
        {chosen?.kind === 'github-actions'
          ? 'With GitHub connected (Integrations), the run is followed here until it passes or fails.'
          : `The run itself shows on ${chosen?.label ?? 'your CI'}.`}
      </Note>
    </div>
  );
}

const pipelineWhen = (p: PipelineFileDto) =>
  p.runsOnPush
    ? p.branches.length
      ? `Runs on push to ${p.branches.join(', ')}`
      : 'Runs on every push'
    : p.kind === 'docker-compose'
      ? 'How the app runs in containers'
      : 'Deploy configuration';

/** Deploy to a server over SSH: upload the files or have it pull, then run a command there. */
function SshFields({
  project,
  data,
  draft,
  set,
  hasSavedKey,
  hasSavedPassword,
}: {
  project: ProjectDetail;
  data: DeployOverviewDto;
  draft: Draft;
  set: SetDraft;
  hasSavedKey: boolean;
  hasSavedPassword: boolean;
}) {
  const [result, setResult] = useState<SshTestResult | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [keyName, setKeyName] = useState<string | null>(null);
  const typedKey = draft.token.trim() ? checkPrivateKey(draft.token) : null;
  const byPassword = draft.sshAuth === 'password';
  const savedAuth = data.config?.target === 'ssh' ? data.config.sshAuth : null;
  const pickAuth = (sshAuth: SshAuth) => {
    if (sshAuth === draft.sshAuth) return;
    // A password isn't a passphrase (nor the other way round): switching asks for it again.
    set({
      sshAuth,
      password: '',
      clearPassword: !!data.config?.hasPassword && sshAuth !== savedAuth,
    });
    setResult(null);
  };
  const attach = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 16_000) {
      toast.error('That file is too big to be a private key');
      return;
    }
    set({ token: (await file.text()).trim(), clearToken: false });
    setKeyName(file.name);
    setResult(null);
  };
  const test = useMutation({
    mutationFn: () => {
      const { token: _t, clearToken: _c, password: _p, clearPassword: _cp, ...config } = draft;
      return api.deploy.testSsh(project.id, { ...config, ...secretFields(draft) });
    },
    onMutate: () => setResult(null),
    onSuccess: setResult,
    onError: (e) => setResult({ ok: false, message: errMsg(e) }),
  });
  const compose = data.pipelines.some((p) => p.kind === 'docker-compose');
  const strategies: { id: SshStrategy; label: string; blurb: string }[] = [
    {
      id: 'upload',
      label: 'Upload files',
      blurb: 'Sends the project (or a build folder). .git, node_modules and .env files stay here.',
    },
    {
      id: 'pull',
      label: 'Pull on the server',
      blurb: 'Pushes the branch, then the server runs git pull in its own checkout.',
    },
  ];
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Server" hint="Host name or IP address.">
        <Input
          value={draft.sshHost ?? ''}
          placeholder="203.0.113.10"
          onChange={(e) => set({ sshHost: e.target.value.trim() || null })}
        />
      </Field>
      <div className="grid grid-cols-[1fr_6rem] gap-3">
        <Field label="User">
          <Input
            value={draft.sshUser ?? ''}
            placeholder="deploy"
            onChange={(e) => set({ sshUser: e.target.value.trim() || null })}
          />
        </Field>
        <Field label="Port">
          <Input
            inputMode="numeric"
            value={draft.sshPort ?? ''}
            placeholder="22"
            onChange={(e) => {
              const n = Number(e.target.value.replace(/\D/g, ''));
              set({ sshPort: n > 0 ? Math.min(n, 65535) : null });
            }}
          />
        </Field>
      </div>
      <Field label="Folder on the server" hint="Absolute, e.g. /var/www/app or ~/app.">
        <Input
          className="font-mono text-xs"
          value={draft.sshPath ?? ''}
          placeholder="/var/www/app"
          onChange={(e) => set({ sshPath: e.target.value.trim() || null })}
        />
      </Field>
      <div className="space-y-1.5">
        <Label className="text-xs font-medium">How the code gets there</Label>
        <div className="grid gap-2" role="radiogroup" aria-label="SSH deploy method">
          {strategies.map((st) => (
            <button
              key={st.id}
              type="button"
              role="radio"
              aria-checked={draft.sshStrategy === st.id}
              onClick={() => set({ sshStrategy: st.id })}
              className={cn(
                'hover:bg-accent/50 rounded-md border px-3 py-2 text-left transition-colors',
                draft.sshStrategy === st.id && 'border-primary bg-accent/40',
              )}
            >
              <span className="block text-sm font-medium">{st.label}</span>
              <span className="text-muted-foreground block text-[11px]">{st.blurb}</span>
            </button>
          ))}
        </div>
      </div>
      {draft.sshStrategy === 'upload' ? (
        <Field label="Folder to upload" hint="Empty = the whole project.">
          <Input
            value={draft.dir ?? ''}
            placeholder={project.isFlutter ? 'build/web' : '(project root) or dist'}
            onChange={(e) => set({ dir: e.target.value || null })}
          />
        </Field>
      ) : (
        <>
          <RemoteField data={data} draft={draft} set={set} />
          <Field label="Branch the server pulls">
            <Input
              value={draft.gitBranch ?? ''}
              placeholder="main"
              onChange={(e) => set({ gitBranch: e.target.value.trim() || null })}
            />
          </Field>
        </>
      )}
      <div className="sm:col-span-2">
        <Field
          label="Then run on the server"
          hint="Runs in the folder on the server after the code arrives — install, migrate, restart."
        >
          <Input
            className="font-mono text-xs"
            value={draft.sshCommand ?? ''}
            placeholder={
              compose ? 'docker compose up -d --build' : 'npm ci --omit=dev && pm2 restart app'
            }
            onChange={(e) => set({ sshCommand: e.target.value || null })}
          />
        </Field>
      </div>
      <div className="space-y-1.5 sm:col-span-2">
        <Label className="text-xs font-medium">Log in with</Label>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="SSH login">
          {(
            [
              { id: 'key', label: 'SSH key' },
              { id: 'password', label: 'Password' },
            ] as const
          ).map((a) => (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={draft.sshAuth === a.id}
              onClick={() => pickAuth(a.id)}
              className={cn(
                'hover:bg-accent/50 rounded-md border px-3 py-1.5 text-sm transition-colors',
                draft.sshAuth === a.id && 'border-primary bg-accent/40 font-medium',
              )}
            >
              {a.label}
            </button>
          ))}
        </div>
      </div>
      {!byPassword && (
        <div className="sm:col-span-2">
          <Field
            label="Private key"
            hint="Optional. Attach the key file (e.g. ~/.ssh/id_ed25519, not the .pub) or paste it. Without one, this computer’s own SSH keys and agent are used. Stored encrypted."
          >
            <div className="flex items-start gap-2">
              {keyName && draft.token ? (
                <div className="bg-muted/40 flex min-h-9 flex-1 items-center gap-2 rounded-md border px-3 text-sm">
                  <KeyRound className="text-muted-foreground size-4 shrink-0" />
                  <span className="truncate font-mono text-xs">{keyName}</span>
                  <span className="text-muted-foreground text-xs">attached</span>
                </div>
              ) : (
                <Textarea
                  rows={hasSavedKey && !draft.token ? 1 : 3}
                  autoComplete="off"
                  spellCheck={false}
                  className="max-h-28 font-mono text-[11px] [-webkit-text-security:disc]"
                  value={draft.token}
                  placeholder={
                    hasSavedKey ? '•••••••• key saved' : '-----BEGIN OPENSSH PRIVATE KEY-----' // gforge:allow — not a secret
                  }
                  onChange={(e) => {
                    set({ token: e.target.value });
                    setKeyName(null);
                  }}
                  aria-label="Private key"
                />
              )}
              <div className="flex shrink-0 flex-col gap-1">
                <input
                  ref={fileInput}
                  type="file"
                  className="hidden"
                  data-testid="ssh-key-file"
                  onChange={(e) => {
                    void attach(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
                  <Paperclip /> Attach key file
                </Button>
                {(hasSavedKey || draft.token) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      set({ clearToken: hasSavedKey, token: '' });
                      setKeyName(null);
                    }}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </div>
            {typedKey?.error ? (
              <p className="text-destructive text-xs">{typedKey.error}</p>
            ) : typedKey?.encrypted ? (
              <p className="text-muted-foreground text-xs">
                This key is protected by a passphrase — enter it below.
              </p>
            ) : null}
          </Field>
        </div>
      )}
      {(byPassword || typedKey?.encrypted || hasSavedPassword || draft.password) && (
        <Field
          label={byPassword ? 'Password' : 'Key passphrase' /* gforge:allow */}
          hint={
            byPassword
              ? 'The SSH password of that user. Stored encrypted; the server must allow password logins.'
              : 'Unlocks the private key. Stored encrypted.'
          }
        >
          <div className="flex items-center gap-2">
            <Input
              type="password"
              autoComplete="new-password"
              value={draft.password}
              placeholder={hasSavedPassword ? '•••••••• saved' : ''}
              onChange={(e) => set({ password: e.target.value })}
              aria-label={byPassword ? 'Password' : 'Key passphrase' /* gforge:allow */}
            />
            {hasSavedPassword && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => set({ clearPassword: true, password: '' })}
              >
                Clear
              </Button>
            )}
          </div>
        </Field>
      )}
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => test.mutate()}
          disabled={test.isPending || !draft.sshHost}
        >
          {test.isPending ? <Loader2 className="animate-spin" /> : <PlugZap />} Test connection
        </Button>
        {result && (
          <p
            role="status"
            className={cn(
              'flex min-w-0 flex-1 items-start gap-1.5 text-xs',
              result.ok ? 'text-success' : 'text-destructive',
            )}
          >
            {result.ok ? (
              <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
            ) : (
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            )}
            {result.message}
          </p>
        )}
      </div>
      {(!data.cli.ssh || (draft.sshStrategy === 'upload' && !data.cli.tar)) && (
        <Note warn>
          {!data.cli.ssh ? (
            <>
              <code>ssh</code> isn’t installed on this computer — install OpenSSH (it comes with Git
              for Windows).
            </>
          ) : (
            <>
              <code>tar</code> isn’t installed on this computer — uploads need it.
            </>
          )}
        </Note>
      )}
    </div>
  );
}

/** The project's CI/CD and deploy YAML, and the promise that agents keep it working. */
function PipelinesCard({ pipelines }: { pipelines: PipelineFileDto[] }) {
  return (
    <Card className="gap-3 shadow-xs">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Workflow className="text-primary size-4" /> CI/CD files
        </CardTitle>
        <CardDescription>
          Kept working as the code changes: agents update these files when a change affects
          building, testing or deploying, and a task that leaves one invalid goes back for a fix.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y" data-testid="pipelines">
          {pipelines.map((p) => (
            <li key={p.path} className="flex items-start gap-3 py-2.5">
              {p.error ? (
                <XCircle className="text-destructive mt-0.5 size-4 shrink-0" aria-label="Invalid" />
              ) : (
                <CheckCircle2 className="text-success mt-0.5 size-4 shrink-0" aria-label="Valid" />
              )}
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                  <code className="font-mono text-xs">{p.path}</code>
                  <Badge variant="outline" className="text-[10px] font-normal">
                    {p.label}
                  </Badge>
                  {p.deploys && (
                    <Badge variant="secondary" className="text-[10px] font-normal">
                      Deploys
                    </Badge>
                  )}
                  {p.manual && (
                    <Badge variant="outline" className="text-[10px] font-normal">
                      Can run by hand
                    </Badge>
                  )}
                </div>
                <p className="text-muted-foreground text-xs">
                  {p.name ? `${p.name} · ` : ''}
                  {pipelineWhen(p)}
                </p>
                {p.error && <p className="text-destructive text-xs">{p.error}</p>}
              </div>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

const STATUS = {
  running: { icon: Loader2, cls: 'text-warning animate-spin', label: 'Deploying' },
  success: { icon: CheckCircle2, cls: 'text-success', label: 'Live' },
  failed: { icon: XCircle, cls: 'text-destructive', label: 'Failed' },
  cancelled: { icon: CircleSlash, cls: 'text-muted-foreground', label: 'Cancelled' },
} as const;

function HistoryCard({ projectId, data }: { projectId: string; data: DeployOverviewDto }) {
  const showTerminal = useWorkspaceUi((s) => s.showTerminal);
  const [logOf, setLogOf] = useState<DeploymentDto | null>(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<DeploymentDto['status'] | 'all'>('all');
  const [target, setTarget] = useState<DeployTarget | 'all'>('all');
  const cancel = useMutation({
    mutationFn: (id: string) => api.deploy.cancel(projectId, id),
    onError: (e) => toast.error('Could not cancel', { description: errMsg(e) }),
  });
  const live = data.deployments.find((d) => d.status === 'success' && d.url);
  const term = search.trim().toLowerCase();
  const filtered = data.deployments.filter(
    (d) =>
      (status === 'all' || d.status === status) &&
      (target === 'all' || d.target === target) &&
      (!term ||
        [d.branch, d.commit, d.commitMessage].some((value) => value?.toLowerCase().includes(term))),
  );
  const hasFilters = search !== '' || status !== 'all' || target !== 'all';
  const clearFilters = () => {
    setSearch('');
    setStatus('all');
    setTarget('all');
  };

  return (
    <Card className="gap-3 shadow-xs">
      <CardHeader className="flex flex-row items-center justify-between gap-4">
        <CardTitle className="text-base">Deployments</CardTitle>
        {live?.url && (
          <a
            href={live.url}
            target="_blank"
            rel="noreferrer"
            className="text-primary flex items-center gap-1 truncate text-sm hover:underline"
          >
            {live.url.replace(/^https?:\/\//, '')} <ExternalLink className="size-3.5 shrink-0" />
          </a>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {data.deployments.length > 0 && (
          <>
            <div
              role="search"
              aria-label="Deployment history filters"
              className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_160px_160px]"
            >
              <Input
                type="search"
                aria-label="Search deployment history"
                placeholder="Branch, commit or message…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <Select value={status} onValueChange={(value) => setStatus(value as typeof status)}>
                <SelectTrigger className="w-full" aria-label="Deployment status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  {(Object.keys(STATUS) as DeploymentDto['status'][]).map((value) => (
                    <SelectItem key={value} value={value}>
                      {value === 'success' ? 'Successful' : STATUS[value].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={target} onValueChange={(value) => setTarget(value as typeof target)}>
                <SelectTrigger className="w-full" aria-label="Deployment target">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All targets</SelectItem>
                  {(Object.keys(TARGETS) as DeployTarget[]).map((value) => (
                    <SelectItem key={value} value={value}>
                      {TARGETS[value].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex min-h-8 items-center justify-between gap-2">
              <p className="text-muted-foreground text-xs" role="status">
                Showing {filtered.length} of {data.deployments.length} recent deployments
              </p>
              {hasFilters && (
                <Button variant="ghost" size="sm" onClick={clearFilters}>
                  Clear filters
                </Button>
              )}
            </div>
          </>
        )}
        {data.deployments.length === 0 ? (
          <p className="text-muted-foreground text-sm">No deploys yet.</p>
        ) : filtered.length === 0 ? (
          <p className="text-muted-foreground py-4 text-sm">No deployments match your filters.</p>
        ) : (
          <ul className="divide-y" data-testid="deployments">
            {filtered.map((d) => {
              const s = STATUS[d.status];
              const took =
                d.finishedAt && d.finishedAt > d.startedAt
                  ? formatDuration(Math.round((d.finishedAt - d.startedAt) / 1000))
                  : null;
              return (
                <li key={d.id} className="flex items-start gap-3 py-2.5">
                  <s.icon className={cn('mt-0.5 size-4 shrink-0', s.cls)} aria-label={s.label} />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                      <span className="font-medium">
                        {d.status === 'running' && d.pipelineRun ? 'Pipeline running' : s.label}
                      </span>
                      <Badge variant="outline" className="text-[10px] font-normal">
                        {TARGETS[d.target].label}
                      </Badge>
                      <Badge
                        variant={d.trigger === 'auto' ? 'secondary' : 'outline'}
                        className="text-[10px] font-normal"
                      >
                        {d.trigger === 'auto' ? 'Auto' : 'Manual'}
                      </Badge>
                      {d.pipelineRun && (
                        <a
                          href={d.pipelineRun.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs hover:underline"
                        >
                          <Workflow className="size-3" />
                          {d.pipelineRun.name}
                          {d.pipelineRun.number ? ` #${d.pipelineRun.number}` : ''} ·{' '}
                          {d.pipelineRun.conclusion ?? d.pipelineRun.status.replace('_', ' ')}
                          <ExternalLink className="size-3 shrink-0" />
                        </a>
                      )}
                      {d.url && d.url !== d.pipelineRun?.url && (
                        <a
                          href={d.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-primary flex min-w-0 items-center gap-1 truncate text-xs hover:underline"
                        >
                          {d.url.replace(/^https?:\/\//, '')}
                          <ExternalLink className="size-3 shrink-0" />
                        </a>
                      )}
                    </div>
                    <p className="text-muted-foreground truncate text-xs">
                      {d.branch && <span className="font-mono">{d.branch}</span>}
                      {d.commit && <span className="font-mono"> @ {d.commit.slice(0, 7)}</span>}
                      {d.commitMessage && <> · {d.commitMessage}</>}
                      {d.dirty && <> · with uncommitted changes</>}
                    </p>
                    {d.error && (
                      <p className="text-destructive flex items-start gap-1 text-xs break-words">
                        <TriangleAlert className="mt-0.5 size-3 shrink-0" /> {d.error}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <span className="text-muted-foreground text-[11px] whitespace-nowrap">
                      {timeAgo(d.startedAt)}
                      {took && ` · ${took}`}
                    </span>
                    {d.status === 'running' && d.terminalId ? (
                      <>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="size-7"
                          title="Show output"
                          aria-label="Show output"
                          onClick={() => showTerminal(d.terminalId!)}
                        >
                          <TerminalSquare className="size-3.5" />
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="size-7"
                          title="Cancel"
                          aria-label="Cancel deploy"
                          onClick={() => cancel.mutate(d.id)}
                        >
                          <Square className="size-3.5" />
                        </Button>
                      </>
                    ) : (
                      d.command && (
                        <Button
                          size="icon"
                          variant="ghost"
                          className="size-7"
                          title="Output"
                          aria-label="Show output"
                          onClick={() => setLogOf(d)}
                        >
                          <ScrollText className="size-3.5" />
                        </Button>
                      )
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
      <LogDialog projectId={projectId} deployment={logOf} onClose={() => setLogOf(null)} />
    </Card>
  );
}

function LogDialog({
  projectId,
  deployment,
  onClose,
}: {
  projectId: string;
  deployment: DeploymentDto | null;
  onClose: () => void;
}) {
  const log = useQuery({
    queryKey: ['deploy-log', deployment?.id],
    queryFn: () => api.deploy.log(projectId, deployment!.id),
    enabled: !!deployment,
  });
  return (
    <Dialog open={!!deployment} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Deploy output</DialogTitle>
          <DialogDescription className="font-mono text-xs break-all">
            {deployment?.command}
          </DialogDescription>
        </DialogHeader>
        <pre className="bg-muted max-h-[60vh] overflow-auto rounded-md p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
          {log.isPending ? 'Loading…' : stripAnsi(log.data?.log ?? '') || '(no output)'}
        </pre>
      </DialogContent>
    </Dialog>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs font-medium">{label}</Label>
      {children}
      {hint && <p className="text-muted-foreground text-[11px]">{hint}</p>}
    </div>
  );
}

function Note({ children, warn }: { children: React.ReactNode; warn?: boolean }) {
  return (
    <p
      className={cn(
        'rounded-md px-3 py-2 text-xs sm:col-span-2',
        warn ? 'bg-warning/10 text-foreground' : 'bg-muted/60 text-muted-foreground',
      )}
    >
      {children}
    </p>
  );
}

/** Header button: deploy now, or open the Deploy tab to set it up. */
export function DeployButton({
  projectId,
  onConfigure,
}: {
  projectId: string;
  onConfigure: () => void;
}) {
  const q = useDeploy(projectId);
  const deploy = useStartDeploy(projectId);
  const running = q.data?.deployments.find((d) => d.status === 'running');
  const configured = !!q.data?.config;
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => (configured ? deploy.mutate() : onConfigure())}
      disabled={deploy.isPending || !!running}
      title={
        configured
          ? `Deploy to ${TARGETS[q.data!.config!.target].label}`
          : 'Set up deploying (Deploy tab)'
      }
      data-testid="deploy-button"
    >
      {deploy.isPending || running ? <Loader2 className="animate-spin" /> : <Rocket />}
      {running ? 'Deploying…' : 'Deploy'}
    </Button>
  );
}

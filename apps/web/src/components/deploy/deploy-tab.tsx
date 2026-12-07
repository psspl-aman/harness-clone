'use client';

import type {
  DeployConfig,
  DeployOverviewDto,
  DeployTarget,
  DeploymentDto,
  ProjectDetail,
} from '@ai-harness/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  CircleSlash,
  ExternalLink,
  Flame,
  GitBranch,
  Loader2,
  Rocket,
  RotateCcw,
  Save,
  ScrollText,
  Square,
  TerminalSquare,
  Trash2,
  Triangle,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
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

type Draft = DeployConfig & { token: string; clearToken: boolean };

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
    set({ ...base, auto: draft.auto, autoBranch: draft.autoBranch, token: '', clearToken: false });
  };
  const deploy = useStartDeploy(project.id);
  const running = data.deployments.find((d) => d.status === 'running');

  const save = useMutation({
    mutationFn: () => {
      const { token, clearToken, ...config } = draft;
      return api.deploy.saveConfig(project.id, {
        ...config,
        ...(token.trim() ? { token: token.trim() } : clearToken ? { token: null } : {}),
      });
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
            <Field label="Remote">
              {data.remotes.length ? (
                <Select
                  value={draft.gitRemote ?? 'origin'}
                  onValueChange={(v) => set({ gitRemote: v })}
                >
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

const STATUS = {
  running: { icon: Loader2, cls: 'text-warning animate-spin', label: 'Deploying' },
  success: { icon: CheckCircle2, cls: 'text-success', label: 'Live' },
  failed: { icon: XCircle, cls: 'text-destructive', label: 'Failed' },
  cancelled: { icon: CircleSlash, cls: 'text-muted-foreground', label: 'Cancelled' },
} as const;

function HistoryCard({ projectId, data }: { projectId: string; data: DeployOverviewDto }) {
  const qc = useQueryClient();
  const showTerminal = useWorkspaceUi((s) => s.showTerminal);
  const [logOf, setLogOf] = useState<DeploymentDto | null>(null);
  const [rollbackOf, setRollbackOf] = useState<DeploymentDto | null>(null);
  const rollback = useMutation({
    mutationFn: (id: string) => api.deploy.rollback(projectId, id),
    onSuccess: (d) => {
      qc.setQueryData<DeployOverviewDto>(qk.deploy(projectId), (o) =>
        o && !o.deployments.some((x) => x.id === d.id)
          ? { ...o, deployments: [d, ...o.deployments] }
          : o,
      );
      setRollbackOf(null);
      if (d.terminalId) showTerminal(d.terminalId);
    },
    onError: (e) => toast.error('Could not start rollback', { description: errMsg(e) }),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.deploy.cancel(projectId, id),
    onError: (e) => toast.error('Could not cancel', { description: errMsg(e) }),
  });
  const live = data.deployments.find((d) => d.status === 'success' && d.url);
  const running = data.deployments.some((d) => d.status === 'running');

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
      <CardContent>
        {data.deployments.length === 0 ? (
          <p className="text-muted-foreground text-sm">No deploys yet.</p>
        ) : (
          <ul className="divide-y" data-testid="deployments">
            {data.deployments.map((d) => {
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
                      <span className="font-medium">{s.label}</span>
                      <Badge variant="outline" className="text-[10px] font-normal">
                        {TARGETS[d.target].label}
                      </Badge>
                      <Badge
                        variant={d.trigger === 'auto' ? 'secondary' : 'outline'}
                        className="text-[10px] font-normal"
                      >
                        {d.trigger === 'auto'
                          ? 'Auto'
                          : d.trigger === 'rollback'
                            ? 'Rollback'
                            : 'Manual'}
                      </Badge>
                      {d.url && (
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
                    {d.status === 'success' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        aria-label={`Roll back to ${d.commit?.slice(0, 7) ?? 'deployment'}`}
                        title={
                          !d.commit || d.dirty
                            ? 'This deployment included source that was not committed'
                            : !data.config || data.config.target !== d.target
                              ? 'Save a matching deploy target first'
                              : 'Redeploy this commit using the saved deploy settings'
                        }
                        disabled={
                          rollback.isPending ||
                          running ||
                          !d.commit ||
                          d.dirty ||
                          !data.config ||
                          data.config.target !== d.target
                        }
                        onClick={() => setRollbackOf(d)}
                      >
                        <RotateCcw className="size-3.5" /> Roll back
                      </Button>
                    )}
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
      <Dialog
        open={!!rollbackOf}
        onOpenChange={(open) => !open && !rollback.isPending && setRollbackOf(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Roll back deployment?</DialogTitle>
            <DialogDescription>
              Redeploy commit {rollbackOf?.commit?.slice(0, 7)} using the current saved deploy
              settings. This creates a new deployment and leaves your working files unchanged.
            </DialogDescription>
          </DialogHeader>
          {data.config?.target === 'git' && (
            <p className="text-muted-foreground text-sm">
              The {data.config.gitBranch || 'production'} branch on{' '}
              {data.config.gitRemote || 'origin'} will move to this commit. Rollback stops if that
              branch changes before the push.
            </p>
          )}
          {data.config?.auto && (
            <p className="text-muted-foreground text-sm">
              Auto deploy stays enabled. Future commits on {data.config.watchBranch} will deploy
              normally.
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={rollback.isPending}
              onClick={() => setRollbackOf(null)}
            >
              Cancel
            </Button>
            <Button
              disabled={rollback.isPending || running || !rollbackOf}
              onClick={() => rollbackOf && rollback.mutate(rollbackOf.id)}
            >
              {rollback.isPending ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              Roll back
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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

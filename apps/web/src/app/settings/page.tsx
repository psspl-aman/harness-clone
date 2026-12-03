'use client';

import { DesktopNotifications } from '@/components/settings/desktop-notifications';
import { MemoryList } from '@/components/memory/memory-list';
import {
  AGENT_ROLES,
  AppSettingsSchema,
  ROLE_LABELS,
  type AppSettings,
  type DeepPartial,
} from '@ai-harness/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, RotateCcw, Save } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  EngineField,
  ModelField,
  NumberField,
  SelectField,
  SwitchField,
  TextField,
} from '@/components/settings/fields';
import { PricingEditor } from '@/components/settings/pricing';
import { RoutingEditor } from '@/components/settings/routing-editor';
import { EffortSelect } from '@/components/projects/engine-roles';
import { PageHeader } from '@/components/shell/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { api, ApiClientError, qk } from '@/lib/api';
import { diffObjects } from '@/lib/diff';
import { formatDuration } from '@/lib/format';

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <Card className="gap-4 shadow-xs">
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="divide-y">{children}</CardContent>
    </Card>
  );
}

export default function SettingsPage() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: qk.settings, queryFn: api.settings.get });
  const system = useQuery({ queryKey: qk.system, queryFn: api.system });
  // Local edits only; while there are none the form shows live server state,
  // so saves from another tab (via the settings.updated event) appear instantly.
  const [edits, setEdits] = useState<AppSettings | null>(null);
  const draft = edits ?? settings.data ?? null;

  const patch = useMemo(() => {
    if (!edits || !settings.data) return undefined;
    let d = diffObjects(settings.data, edits) as DeepPartial<AppSettings> | undefined;
    // These are saved as a whole so removed keys / toggled profiles stick (a deep merge would keep them).
    if (JSON.stringify(edits.pricing) !== JSON.stringify(settings.data.pricing))
      d = { ...d, pricing: edits.pricing };
    if (JSON.stringify(edits.roleModels) !== JSON.stringify(settings.data.roleModels))
      d = { ...d, roleModels: edits.roleModels };
    if (JSON.stringify(edits.routing) !== JSON.stringify(settings.data.routing))
      d = { ...d, routing: edits.routing };
    // Scalars that can be set back to null (diff helpers often drop null).
    if (edits.effort !== settings.data.effort) d = { ...d, effort: edits.effort };
    if (edits.monthlyBudgetUsd !== settings.data.monthlyBudgetUsd)
      d = { ...d, monthlyBudgetUsd: edits.monthlyBudgetUsd };
    if (edits.maxTaskCostUsd !== settings.data.maxTaskCostUsd)
      d = { ...d, maxTaskCostUsd: edits.maxTaskCostUsd };
    return d;
  }, [edits, settings.data]);
  const dirty = patch !== undefined;
  const validation = draft ? AppSettingsSchema.safeParse(draft) : null;

  const save = useMutation({
    mutationFn: (p: DeepPartial<AppSettings>) => api.settings.update(p),
    onSuccess: (next) => {
      queryClient.setQueryData(qk.settings, next);
      setEdits(null);
      toast.success('Settings saved');
    },
    onError: (err) =>
      toast.error('Could not save settings', {
        description: err instanceof ApiClientError ? err.message : String(err),
      }),
  });

  const set = <K extends keyof AppSettings>(
    key: K,
    value: Partial<AppSettings[K]> | AppSettings[K],
  ) =>
    setEdits((current) => {
      const base = current ?? settings.data;
      if (!base) return current;
      return {
        ...base,
        [key]:
          typeof value === 'object' &&
          value !== null &&
          key !== 'pricing' &&
          key !== 'roleModels' &&
          key !== 'routing'
            ? { ...(base[key] as object), ...value }
            : value,
      };
    });

  return (
    <div className="portal-content mx-auto max-w-3xl py-8 pb-28">
      <PageHeader
        title="Settings"
        description="Global defaults for every project. Projects can override most of these."
      />

      {!draft ? (
        <div className="space-y-4">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-44 rounded-xl" />
          ))}
        </div>
      ) : (
        <div className="space-y-6">
          <Section
            title="Default engines & models"
            description="Which engine and model run each role unless a project or task overrides it. Leave the model on “Engine default” to use the engine’s own default."
          >
            {AGENT_ROLES.map((role) => (
              // Group each role's engine + model tightly; the divider separates roles.
              <div key={role} className="space-y-2 py-3 first:pt-0 last:pb-0 [&>div]:py-0">
                <EngineField
                  id={`engine-${role}`}
                  label={ROLE_LABELS[role]}
                  value={draft.defaultEngines[role]}
                  onChange={(v) =>
                    set('defaultEngines', {
                      [role]: v as AppSettings['defaultEngines'][typeof role],
                    })
                  }
                />
                <ModelField
                  id={`model-${role}`}
                  label={`${ROLE_LABELS[role]} model`}
                  engineId={draft.defaultEngines[role]}
                  value={draft.roleModels[role]}
                  onChange={(v) => {
                    const next = { ...draft.roleModels };
                    if (v === undefined) delete next[role];
                    else next[role] = v;
                    set('roleModels', next);
                  }}
                />
              </div>
            ))}
          </Section>

          <Section
            title="Reasoning effort"
            description="Default thinking effort for every project, on engines that support it (Claude Code, Codex). Tasks, projects and complexity routing can override it."
          >
            <div className="rounded-xl border">
              <EffortSelect value={draft.effort} onChange={(v) => set('effort', v)} />
            </div>
          </Section>

          <Section
            title="Complexity routing"
            description="Send simple tasks through a lighter pipeline and a faster model, and hard tasks through the full pipeline with a stronger one. Projects can override this."
          >
            <RoutingEditor value={draft.routing} onChange={(r) => set('routing', r)} />
          </Section>

          <Section
            title="Monthly budget"
            description="A soft spend cap across all projects. When a project’s month-to-date cost reaches it, new tasks stop starting (running tasks finish). A project can set its own cap. 0 = no cap."
          >
            <NumberField
              id="monthlyBudgetUsd"
              label="Monthly budget"
              suffix="USD / project / month"
              value={draft.monthlyBudgetUsd ?? 0}
              min={0}
              max={1_000_000}
              hint="Estimated and reported costs both count. 0 turns the cap off. You’re warned once at 80%."
              onChange={(v) => set('monthlyBudgetUsd', v > 0 ? v : null)}
            />
            <NumberField
              id="maxTaskCostUsd"
              label="Spend cap per task"
              suffix="USD / task"
              value={draft.maxTaskCostUsd ?? 0}
              min={0}
              max={100_000}
              hint="When one task’s agent runs reach this, it stops and waits for you. Retrying allows the same amount again. 0 = no cap."
              onChange={(v) => set('maxTaskCostUsd', v > 0 ? v : null)}
            />
          </Section>

          <Section
            title="Pipeline"
            description="How tasks move through Develop → Review → Test → Fix → Document."
          >
            <NumberField
              id="maxFixLoops"
              label="Max fix loops per task"
              hint="After this many review/test failures the task goes to Needs human."
              min={0}
              max={10}
              value={draft.pipeline.maxFixLoops}
              onChange={(v) => set('pipeline', { maxFixLoops: v })}
            />
            <SwitchField
              id="requireHumanReview"
              label="Require my review before merge"
              hint="Adds a manual approval step after the AI reviewer."
              checked={draft.pipeline.requireHumanReviewBeforeMerge}
              onChange={(v) => set('pipeline', { requireHumanReviewBeforeMerge: v })}
            />
            <SwitchField
              id="checkTestsFailWithoutChange"
              label="Check that tests fail without the change"
              hint="For features and bug fixes, AI Harness runs the tests again with the task's code changes reverted. If they still pass, they don't test the change and go back to be improved. Needs a Test command; uses no AI tokens."
              checked={draft.pipeline.checkTestsFailWithoutChange}
              onChange={(v) => set('pipeline', { checkTestsFailWithoutChange: v })}
            />
            <SwitchField
              id="reviewTests"
              label="Review the tests"
              hint="After the tests pass, the Reviewer checks that they really cover the task. Adds one Reviewer run per test round."
              checked={draft.pipeline.reviewTests}
              onChange={(v) => set('pipeline', { reviewTests: v })}
            />
            <SwitchField
              id="autoApprovePlans"
              label="Approve plans automatically"
              hint="Tasks the Planner drafts start building right away, without waiting for you to review them. Agents still review and test every change."
              checked={draft.pipeline.autoApprovePlans}
              onChange={(v) => set('pipeline', { autoApprovePlans: v })}
            />
            <SelectField
              id="mergeStrategy"
              label="When a task is done"
              value={draft.pipeline.mergeStrategy}
              options={[
                { value: 'merge', label: 'Merge into working branch' },
                { value: 'pull_request', label: 'Open a GitHub PR' },
              ]}
              onChange={(v) => set('pipeline', { mergeStrategy: v })}
            />
            <SwitchField
              id="browserCheck"
              label="Check the app in a browser"
              hint="After the tests pass, start the app from the task’s branch and open it in headless Chromium. Load errors go to the Fixer. Projects with a run command only; adds about 10–60 s per task."
              checked={draft.pipeline.browserCheck}
              onChange={(v) => set('pipeline', { browserCheck: v })}
            />
            <SwitchField
              id="ciGate"
              label="Wait for CI on GitHub before merging"
              hint="Pushes each task branch to GitHub and waits for its checks (GitHub Actions). Failures go to the Fixer. GitHub projects only; uses your Actions minutes."
              checked={draft.pipeline.ciGate}
              onChange={(v) => set('pipeline', { ciGate: v })}
            />
            <NumberField
              id="ciTimeoutMin"
              label="CI time limit"
              suffix="minutes"
              value={draft.pipeline.ciTimeoutMin}
              min={5}
              max={240}
              hint="If CI hasn’t finished by then, the task stops and asks you."
              onChange={(v) => set('pipeline', { ciTimeoutMin: v })}
            />
            <SwitchField
              id="learnFromFixes"
              label="Learn from fixes"
              hint="When a task needed fixes, the Documenter records the lessons as project pitfalls that every later agent sees. Edit or delete them in Memory."
              checked={draft.pipeline.learnFromFixes}
              onChange={(v) => set('pipeline', { learnFromFixes: v })}
            />
            <SwitchField
              id="autoPushWorkingBranch"
              label="Push after each merge"
              hint="When a task merges into the working branch, push that branch to its remote so the work isn’t only on this machine. A normal push — it never overwrites the remote."
              checked={draft.pipeline.autoPushWorkingBranch}
              onChange={(v) => set('pipeline', { autoPushWorkingBranch: v })}
            />
          </Section>

          <Section
            title="Concurrency"
            description="Independent tasks run in parallel, each in its own git worktree."
          >
            <NumberField
              id="maxTasksPerProject"
              label="Parallel tasks per project"
              min={1}
              max={16}
              value={draft.concurrency.maxTasksPerProject}
              onChange={(v) => set('concurrency', { maxTasksPerProject: v })}
            />
            <NumberField
              id="maxRunsPerEngine"
              label="Parallel runs per engine"
              hint="Keeps you inside each CLI's rate limits."
              min={1}
              max={16}
              value={draft.concurrency.maxRunsPerEngine}
              onChange={(v) => set('concurrency', { maxRunsPerEngine: v })}
            />
          </Section>

          <Section
            title="Usage & sessions"
            description="Health checks and what happens when a usage window runs out."
          >
            <NumberField
              id="engineCheckIntervalSec"
              label="Engine health check interval"
              min={15}
              max={3600}
              suffix="sec"
              value={draft.health.engineCheckIntervalSec}
              onChange={(v) => set('health', { engineCheckIntervalSec: v })}
            />
            <NumberField
              id="probeInitialBackoffSec"
              label="Quota probe initial backoff"
              hint="Used when an error doesn’t say when the window resets."
              min={30}
              max={3600}
              suffix="sec"
              value={draft.quota.probeInitialBackoffSec}
              onChange={(v) => set('quota', { probeInitialBackoffSec: v })}
            />
            <NumberField
              id="probeMaxBackoffSec"
              label="Quota probe max backoff"
              min={60}
              max={86400}
              suffix="sec"
              value={draft.quota.probeMaxBackoffSec}
              onChange={(v) => set('quota', { probeMaxBackoffSec: v })}
            />
            <SwitchField
              id="fallbackEnabled"
              label="Fall back to another engine when exhausted"
              hint="Projects choose which engine to fall back to."
              checked={draft.quota.fallbackEnabled}
              onChange={(v) => set('quota', { fallbackEnabled: v })}
            />
          </Section>

          <Section
            title="Pricing"
            description="Cost estimates for engines that don't report their own cost."
          >
            <PricingEditor value={draft.pricing} onChange={(v) => set('pricing', v)} />
          </Section>

          <Section
            title="Memory & workspace"
            description="What agents remember and where cloned repos live."
          >
            <NumberField
              id="maxPromptChars"
              label="Memory budget per prompt"
              hint="Relevance-filtered memory injected into each agent prompt."
              min={500}
              max={100000}
              suffix="chars"
              value={draft.memory.maxPromptChars}
              onChange={(v) => set('memory', { maxPromptChars: v })}
            />
            <SwitchField
              id="mirrorFile"
              label="Mirror memory to .ai-harness/memory.md"
              hint="A readable copy in each project folder, kept out of git."
              checked={draft.memory.mirrorFile}
              onChange={(v) => set('memory', { mirrorFile: v })}
            />
            <SwitchField
              id="handoffFiles"
              label="Keep handoff notes for agents"
              hint="Writes .ai-harness/PROJECT.md and tasks/<KEY>.md (out of git): project status, each task's history, reviews and tests — so any agent, on any engine, can pick up where another left off."
              checked={draft.memory.handoffFiles}
              onChange={(v) => set('memory', { handoffFiles: v })}
            />
            <TextField
              id="workspaceRoot"
              label="Managed workspace folder"
              hint="Where GitHub repos are cloned. Leave empty for the default."
              placeholder={system.data ? `${system.data.homeDir}/workspaces` : 'default'}
              value={draft.workspaceRoot ?? ''}
              onChange={(v) => set('workspaceRoot', v.trim() === '' ? null : v)}
            />
          </Section>

          <Section
            title="Global preferences"
            description="Your coding preferences, shared with every agent in every project (saved immediately)."
          >
            <MemoryList projectId={null} />
          </Section>

          <Section
            title="Notifications"
            description="How AI Harness reaches you when you’re not looking at it. Telegram is under Integrations."
          >
            <DesktopNotifications />
          </Section>

          <Section title="Safety" description="Guardrails applied to every agent run.">
            <SwitchField
              id="confirmDangerous"
              label="Confirm dangerous commands"
              hint="Claude Code agents ask before pushing, using sudo, reading secret files or writing outside the project. Destructive commands (rm -rf ~, writing outside the project with file tools) are always blocked."
              checked={draft.safety.confirmDangerousCommands}
              onChange={(v) => set('safety', { confirmDangerousCommands: v })}
            />
            <SwitchField
              id="redactSecrets"
              label="Redact secrets from logs"
              hint="Masks stored secrets and common token formats in agent logs and terminals."
              checked={draft.safety.redactSecrets}
              onChange={(v) => set('safety', { redactSecrets: v })}
            />
          </Section>

          {system.data && (
            <Section title="System" description="The local AI Harness daemon.">
              {[
                ['Version', system.data.version],
                ['Data directory', system.data.homeDir],
                ['Database', system.data.dbPath],
                ['Workspace folder', system.data.workspaceRoot],
                ['Runtime', `Node ${system.data.nodeVersion} · ${system.data.platform}`],
                ['Uptime', formatDuration(system.data.uptimeSec)],
                ['Live connections', String(system.data.wsClients)],
              ].map(([k, v]) => (
                <div
                  key={k}
                  className="flex justify-between gap-4 py-2.5 text-sm first:pt-0 last:pb-0"
                >
                  <span className="text-muted-foreground">{k}</span>
                  <span className="truncate text-right font-mono text-xs">{v}</span>
                </div>
              ))}
            </Section>
          )}
        </div>
      )}

      {dirty && (
        <div className="bg-background/90 fixed inset-x-0 bottom-0 z-30 border-t backdrop-blur md:right-6 md:bottom-6 md:left-auto md:rounded-xl md:border md:shadow-lg">
          <div className="flex items-center gap-3 px-4 py-3">
            <span className="text-sm">
              {validation && !validation.success ? (
                <span className="text-destructive">
                  {validation.error.issues[0]?.path.join('.')}:{' '}
                  {validation.error.issues[0]?.message}
                </span>
              ) : (
                'Unsaved changes'
              )}
            </span>
            <Button variant="ghost" size="sm" onClick={() => setEdits(null)}>
              <RotateCcw /> Discard
            </Button>
            <Button
              size="sm"
              disabled={save.isPending || !validation?.success}
              onClick={() => patch && save.mutate(patch)}
            >
              {save.isPending ? <Loader2 className="animate-spin" /> : <Save />} Save
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

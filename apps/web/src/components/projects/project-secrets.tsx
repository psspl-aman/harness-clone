'use client';

import {
  DEFAULT_SECRET_TARGETS,
  SECRET_DESCRIPTION_MAX,
  SECRET_TARGETS,
  SECRET_TARGET_LABELS,
  secretKeyProblem,
  type ProjectSecretDto,
  type SecretTarget,
} from '@ai-harness/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, FileUp, KeyRound, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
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
import { Textarea } from '@/components/ui/textarea';
import { api, ApiClientError, qk } from '@/lib/api';
import { timeAgo } from '@/lib/format';

const errMsg = (e: unknown) => (e instanceof ApiClientError ? e.message : String(e));

/** Project secrets (Overview): environment variables injected into this project's processes. */
export function ProjectSecretsCard({ projectId }: { projectId: string }) {
  const list = useQuery({
    queryKey: qk.projectSecrets(projectId),
    queryFn: () => api.projectSecrets.list(projectId),
  });
  const [editing, setEditing] = useState<ProjectSecretDto | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  return (
    <Card className="gap-4 shadow-xs" data-testid="project-secrets">
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-4" /> Secrets
          </CardTitle>
          <CardDescription>
            Environment variables for this project, stored encrypted and masked in logs. Values can
            be replaced but never shown again.
          </CardDescription>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => setImporting(true)}>
            <FileUp /> Import .env
          </Button>
          <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
            <Plus /> Add
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {list.data?.length ? (
          <ul className="divide-y">
            {list.data.map((s) => (
              <SecretRow
                key={s.key}
                projectId={projectId}
                secret={s}
                onEdit={() => setEditing(s)}
              />
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground text-sm">
            {list.isLoading ? 'Loading…' : 'No secrets yet.'}
          </p>
        )}
      </CardContent>
      {editing && (
        <SecretDialog
          projectId={projectId}
          secret={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {importing && <ImportDialog projectId={projectId} onClose={() => setImporting(false)} />}
    </Card>
  );
}

function SecretRow({
  projectId,
  secret: s,
  onEdit,
}: {
  projectId: string;
  secret: ProjectSecretDto;
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const remove = useMutation({
    mutationFn: () => api.projectSecrets.remove(projectId, s.key),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.projectSecrets(projectId) }),
    onError: (e) => toast.error('Could not delete', { description: errMsg(e) }),
  });
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3" data-testid="project-secret">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-sm font-medium">{s.key}</span>
          <span className="text-muted-foreground font-mono text-xs">••••••••</span>
        </div>
        <div className="text-muted-foreground mt-0.5 flex flex-wrap gap-x-3 text-xs">
          {s.description && <span className="break-words">{s.description}</span>}
          <span>Updated {timeAgo(s.updatedAt)}</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-1">
        {s.targets.length ? (
          s.targets.map((t) => (
            <Badge
              key={t}
              variant={t === 'agent' ? 'secondary' : 'outline'}
              className="text-[10px] font-normal"
            >
              {SECRET_TARGET_LABELS[t]}
            </Badge>
          ))
        ) : (
          <Badge variant="outline" className="text-[10px] font-normal">
            Not injected
          </Badge>
        )}
      </div>
      <Button
        size="icon"
        variant="ghost"
        className="size-8"
        aria-label={`Edit ${s.key}`}
        onClick={onEdit}
      >
        <Pencil className="size-3.5" />
      </Button>
      {confirm ? (
        <Button
          size="sm"
          variant="destructive"
          onClick={() => remove.mutate()}
          onBlur={() => setConfirm(false)}
          disabled={remove.isPending}
        >
          Delete?
        </Button>
      ) : (
        <Button
          size="icon"
          variant="ghost"
          className="size-8"
          aria-label={`Delete ${s.key}`}
          onClick={() => setConfirm(true)}
        >
          <Trash2 className="size-3.5" />
        </Button>
      )}
    </li>
  );
}

function TargetPicker({
  idPrefix,
  value,
  onChange,
}: {
  idPrefix: string;
  value: SecretTarget[];
  onChange: (v: SecretTarget[]) => void;
}) {
  const toggle = (t: SecretTarget, on: boolean) =>
    onChange(on ? [...value, t] : value.filter((x) => x !== t));
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1.5 text-sm font-medium">Available to</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {SECRET_TARGETS.map((t) => (
          <label key={t} htmlFor={`${idPrefix}-${t}`} className="flex items-center gap-2 text-sm">
            <Checkbox
              id={`${idPrefix}-${t}`}
              checked={value.includes(t)}
              onCheckedChange={(v) => toggle(t, v === true)}
            />
            {SECRET_TARGET_LABELS[t]}
          </label>
        ))}
      </div>
      {value.includes('agent') && (
        <p className="flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          AI agents can read this value and could use or reveal it. It is masked in logs, but only
          give agents secrets they need.
        </p>
      )}
    </fieldset>
  );
}

function SecretDialog({
  projectId,
  secret,
  onClose,
}: {
  projectId: string;
  secret: ProjectSecretDto | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [key, setKey] = useState(secret?.key ?? '');
  const [value, setValue] = useState('');
  const [description, setDescription] = useState(secret?.description ?? '');
  const [targets, setTargets] = useState<SecretTarget[]>(
    secret?.targets ?? [...DEFAULT_SECRET_TARGETS],
  );
  const keyProblem = secret || !key ? null : secretKeyProblem(key);
  const save = useMutation({
    mutationFn: () =>
      api.projectSecrets.upsert(projectId, key, {
        ...(value && { value }),
        description: description.trim() || null,
        targets,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.projectSecrets(projectId) });
      toast.success(secret ? `${key} updated` : `${key} saved`);
      onClose();
    },
    onError: (e) => toast.error('Could not save', { description: errMsg(e) }),
  });
  const canSave = !!key && !keyProblem && (!!secret || !!value) && !save.isPending;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{secret ? `Edit ${secret.key}` : 'Add secret'}</DialogTitle>
          <DialogDescription>
            Set as an environment variable in the processes you choose below.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) save.mutate();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="secret-key">Name</Label>
            <Input
              id="secret-key"
              autoFocus={!secret}
              disabled={!!secret}
              placeholder="DATABASE_URL"
              className="font-mono"
              value={key}
              onChange={(e) => setKey(e.target.value.toUpperCase())}
            />
            {keyProblem && <p className="text-destructive text-xs">{keyProblem}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="secret-value">{secret ? 'New value' : 'Value'}</Label>
            <Input
              id="secret-value"
              type="password"
              autoFocus={!!secret}
              autoComplete="new-password"
              className="font-mono"
              placeholder={secret ? 'Leave empty to keep the current value' : ''}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="secret-description">Description (optional)</Label>
            <Input
              id="secret-description"
              maxLength={SECRET_DESCRIPTION_MAX}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <TargetPicker idPrefix="secret-target" value={targets} onChange={setTargets} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {save.isPending && <Loader2 className="animate-spin" />} Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ImportDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [targets, setTargets] = useState<SecretTarget[]>([...DEFAULT_SECRET_TARGETS]);
  const run = useMutation({
    mutationFn: () => api.projectSecrets.import(projectId, { dotenv: text, targets }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.projectSecrets(projectId) });
      const skipped = r.skipped.length
        ? `Skipped ${r.skipped.length}: ${r.skipped
            .slice(0, 3)
            .map((s) => `${s.key} (${s.reason})`)
            .join('; ')}${r.skipped.length > 3 ? '…' : ''}`
        : undefined;
      toast[r.imported.length ? 'success' : 'warning'](
        `Imported ${r.imported.length} secret${r.imported.length === 1 ? '' : 's'}`,
        { description: skipped },
      );
      onClose();
    },
    onError: (e) => toast.error('Could not import', { description: errMsg(e) }),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Import .env</DialogTitle>
          <DialogDescription>
            Paste the contents of a .env file. Existing names get the new value and keep where
            they&apos;re available; new ones use the choice below.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) run.mutate();
          }}
        >
          <Textarea
            autoFocus
            rows={8}
            spellCheck={false}
            className="font-mono text-xs"
            placeholder={'DATABASE_URL=postgres://…\nSTRIPE_KEY=sk_test_…'}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <TargetPicker idPrefix="import-target" value={targets} onChange={setTargets} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!text.trim() || run.isPending}>
              {run.isPending && <Loader2 className="animate-spin" />} Import
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

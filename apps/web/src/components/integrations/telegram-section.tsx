'use client';

import {
  TELEGRAM_EVENT_LABELS,
  TELEGRAM_EVENTS,
  type TelegramConfigInput,
  type TelegramEvent,
} from '@ai-harness/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CircleAlert,
  Copy,
  ExternalLink,
  Link2,
  Loader2,
  Plug,
  Send,
  Smartphone,
  Unplug,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { api, ApiClientError, qk } from '@/lib/api';
import { timeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';

const errMsg = (e: unknown) => (e instanceof ApiClientError ? e.message : String(e));

/** Connect a Telegram bot, link phones to it and choose what it sends. */
export function TelegramSection() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: qk.telegram, queryFn: api.telegram.status });
  const [token, setToken] = useState('');
  const onStatus = (s: Awaited<ReturnType<typeof api.telegram.status>>) =>
    qc.setQueryData(qk.telegram, s);

  const configure = useMutation({
    mutationFn: (input: TelegramConfigInput) => api.telegram.configure(input),
    onSuccess: (s, input) => {
      onStatus(s);
      if (input.token) {
        setToken('');
        toast.success(`Connected to @${s.bot?.username}`, {
          description: 'Now link your phone.',
        });
      }
    },
    onError: (e) => toast.error('Could not save', { description: errMsg(e) }),
  });
  const link = useMutation({
    mutationFn: api.telegram.link,
    onSuccess: onStatus,
    onError: (e) => toast.error('Could not create a link', { description: errMsg(e) }),
  });
  const unlink = useMutation({
    mutationFn: api.telegram.unlink,
    onSuccess: onStatus,
    onError: (e) => toast.error('Could not unlink', { description: errMsg(e) }),
  });
  const test = useMutation({
    mutationFn: api.telegram.test,
    onSuccess: (r) => toast.success(`Test message sent to ${r.sent} chat(s)`),
    onError: (e) => toast.error('Could not send', { description: errMsg(e) }),
  });

  if (q.isPending)
    return (
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <Loader2 className="size-4 animate-spin" /> Loading…
      </p>
    );
  const s = q.data;
  if (!s) return <p className="text-destructive text-sm">Could not load the Telegram settings.</p>;

  if (!s.configured)
    return (
      <div className="space-y-3">
        <ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-sm">
          <li>
            In Telegram, open{' '}
            <a
              href="https://t.me/BotFather"
              target="_blank"
              rel="noreferrer"
              className="text-primary hover:underline"
            >
              @BotFather
            </a>{' '}
            and send <code>/newbot</code>. Pick any name; the username must end in “bot”.
          </li>
          <li>Paste the token it gives you here.</li>
        </ol>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (token.trim()) configure.mutate({ token: token.trim() });
          }}
        >
          <Input
            type="password"
            autoComplete="off"
            placeholder="123456789:AAH…"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            aria-label="Bot token"
          />
          <Button type="submit" disabled={!token.trim() || configure.isPending}>
            {configure.isPending ? <Loader2 className="animate-spin" /> : <Plug />} Connect
          </Button>
        </form>
      </div>
    );

  // The daemon drops the link once it expires or is used.
  const linkOpen = !!s.link;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <span
          className={cn(
            'size-2 rounded-full',
            s.connected ? 'bg-success' : s.error ? 'bg-destructive' : 'bg-warning animate-pulse',
          )}
        />
        <div className="min-w-0 flex-1">
          <a
            href={`https://t.me/${s.bot?.username}`}
            target="_blank"
            rel="noreferrer"
            className="font-medium hover:underline"
          >
            @{s.bot?.username}
          </a>
          <span className="text-muted-foreground ml-2 text-xs">
            {s.connected ? 'Listening' : s.error ? 'Not connected' : 'Connecting…'}
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="text-muted-foreground"
          onClick={() => configure.mutate({ token: null })}
          disabled={configure.isPending}
        >
          <Unplug /> Disconnect
        </Button>
      </div>
      {s.error && (
        <p className="text-destructive flex items-start gap-1.5 text-xs">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" /> {s.error}
        </p>
      )}

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <h3 className="flex-1 text-sm font-medium">Linked phones</h3>
          {!!s.chats.length && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => test.mutate()}
              disabled={test.isPending}
            >
              {test.isPending ? <Loader2 className="animate-spin" /> : <Send />} Send test
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => link.mutate()}
            disabled={link.isPending}
          >
            {link.isPending ? <Loader2 className="animate-spin" /> : <Link2 />} Link a phone
          </Button>
        </div>
        {linkOpen && s.link && (
          <div className="bg-accent/40 space-y-2 rounded-lg border p-3 text-sm">
            <p>
              Open this link on your phone (or any device signed in to your Telegram) and tap{' '}
              <b>Start</b>:
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button asChild size="sm">
                <a href={s.link.url} target="_blank" rel="noreferrer">
                  <ExternalLink /> Open in Telegram
                </a>
              </Button>
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground flex items-center gap-1 font-mono text-xs"
                onClick={() =>
                  navigator.clipboard
                    .writeText(s.link!.url)
                    .then(() => toast.success('Link copied'))
                }
              >
                {s.link.url} <Copy className="size-3" />
              </button>
            </div>
            <p className="text-muted-foreground text-xs">
              Or send <code>/start {s.link.code}</code> to @{s.bot?.username}. The code works once,
              for 10 minutes.
            </p>
          </div>
        )}
        {s.chats.length ? (
          <ul className="divide-y rounded-lg border">
            {s.chats.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <Smartphone className="text-muted-foreground size-4" />
                <span className="flex-1 truncate">{c.name}</span>
                <span className="text-muted-foreground text-xs">linked {timeAgo(c.linkedAt)}</span>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  aria-label={`Unlink ${c.name}`}
                  onClick={() => unlink.mutate(c.id)}
                >
                  <X className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          !linkOpen && (
            <p className="text-muted-foreground text-xs">
              No phone linked yet — only linked chats can use the bot.
            </p>
          )
        )}
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Send me</h3>
        <ul className="grid gap-2 sm:grid-cols-2">
          {TELEGRAM_EVENTS.map((e: TelegramEvent) => (
            <li key={e}>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-md border p-2.5">
                <Switch
                  className="mt-0.5"
                  checked={s.events[e]}
                  onCheckedChange={(v) => configure.mutate({ events: { [e]: v } })}
                />
                <span className="min-w-0">
                  <span className="block text-sm">{TELEGRAM_EVENT_LABELS[e].label}</span>
                  <span className="text-muted-foreground block text-xs">
                    {TELEGRAM_EVENT_LABELS[e].detail}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>

      <p className="text-muted-foreground text-xs">
        Commands: <code>/status</code>, <code>/projects</code>, <code>/use</code>,{' '}
        <code>/tasks</code>, <code>/plan</code>, <code>/add</code>, <code>/ask</code>,{' '}
        <code>/approvals</code>, <code>/retry</code>, <code>/pause</code>, <code>/resume</code>,{' '}
        <code>/deploy</code>, <code>/run</code>, <code>/stop</code>. The bot works while AI Harness
        is running on this computer.
      </p>
    </div>
  );
}

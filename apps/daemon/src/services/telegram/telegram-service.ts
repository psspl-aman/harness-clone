import {
  TELEGRAM_EVENTS,
  TelegramConfigInputSchema,
  Topics,
  type AnyAppEvent,
  type ChatMessageDto,
  type DeploymentDto,
  type ProjectSummary,
  type RequirementIntent,
  type SafetyApprovalDto,
  type TelegramChatDto,
  type TelegramEvent,
  type TelegramStatusDto,
} from '@ai-harness/shared';
import { randomBytes } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { kvGet, kvSet } from '../../db/kv';
import { plans, tasks } from '../../db/schema';
import type { EventBus } from '../../events/bus';
import { badRequest, notFound } from '../../http/errors';
import type { DeployService } from '../deploy-service';
import type { Orchestrator } from '../orchestrator/orchestrator';
import type { PlannerService } from '../planner/service';
import type { ProjectService } from '../projects';
import type { RunService } from '../run-service';
import type { SafetyService } from '../safety';
import type { SecretStore } from '../secrets';
import type { TaskService } from '../tasks';
import {
  TelegramApi,
  TelegramError,
  type TgCallbackQuery,
  type TgChat,
  type TgKeyboard,
  type TgMessage,
  type TgUpdate,
} from './telegram-api';

/** Where the bot token is kept in the encrypted secret store (a name, not a value). */
const SECRET_NAME = 'telegram.token'; // gforge:allow — a storage key name

const STATE_KEY = 'telegram';
const LINK_TTL_MS = 10 * 60_000;
const POLL_SEC = 25;
const RETRY_MS = 5000;
const MAX_TEXT = 3500;
const MAX_REPLY_CONTEXTS = 500;

const COMMANDS = [
  { command: 'status', description: 'Projects, running tasks and what needs you' },
  { command: 'projects', description: 'List projects (and pick one with /use)' },
  { command: 'use', description: 'Set the project later commands act on' },
  { command: 'tasks', description: 'Tasks of a project' },
  { command: 'plan', description: 'Ask the planner to plan a feature' },
  { command: 'add', description: 'Add tasks to the current plan' },
  { command: 'ask', description: 'Discuss with the planner' },
  { command: 'approvals', description: 'Agent actions waiting for your OK' },
  { command: 'retry', description: 'Retry a task, e.g. /retry BC-3' },
  { command: 'pause', description: 'Pause the pipeline' },
  { command: 'resume', description: 'Resume the pipeline' },
  { command: 'deploy', description: 'Deploy a project' },
  { command: 'run', description: 'Start the app' },
  { command: 'stop', description: 'Stop the app' },
  { command: 'help', description: 'What the bot can do' },
];

const HELP = `<b>AI Harness bot</b>
You get a message when a task needs you, an agent action needs approval, a task finishes or fails, or a deploy is done.

<b>Answer</b>: reply to a “needs you” message and the task continues with your answer. Reply to a planner message to answer its questions.

<b>Commands</b> (the project is optional after /use):
/status — overview of every project
/projects, /use <i>project</i> — list and pick a project
/tasks [<i>project</i>] — its tasks
/plan [<i>project</i>] <i>what to build</i> — plan a feature
/add [<i>project</i>] <i>what to add</i> — add tasks to the plan
/ask [<i>project</i>] <i>question</i> — discuss with the planner
/approvals — agent actions waiting for you
/retry <i>KEY</i> — retry a failed task
/pause, /resume [<i>project</i>] — the pipeline
/deploy, /run, /stop [<i>project</i>]`;

const DEFAULT_EVENTS: Record<TelegramEvent, boolean> = Object.fromEntries(
  TELEGRAM_EVENTS.map((e) => [e, true]),
) as Record<TelegramEvent, boolean>;

interface StoredChat extends TelegramChatDto {
  /** The project commands act on when none is named. */
  projectId?: string | null;
}

interface State {
  bot: { username: string; name: string } | null;
  chats: StoredChat[];
  events: Record<TelegramEvent, boolean>;
  offset: number;
}

/** What a reply to one of the bot's messages means. */
type ReplyContext =
  | { kind: 'task'; taskId: string }
  | { kind: 'planner'; projectId: string; intent: RequirementIntent };

/** HTML-escape for Telegram's HTML parse mode. */
export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `/cmd@BotName rest` → { cmd, rest } */
export function parseCommand(text: string): { cmd: string; rest: string } | null {
  const m = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return m ? { cmd: m[1]!.toLowerCase(), rest: (m[2] ?? '').trim() } : null;
}

/**
 * Pick the project named at the start of `text` (by its number in /projects, name or slug —
 * the longest match wins, so "basic calculator add tests" finds "basic calculator").
 */
export function matchProject(
  text: string,
  list: { id: string; name: string; slug: string }[],
): { project: { id: string; name: string; slug: string }; rest: string } | null {
  const t = text.trim();
  const lower = t.toLowerCase();
  let best: { project: (typeof list)[number]; len: number } | null = null;
  list.forEach((p, i) => {
    for (const label of [p.name.toLowerCase(), p.slug.toLowerCase(), String(i + 1)]) {
      if (!label) continue;
      const hit = lower === label || lower.startsWith(`${label} `);
      if (hit && (!best || label.length > best.len)) best = { project: p, len: label.length };
    }
  });
  if (!best) return null;
  const { project, len } = best as { project: (typeof list)[number]; len: number };
  return { project, rest: t.slice(len).trim() };
}

export interface TelegramDeps {
  db: Db;
  bus: EventBus;
  secrets: SecretStore;
  projects: ProjectService;
  tasks: TaskService;
  orchestrator: Orchestrator;
  planner: PlannerService;
  safety: SafetyService;
  deploys: DeployService;
  runner: RunService;
  log: { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };
  /** Telegram API base URL (tests point it at a fake server). */
  apiBase?: string;
}

/**
 * A Telegram bot for your phone: it messages linked chats when something needs you (with
 * Approve/Deny/Retry buttons) and takes commands — status, plan a feature, retry, deploy…
 * It long-polls Telegram (no public URL or webhook needed), so it works on a laptop.
 */
export class TelegramService {
  private api: TelegramApi | null = null;
  /** Bumped on every start/stop: an old polling loop sees it changed and exits. */
  private gen = 0;
  private abort: AbortController | null = null;
  private wake: (() => void) | null = null;
  private connected = false;
  private error: string | null = null;
  private link: { code: string; expiresAt: number } | null = null;
  private readonly replies = new Map<string, ReplyContext>();
  /** Safety approval → the messages that show it (edited once it's decided). */
  private readonly approvalMsgs = new Map<string, { chatId: string; messageId: number }[]>();
  private readonly sentDeploys = new Set<string>();
  private readonly engineStatus = new Map<string, string>();
  /** Projects whose next planner reply goes to these chats (requests sent from the phone). */
  private readonly askedFrom = new Map<string, { chats: Set<string>; intent: RequirementIntent }>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly d: TelegramDeps) {}

  attach(): void {
    this.unsubscribe = this.d.bus.subscribe((e) => void this.onEvent(e).catch(() => undefined));
  }

  /** Start polling if a bot token is saved. */
  async start(): Promise<void> {
    const token = this.d.secrets.get(SECRET_NAME);
    if (token) await this.connect(token).catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.halt();
  }

  // ── Settings ──

  status(): TelegramStatusDto {
    const s = this.state();
    const link =
      this.link && this.link.expiresAt > Date.now() && s.bot
        ? {
            code: this.link.code,
            url: `https://t.me/${s.bot.username}?start=${this.link.code}`,
            expiresAt: this.link.expiresAt,
          }
        : null;
    return {
      configured: !!this.d.secrets.get(SECRET_NAME),
      connected: this.connected,
      bot: s.bot,
      error: this.error,
      chats: s.chats.map(({ projectId: _p, ...c }) => c),
      events: { ...DEFAULT_EVENTS, ...s.events },
      link,
    };
  }

  async configure(raw: unknown): Promise<TelegramStatusDto> {
    const input = TelegramConfigInputSchema.parse(raw);
    if (input.events) this.save({ events: { ...this.state().events, ...input.events } });
    if (input.token === null) {
      this.halt();
      this.d.secrets.delete(SECRET_NAME);
      this.save({ bot: null, chats: [], offset: 0 });
      this.connected = false;
      this.error = null;
      this.link = null;
    } else if (input.token) {
      await this.connect(input.token, true);
    }
    return this.emitStatus();
  }

  /** A one-time code that links the chat it's sent from (valid for 10 minutes). */
  createLink(): TelegramStatusDto {
    if (!this.state().bot) throw badRequest('Connect a bot first');
    this.link = { code: randomBytes(6).toString('hex'), expiresAt: Date.now() + LINK_TTL_MS };
    return this.emitStatus();
  }

  unlink(chatId: string): TelegramStatusDto {
    const s = this.state();
    if (!s.chats.some((c) => c.id === chatId)) throw notFound('Linked chat');
    this.save({ chats: s.chats.filter((c) => c.id !== chatId) });
    void this.send(chatId, 'This chat was unlinked from AI Harness.').catch(() => undefined);
    return this.emitStatus();
  }

  async test(): Promise<{ sent: number }> {
    const chats = this.state().chats;
    if (!this.api || !chats.length) throw badRequest('Link a phone first');
    await Promise.all(
      chats.map((c) => this.send(c.id, '👋 Test message from AI Harness — notifications work.')),
    );
    return { sent: chats.length };
  }

  // ── Connection ──

  private async connect(token: string, saveToken = false) {
    const api = new TelegramApi(token, this.d.apiBase);
    let me: { username: string; first_name: string };
    try {
      me = await api.getMe();
    } catch (err) {
      const message =
        err instanceof TelegramError && (err.code === 401 || err.code === 404)
          ? 'Telegram rejected this token — copy it again from @BotFather'
          : errText(err);
      if (saveToken) throw badRequest(message);
      this.error = message;
      this.emitStatus();
      throw err;
    }
    if (saveToken) {
      const prev = this.state().bot;
      this.d.secrets.set(SECRET_NAME, token);
      // A different bot: its chats must be linked again.
      if (prev && prev.username !== me.username) this.save({ chats: [], offset: 0 });
    }
    this.save({ bot: { username: me.username, name: me.first_name } });
    this.halt();
    this.api = api;
    this.error = null;
    // getMe worked: the token is good and Telegram is reachable (polling flips this on errors).
    this.connected = true;
    void api.setCommands(COMMANDS).catch(() => undefined);
    const gen = ++this.gen;
    void this.poll(gen, api);
  }

  private halt() {
    this.gen++;
    this.abort?.abort();
    this.abort = null;
    this.wake?.();
    this.api = null;
    this.connected = false;
  }

  private async poll(gen: number, api: TelegramApi) {
    let webhookCleared = false;
    while (gen === this.gen) {
      const ctrl = new AbortController();
      this.abort = ctrl;
      try {
        const updates = await api.getUpdates(
          this.state().offset,
          POLL_SEC,
          AbortSignal.any([ctrl.signal, AbortSignal.timeout((POLL_SEC + 10) * 1000)]),
        );
        if (gen !== this.gen) return;
        if (!this.connected || this.error) {
          this.connected = true;
          this.error = null;
          this.emitStatus();
        }
        for (const u of updates) {
          this.save({ offset: u.update_id + 1 });
          await this.handle(u).catch((err) =>
            this.d.log.warn({ err: errText(err) }, 'telegram: could not handle an update'),
          );
        }
      } catch (err) {
        if (gen !== this.gen) return;
        const e = err as Error;
        if (e.name === 'TimeoutError') continue;
        if (err instanceof TelegramError && err.code === 409 && !webhookCleared) {
          // A webhook is set on this bot: long polling needs it gone.
          webhookCleared = true;
          await api.deleteWebhook().catch(() => undefined);
          continue;
        }
        const fatal = err instanceof TelegramError && (err.code === 401 || err.code === 404);
        this.connected = false;
        this.error = fatal
          ? 'Telegram rejected the bot token — connect it again'
          : err instanceof TelegramError && err.code === 409
            ? 'Another program is reading this bot’s messages — stop it, or create a separate bot'
            : e.message;
        this.emitStatus();
        if (fatal) return;
        await new Promise<void>((r) => {
          const t = setTimeout(r, RETRY_MS);
          t.unref();
          this.wake = () => {
            clearTimeout(t);
            r();
          };
        });
      }
    }
  }

  // ── Incoming ──

  private async handle(u: TgUpdate) {
    if (u.callback_query) return this.onButton(u.callback_query);
    const m = u.message;
    if (!m?.text) return;
    const chatId = String(m.chat.id);
    const cmd = parseCommand(m.text);
    if (cmd?.cmd === 'start' && cmd.rest) return this.linkChat(m.chat, cmd.rest);
    if (!this.chat(chatId)) {
      await this.send(
        chatId,
        'This bot is private to an AI Harness install. To link this chat, open AI Harness → Integrations → Telegram → <b>Link a phone</b>.',
      );
      return;
    }
    if (!cmd) {
      const ctx = m.reply_to_message
        ? this.replies.get(`${chatId}:${m.reply_to_message.message_id}`)
        : undefined;
      if (ctx) return this.onReply(chatId, m, ctx);
      return this.send(
        chatId,
        'Reply to one of my messages to answer it, or send /help to see the commands.',
      );
    }
    try {
      await this.command(chatId, cmd.cmd, cmd.rest, m);
    } catch (err) {
      await this.send(chatId, `⚠️ ${esc(errText(err))}`);
    }
  }

  private async linkChat(chat: TgChat, code: string) {
    const chatId = String(chat.id);
    if (!this.link || this.link.code !== code || this.link.expiresAt < Date.now()) {
      await this.send(
        chatId,
        'That link has expired. Create a new one in AI Harness → Integrations → Telegram.',
      );
      return;
    }
    this.link = null;
    const name =
      chat.title ??
      ([chat.first_name, chat.last_name].filter(Boolean).join(' ') ||
        (chat.username ? `@${chat.username}` : chatId));
    const s = this.state();
    if (!s.chats.some((c) => c.id === chatId))
      this.save({ chats: [...s.chats, { id: chatId, name, linkedAt: Date.now() }] });
    this.emitStatus();
    await this.send(chatId, `✅ Linked to AI Harness.\n\n${HELP}`);
  }

  private async command(chatId: string, cmd: string, rest: string, m: TgMessage) {
    switch (cmd) {
      case 'start':
      case 'help':
        return this.send(chatId, HELP);
      case 'status':
        return this.send(chatId, this.statusText());
      case 'projects':
        return this.send(chatId, this.projectsText(chatId));
      case 'use': {
        const p = this.pickProject(chatId, rest, false);
        this.updateChat(chatId, { projectId: p.id });
        return this.send(chatId, `Now working on <b>${esc(p.name)}</b>.`);
      }
      case 'tasks':
        return this.send(chatId, this.tasksText(this.pickProject(chatId, rest).project));
      case 'plan':
      case 'add':
      case 'ask': {
        const { project, rest: text } = this.pickProject(chatId, rest);
        if (!text)
          return this.send(
            chatId,
            `Write what you want after the command, e.g. /${cmd} add a dark mode toggle`,
          );
        const intent: RequirementIntent =
          cmd === 'plan' ? 'generate_plan' : cmd === 'add' ? 'add_to_plan' : 'discuss';
        return this.askPlanner(chatId, project, text, intent, m.message_id);
      }
      case 'approvals': {
        const pending = this.d.safety.approvals().filter((a) => a.status === 'pending');
        if (!pending.length) return this.send(chatId, 'Nothing is waiting for your approval.');
        for (const a of pending) await this.sendApproval(a, [chatId]);
        return;
      }
      case 'retry': {
        const t = this.taskByKey(rest);
        this.d.orchestrator.retry(t.id);
        return this.send(chatId, `🔁 Retrying <b>${esc(t.key)}</b>.`);
      }
      case 'pause':
      case 'resume': {
        const { project } = this.pickProject(chatId, rest);
        this.d.orchestrator.setProjectPaused(project.id, cmd === 'pause');
        return this.send(
          chatId,
          cmd === 'pause'
            ? `⏸ Paused the pipeline of <b>${esc(project.name)}</b> (running tasks finish their step).`
            : `▶️ Resumed <b>${esc(project.name)}</b>.`,
        );
      }
      case 'deploy': {
        const { project } = this.pickProject(chatId, rest);
        return this.send(chatId, `Deploy <b>${esc(project.name)}</b> now?`, [
          [{ text: '🚀 Deploy', callback_data: `dp:${project.id}` }],
        ]);
      }
      case 'run': {
        const { project } = this.pickProject(chatId, rest);
        const r = await this.d.runner.start(project.id);
        return this.send(
          chatId,
          `▶️ Starting <b>${esc(project.name)}</b>: <code>${esc(r.command ?? '')}</code>`,
        );
      }
      case 'stop': {
        const { project } = this.pickProject(chatId, rest);
        await this.d.runner.stop(project.id);
        return this.send(chatId, `⏹ Stopped <b>${esc(project.name)}</b>.`);
      }
      default:
        return this.send(chatId, `Unknown command /${esc(cmd)} — send /help.`);
    }
  }

  private async onReply(chatId: string, m: TgMessage, ctx: ReplyContext) {
    const text = m.text!.trim();
    try {
      if (ctx.kind === 'task') {
        const t = this.d.tasks.get(ctx.taskId);
        this.d.orchestrator.steer(t.id, { message: text });
        if (t.status === 'NEEDS_HUMAN' || t.status === 'FAILED') this.d.orchestrator.retry(t.id);
        await this.send(chatId, `👍 Sent to <b>${esc(t.key)}</b> — it continues with your answer.`);
      } else {
        const p = this.d.projects.get(ctx.projectId);
        await this.askPlanner(chatId, p, text, ctx.intent, m.message_id);
      }
    } catch (err) {
      await this.send(chatId, `⚠️ ${esc(errText(err))}`);
    }
  }

  private async askPlanner(
    chatId: string,
    project: { id: string; name: string },
    text: string,
    intent: RequirementIntent,
    replyTo?: number,
  ) {
    await this.d.planner.send(project.id, { content: text, intent });
    const asked = this.askedFrom.get(project.id) ?? { chats: new Set<string>(), intent };
    asked.chats.add(chatId);
    asked.intent = intent;
    this.askedFrom.set(project.id, asked);
    await this.send(
      chatId,
      `📝 Sent to the planner of <b>${esc(project.name)}</b> — I’ll send its answer here.`,
      undefined,
      replyTo,
    );
  }

  private async onButton(q: TgCallbackQuery) {
    const chatId = q.message ? String(q.message.chat.id) : null;
    if (!chatId || !this.chat(chatId) || !q.data) {
      await this.api?.answerCallback(q.id, 'This chat isn’t linked').catch(() => undefined);
      return;
    }
    const [kind, id, arg] = q.data.split(':');
    let done: string;
    try {
      switch (kind) {
        case 'ap': {
          const a = this.d.safety.decide(id!, { decision: arg === 'y' ? 'approve' : 'deny' });
          done = a.status === 'approved' ? '✅ Approved' : '⛔ Denied';
          break;
        }
        case 'tr':
          this.d.orchestrator.retry(id!);
          done = '🔁 Retrying';
          break;
        case 'tf':
          this.d.orchestrator.fixFailed(id!);
          done = '🛠 Fixing';
          break;
        case 'tm':
          await this.d.orchestrator.approveMerge(id!);
          done = '✅ Merge approved';
          break;
        case 'pa':
          this.d.tasks.approvePlan(id!, undefined, {
            reason: 'Approved from Telegram',
            actor: 'user',
          });
          done = '✅ Plan approved — agents start on it';
          break;
        case 'dp': {
          const dep = await this.d.deploys.deploy(id!, 'manual');
          this.sentDeploys.delete(dep.id);
          done = '🚀 Deploying — I’ll tell you when it’s live';
          break;
        }
        default:
          done = 'Unknown button';
      }
    } catch (err) {
      await this.api?.answerCallback(q.id, clip(errText(err), 190)).catch(() => undefined);
      return;
    }
    await this.api?.answerCallback(q.id, done).catch(() => undefined);
    if (q.message) {
      await this.api?.clearButtons(chatId, q.message.message_id).catch(() => undefined);
      await this.send(chatId, done, undefined, q.message.message_id);
    }
  }

  // ── Outgoing (events) ──

  private async onEvent(e: AnyAppEvent) {
    if (!this.api) return;
    switch (e.type) {
      case 'notification':
        return this.onNotification(e.payload);
      case 'safety.approval':
        return this.onApproval(e.payload.approval);
      case 'project.deploy':
        return this.onDeploy(e.payload.deployment);
      case 'chat.message':
        return this.onPlannerMessage(e.payload.projectId, e.payload.message);
      case 'engine.status_changed':
        return this.onEngine(e.payload.engineId, e.payload.status);
      default:
        return;
    }
  }

  private async onNotification(n: {
    level: 'info' | 'success' | 'warning' | 'error';
    title: string;
    message?: string;
    projectId?: string;
    taskId?: string;
  }) {
    const event: TelegramEvent = /needs you/i.test(n.title)
      ? 'needs_human'
      : n.level === 'success'
        ? 'task_done'
        : n.level === 'error'
          ? 'task_failed'
          : 'reviews';
    const chats = this.targets(event);
    if (!chats.length) return;
    const task = n.taskId ? this.taskRow(n.taskId) : null;
    const project = n.projectId ? this.projectName(n.projectId) : null;
    const icon = { needs_human: '🙋', task_done: '✅', task_failed: '❌', reviews: '📝' }[
      event as 'needs_human'
    ];
    const lines = [
      `${icon} <b>${esc(n.title)}</b>`,
      [project, task?.title]
        .filter(Boolean)
        .map((x) => esc(x!))
        .join(' · '),
      n.message ? `\n${esc(clip(n.message, 1500))}` : '',
    ];
    const keyboard: TgKeyboard = [];
    if (task && event === 'needs_human') {
      if (task.pipelineState.awaitingMergeReview)
        keyboard.push([{ text: '✅ Approve merge', callback_data: `tm:${task.id}` }]);
      keyboard.push([{ text: '🔁 Retry', callback_data: `tr:${task.id}` }]);
      lines.push('\n<i>Reply to this message to answer — the task continues with it.</i>');
    }
    if (task && event === 'task_failed')
      keyboard.push([
        { text: '🔁 Retry', callback_data: `tr:${task.id}` },
        { text: '🛠 Fix', callback_data: `tf:${task.id}` },
      ]);
    const text = lines.filter(Boolean).join('\n');
    for (const chatId of chats) {
      const sent = await this.send(chatId, text, keyboard).catch(() => null);
      if (sent && task && (event === 'needs_human' || event === 'task_failed'))
        this.remember(chatId, sent.message_id, { kind: 'task', taskId: task.id });
    }
  }

  private async onApproval(a: SafetyApprovalDto) {
    if (a.status === 'pending') {
      if (this.approvalMsgs.has(a.id)) return;
      return this.sendApproval(a, this.targets('approvals'));
    }
    const msgs = this.approvalMsgs.get(a.id);
    if (!msgs) return;
    this.approvalMsgs.delete(a.id);
    const result = {
      approved: '✅ Approved',
      denied: '⛔ Denied',
      expired: '⌛ Expired',
      blocked: '⛔ Blocked',
    }[a.status];
    for (const m of msgs)
      await this.api
        ?.editText(m.chatId, m.messageId, `${this.approvalText(a)}\n\n<b>${result}</b>`)
        .catch(() => undefined);
  }

  private async sendApproval(a: SafetyApprovalDto, chats: string[]) {
    const msgs = this.approvalMsgs.get(a.id) ?? [];
    this.approvalMsgs.set(a.id, msgs);
    for (const chatId of chats) {
      const sent = await this.send(chatId, this.approvalText(a), [
        [
          { text: '✅ Approve', callback_data: `ap:${a.id}:y` },
          { text: '⛔ Deny', callback_data: `ap:${a.id}:n` },
        ],
      ]).catch(() => null);
      if (sent) msgs.push({ chatId, messageId: sent.message_id });
    }
  }

  private approvalText(a: SafetyApprovalDto) {
    return [
      `🛑 <b>An agent wants to run something risky</b>`,
      [a.projectName, a.taskKey, a.role]
        .filter(Boolean)
        .map((x) => esc(x!))
        .join(' · '),
      `\n<code>${esc(clip(a.summary, 1200))}</code>`,
      a.reason ? `\n${esc(clip(a.reason, 500))}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async onDeploy(d: DeploymentDto) {
    if (d.status === 'running' || d.status === 'cancelled' || this.sentDeploys.has(d.id)) return;
    this.sentDeploys.add(d.id);
    const chats = this.targets('deploys');
    const project = esc(this.projectName(d.projectId) ?? 'Project');
    const text =
      d.status === 'success'
        ? `🚀 <b>${project} is live</b>${d.trigger === 'auto' ? ' (auto deploy)' : ''}\n${d.url ? esc(d.url) : ''}${d.commitMessage ? `\n${esc(d.commitMessage)}` : ''}`
        : `❌ <b>Deploy of ${project} failed</b>\n${esc(clip(d.error ?? '', 1200))}`;
    const keyboard: TgKeyboard =
      d.status === 'failed'
        ? [[{ text: '🔁 Deploy again', callback_data: `dp:${d.projectId}` }]]
        : [];
    for (const chatId of chats) await this.send(chatId, text, keyboard).catch(() => undefined);
  }

  private async onPlannerMessage(projectId: string, m: ChatMessageDto) {
    if (m.author !== 'planner' || (m.status !== 'done' && m.status !== 'failed')) return;
    const asked = this.askedFrom.get(projectId);
    if (!asked) return;
    this.askedFrom.delete(projectId);
    const chats = [...asked.chats].filter(
      (c) => this.chat(c) && this.state().events.planner !== false,
    );
    if (!chats.length) return;
    const project = esc(this.projectName(projectId) ?? 'Project');
    const questions = m.questions?.length
      ? `\n\n<b>Questions</b>\n${m.questions
          .map(
            (q, i) =>
              `${i + 1}. ${esc(q.question)}${q.options?.length ? `\n   <i>${esc(q.options.join(' / '))}</i>` : ''}`,
          )
          .join('\n')}\n\n<i>Reply to this message to answer.</i>`
      : '';
    const draftPlan = m.planId ? this.draftPlan(m.planId) : null;
    const text = `🧭 <b>Planner · ${project}</b>${m.status === 'failed' ? ' (failed)' : ''}\n\n${esc(
      clip(m.content || '(no text)', 2800),
    )}${questions}${draftPlan ? `\n\n📋 The plan has ${draftPlan.drafts} draft task(s).` : ''}`;
    const keyboard: TgKeyboard = draftPlan
      ? [[{ text: '✅ Approve plan', callback_data: `pa:${m.planId}` }]]
      : [];
    for (const chatId of chats) {
      const sent = await this.send(chatId, text, keyboard).catch(() => null);
      if (sent)
        this.remember(chatId, sent.message_id, {
          kind: 'planner',
          projectId,
          intent: m.questions?.length ? asked.intent : 'discuss',
        });
    }
  }

  private async onEngine(engineId: string, status: string) {
    const prev = this.engineStatus.get(engineId);
    this.engineStatus.set(engineId, status);
    if (prev === status) return;
    const text =
      status === 'QUOTA_EXHAUSTED'
        ? `⚠️ <b>${esc(engineId)}</b> hit its usage limit — its tasks wait until it resets.`
        : status === 'EXPIRED' || status === 'LOGGED_OUT'
          ? `🔑 <b>${esc(engineId)}</b> is signed out — sign in again on the computer (Agents &amp; Accounts).`
          : null;
    if (!text) return;
    for (const chatId of this.targets('engines'))
      await this.send(chatId, text).catch(() => undefined);
  }

  // ── Text ──

  private statusText(): string {
    const list = this.d.projects.listSummaries();
    if (!list.length) return 'No projects yet.';
    const ids = list.map((p) => p.id);
    const rows = this.d.db
      .select({ projectId: tasks.projectId, status: tasks.status })
      .from(tasks)
      .where(inArray(tasks.projectId, ids))
      .all();
    const lines = list.slice(0, 12).map((p) => {
      const mine = rows.filter((r) => r.projectId === p.id);
      const count = (s: string) => mine.filter((r) => r.status === s).length;
      const pipe = this.d.orchestrator.status(p.id);
      const bits = [
        p.runningStatus === 'running' ? '🟢 app running' : null,
        pipe.running.length
          ? `⚙️ ${pipe.running.map((r) => `${r.key}${r.role ? ` (${r.role})` : ''}`).join(', ')}`
          : null,
        pipe.queued ? `${pipe.queued} queued` : null,
        count('NEEDS_HUMAN') ? `🙋 ${count('NEEDS_HUMAN')} need you` : null,
        count('FAILED') ? `❌ ${count('FAILED')} failed` : null,
        `✅ ${count('DONE')}/${mine.length} done`,
        pipe.paused ? '⏸ paused' : null,
      ].filter(Boolean);
      return `<b>${esc(p.name)}</b>\n${bits.join(' · ')}`;
    });
    const pending = this.d.safety.approvals().filter((a) => a.status === 'pending').length;
    return `📊 <b>Status</b>\n\n${lines.join('\n\n')}${pending ? `\n\n🛑 ${pending} approval(s) waiting — /approvals` : ''}`;
  }

  private projectsText(chatId: string): string {
    const list = this.d.projects.listSummaries();
    if (!list.length) return 'No projects yet.';
    const current = this.chat(chatId)?.projectId;
    return `<b>Projects</b>\n${list
      .map((p, i) => `${i + 1}. ${esc(p.name)}${p.id === current ? ' ← current' : ''}`)
      .join('\n')}\n\nPick one with /use <i>number or name</i>.`;
  }

  private tasksText(p: { id: string; name: string }): string {
    const rows = this.d.db
      .select({ key: tasks.key, title: tasks.title, status: tasks.status })
      .from(tasks)
      .where(eq(tasks.projectId, p.id))
      .all();
    if (!rows.length) return `<b>${esc(p.name)}</b> has no tasks yet — /plan <i>what to build</i>.`;
    const icon = (s: string) =>
      s === 'DONE'
        ? '✅'
        : s === 'FAILED'
          ? '❌'
          : s === 'NEEDS_HUMAN'
            ? '🙋'
            : s === 'DRAFT'
              ? '📝'
              : s === 'CANCELLED'
                ? '🚫'
                : s.startsWith('PAUSED') || s === 'BLOCKED'
                  ? '⏸'
                  : s === 'QUEUED' || s === 'APPROVED'
                    ? '⏳'
                    : '⚙️';
    const order = (s: string) =>
      s === 'NEEDS_HUMAN' ? 0 : s === 'FAILED' ? 1 : s === 'DONE' ? 4 : s === 'CANCELLED' ? 5 : 2;
    const sorted = rows.sort((a, b) => order(a.status) - order(b.status));
    const shown = sorted.slice(0, 30);
    return `<b>${esc(p.name)}</b> — ${rows.length} tasks\n\n${shown
      .map((t) => `${icon(t.status)} <b>${esc(t.key)}</b> ${esc(clip(t.title, 70))}`)
      .join(
        '\n',
      )}${rows.length > shown.length ? `\n… and ${rows.length - shown.length} more` : ''}`;
  }

  // ── Helpers ──

  /** The project named at the start of `rest`, or the chat's current one. */
  private pickProject(chatId: string, rest: string): { project: ProjectSummary; rest: string };
  private pickProject(chatId: string, rest: string, fallback: false): ProjectSummary;
  private pickProject(chatId: string, rest: string, fallback = true) {
    const list = this.d.projects.listSummaries();
    const hit = rest ? matchProject(rest, list) : null;
    if (hit) {
      const project = list.find((p) => p.id === hit.project.id)!;
      return fallback ? { project, rest: hit.rest } : project;
    }
    if (!fallback)
      throw new Error(
        rest
          ? `No project “${rest}” — see /projects`
          : 'Which project? e.g. /use 1 — see /projects',
      );
    const current = this.chat(chatId)?.projectId;
    const project = list.find((p) => p.id === current) ?? (list.length === 1 ? list[0] : undefined);
    if (!project) throw new Error('Which project? Name it, or pick one with /use — see /projects');
    return { project, rest };
  }

  private taskByKey(key: string) {
    const k = key.trim().toUpperCase();
    if (!k) throw new Error('Which task? e.g. /retry BC-3');
    const t = this.d.db
      .select({ id: tasks.id, key: tasks.key })
      .from(tasks)
      .where(eq(tasks.key, k))
      .all();
    if (!t.length) throw new Error(`No task ${k}`);
    return t[0]!;
  }

  private taskRow(taskId: string) {
    return this.d.db.select().from(tasks).where(eq(tasks.id, taskId)).get() ?? null;
  }

  private draftPlan(planId: string) {
    const plan = this.d.db.select().from(plans).where(eq(plans.id, planId)).get();
    if (!plan || plan.status !== 'DRAFT') return null;
    const drafts = this.d.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.planId, planId), eq(tasks.status, 'DRAFT')))
      .all().length;
    return drafts ? { drafts } : null;
  }

  private projectName(id: string): string | null {
    try {
      return this.d.projects.get(id).name;
    } catch {
      return null;
    }
  }

  private targets(event: TelegramEvent): string[] {
    const s = this.state();
    if ({ ...DEFAULT_EVENTS, ...s.events }[event] === false) return [];
    return s.chats.map((c) => c.id);
  }

  private remember(chatId: string, messageId: number, ctx: ReplyContext) {
    this.replies.set(`${chatId}:${messageId}`, ctx);
    if (this.replies.size > MAX_REPLY_CONTEXTS)
      this.replies.delete(this.replies.keys().next().value!);
  }

  private async send(chatId: string, text: string, keyboard?: TgKeyboard, replyTo?: number) {
    if (!this.api) throw new Error('The Telegram bot isn’t connected');
    return this.api.sendMessage(chatId, clip(text, 4000), keyboard, replyTo);
  }

  private chat(chatId: string): StoredChat | undefined {
    return this.state().chats.find((c) => c.id === chatId);
  }

  private updateChat(chatId: string, patch: Partial<StoredChat>) {
    this.save({
      chats: this.state().chats.map((c) => (c.id === chatId ? { ...c, ...patch } : c)),
    });
  }

  private state(): State {
    const s = kvGet<Partial<State>>(this.d.db, STATE_KEY) ?? {};
    return {
      bot: s.bot ?? null,
      chats: s.chats ?? [],
      events: { ...DEFAULT_EVENTS, ...s.events },
      offset: s.offset ?? 0,
    };
  }

  private save(patch: Partial<State>) {
    kvSet(this.d.db, STATE_KEY, { ...this.state(), ...patch });
  }

  private emitStatus(): TelegramStatusDto {
    const status = this.status();
    this.d.bus.emit('telegram.status', { status }, [Topics.global]);
    return status;
  }
}

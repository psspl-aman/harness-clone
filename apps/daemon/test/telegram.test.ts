import type { TelegramStatusDto } from '@ai-harness/shared';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tasks } from '../src/db/schema';
import { newId } from '../src/lib/id';
import { esc, matchProject, parseCommand } from '../src/services/telegram/telegram-service';
import { createTestApp, tempDir, type TestApp } from './helpers';

/** Made-up bot tokens for the fake Telegram server below (built, so they're not literals). */
const fakeToken = (id: string, fill: string) => `${id}:AA${fill.repeat(34)}`;
const TOKEN = fakeToken('123456789', 'f');

describe('telegram helpers', () => {
  it('parses commands, with or without the bot name', () => {
    expect(parseCommand('/status')).toEqual({ cmd: 'status', rest: '' });
    expect(parseCommand('/Plan@harness_bot  basic calculator add tests')).toEqual({
      cmd: 'plan',
      rest: 'basic calculator add tests',
    });
    expect(parseCommand('hello')).toBeNull();
  });

  it('finds the project at the start of the text (longest name wins)', () => {
    const list = [
      { id: 'a', name: 'basic', slug: 'basic' },
      { id: 'b', name: 'basic calculator', slug: 'basic-calculator' },
      { id: 'c', name: 'to-do-list', slug: 'to-do-list' },
    ];
    expect(matchProject('basic calculator add dark mode', list)).toEqual({
      project: list[1],
      rest: 'add dark mode',
    });
    expect(matchProject('3', list)?.project.id).toBe('c');
    expect(matchProject('Basic', list)?.project.id).toBe('a');
    expect(matchProject('unknown thing', list)).toBeNull();
    expect(esc('<b>&')).toBe('&lt;b&gt;&amp;');
  });
});

/** A stand-in for api.telegram.org: queue updates, record what the bot sends. */
function fakeTelegram() {
  const queue: unknown[] = [];
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  let updateId = 100;
  let messageId = 1;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (!m || m[1] !== TOKEN)
        return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      const method = m[2]!;
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (method === 'getMe')
        return reply(200, {
          ok: true,
          result: { id: 1, username: 'harness_test_bot', first_name: 'Harness' },
        });
      if (method === 'getUpdates') {
        const end = Date.now() + 300;
        while (!queue.length && Date.now() < end) await new Promise((r) => setTimeout(r, 15));
        return reply(200, { ok: true, result: queue.splice(0) });
      }
      sent.push({ method, body });
      if (method === 'sendMessage')
        return reply(200, {
          ok: true,
          result: { message_id: messageId++, chat: { id: Number(body.chat_id), type: 'private' } },
        });
      return reply(200, { ok: true, result: true });
    });
  });
  const message = (chatId: number, text: string, replyTo?: number) =>
    queue.push({
      update_id: updateId++,
      message: {
        message_id: 9000 + updateId,
        chat: { id: chatId, type: 'private', first_name: 'Aman' },
        text,
        ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}),
      },
    });
  const button = (chatId: number, messageId: number, data: string) =>
    queue.push({
      update_id: updateId++,
      callback_query: {
        id: `cb${updateId}`,
        from: { id: chatId },
        message: { message_id: messageId, chat: { id: chatId, type: 'private' } },
        data,
      },
    });
  return { server, sent, message, button };
}

describe('the Telegram bot', () => {
  let t: TestApp;
  let tg: ReturnType<typeof fakeTelegram>;
  let root: string;
  const ME = 555;

  const messagesTo = (chatId: number) =>
    tg.sent
      .filter((s) => s.method === 'sendMessage' && s.body.chat_id === String(chatId))
      .map((s) => s.body);
  const until = async <T>(fn: () => T | null | undefined | false, ms = 5000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  /** Wait for the next message to `chatId` after `n` messages. */
  const nextTo = (chatId: number, n: number) =>
    until(() => messagesTo(chatId).length > n && messagesTo(chatId)[n]);
  const status = async () =>
    (await t.app.inject({ url: '/api/telegram' })).json() as TelegramStatusDto;

  const linkPhone = async () => {
    const link = (await t.app.inject({ method: 'POST', url: '/api/telegram/link' })).json()
      .link as TelegramStatusDto['link'];
    expect(link?.url).toBe(`https://t.me/harness_test_bot?start=${link!.code}`);
    tg.message(ME, `/start ${link!.code}`);
    await nextTo(ME, 0);
  };

  beforeEach(async () => {
    tg = fakeTelegram();
    await new Promise<void>((r) => tg.server.listen(0, '127.0.0.1', r));
    const { port } = tg.server.address() as AddressInfo;
    root = tempDir('af-tg-');
    t = await createTestApp(
      {},
      {
        orchestrator: { autoStart: false },
        telegram: { apiBase: `http://127.0.0.1:${port}` },
      },
    );
  });
  afterEach(async () => {
    await t.cleanup();
    await new Promise((r) => tg.server.close(r));
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('connects with a bot token and links a phone with a one-time code', async () => {
    const bad = await t.app.inject({
      method: 'PUT',
      url: '/api/telegram',
      payload: { token: fakeToken('987654321', 'x') },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toContain('rejected');

    const ok = await t.app.inject({
      method: 'PUT',
      url: '/api/telegram',
      payload: { token: TOKEN },
    });
    expect(ok.json()).toMatchObject({ configured: true, bot: { username: 'harness_test_bot' } });
    await linkPhone();
    expect(messagesTo(ME)[0]!.text).toContain('Linked to AI Harness');
    expect((await status()).chats).toEqual([
      expect.objectContaining({ id: String(ME), name: 'Aman' }),
    ]);
    expect((await status()).connected).toBe(true);
    // The token is a secret: never shown back.
    expect(JSON.stringify(await status())).not.toContain(TOKEN);

    // Someone else finds the bot: nothing runs for them.
    tg.message(777, '/status');
    expect((await nextTo(777, 0)).text).toContain('private');
    // An old code doesn't work twice.
    tg.message(778, '/start deadbeef');
    expect((await nextTo(778, 0)).text).toContain('expired');
  });

  it('answers commands and acts on a project', async () => {
    await t.app.inject({ method: 'PUT', url: '/api/telegram', payload: { token: TOKEN } });
    await linkPhone();
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Shop App',
        location: { kind: 'local', parentDir: root, folderName: 'shop' },
      },
    });
    const projectId = res.json().id as string;

    tg.message(ME, '/projects');
    expect((await nextTo(ME, 1)).text).toContain('1. Shop App');
    tg.message(ME, '/use shop app');
    expect((await nextTo(ME, 2)).text).toContain('Now working on <b>Shop App</b>');
    tg.message(ME, '/status');
    expect((await nextTo(ME, 3)).text).toMatch(/<b>Shop App<\/b>\n.*0\/0 done/);
    tg.message(ME, '/pause');
    expect((await nextTo(ME, 4)).text).toContain('Paused');
    expect(t.ctx.orchestrator.status(projectId).paused).toBe(true);
    tg.message(ME, '/retry NOPE-1');
    expect((await nextTo(ME, 5)).text).toContain('No task NOPE-1');

    // Deploy asks for a tap first.
    await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/deploy/config`,
      payload: {
        target: 'custom',
        command: `${JSON.stringify(process.execPath)} -e "console.log('Production: https://shop.example.dev')"`,
      },
    });
    tg.message(ME, '/deploy');
    const confirm = await nextTo(ME, 6);
    expect(confirm.reply_markup).toEqual({
      inline_keyboard: [[{ text: '🚀 Deploy', callback_data: `dp:${projectId}` }]],
    });
    tg.button(ME, 1, `dp:${projectId}`);
    expect((await nextTo(ME, 7)).text).toContain('Deploying');
    expect((await nextTo(ME, 8)).text).toMatch(
      /Shop App is live.*\n.*https:\/\/shop\.example\.dev/s,
    );
  });

  it('asks you when a task needs you and continues with your reply', async () => {
    await t.app.inject({ method: 'PUT', url: '/api/telegram', payload: { token: TOKEN } });
    await linkPhone();
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Shop App',
        location: { kind: 'local', parentDir: root, folderName: 'shop' },
      },
    });
    const projectId = res.json().id as string;
    const taskId = newId('tsk');
    t.ctx.db
      .insert(tasks)
      .values({ id: taskId, projectId, key: 'SHOP-1', title: 'Add a cart', status: 'NEEDS_HUMAN' })
      .run();
    const steer = vi.spyOn(t.ctx.orchestrator, 'steer').mockImplementation(() => undefined);
    const retry = vi.spyOn(t.ctx.orchestrator, 'retry').mockImplementation(() => undefined);

    t.ctx.bus.emit('notification', {
      level: 'warning',
      title: 'SHOP-1 needs you',
      message: 'Which payment provider should the cart use?',
      projectId,
      taskId,
    });
    const ask = await nextTo(ME, 1);
    expect(ask.text).toContain('SHOP-1 needs you');
    expect(ask.text).toContain('Which payment provider');
    expect(ask.reply_markup).toEqual({
      inline_keyboard: [[{ text: '🔁 Retry', callback_data: `tr:${taskId}` }]],
    });
    // Message ids from the fake start at 1: the link welcome was 1, this is 2.
    tg.message(ME, 'Use Stripe', 2);
    expect((await nextTo(ME, 2)).text).toContain('continues with your answer');
    expect(steer).toHaveBeenCalledWith(taskId, { message: 'Use Stripe' });
    expect(retry).toHaveBeenCalledWith(taskId);

    // Switched off: no message.
    const off = await t.app.inject({
      method: 'PUT',
      url: '/api/telegram',
      payload: { events: { task_failed: false } },
    });
    expect(off.json().events).toMatchObject({ task_failed: false, task_done: true });
    t.ctx.bus.emit('notification', { level: 'error', title: 'SHOP-1 failed', projectId, taskId });
    t.ctx.bus.emit('notification', { level: 'success', title: 'SHOP-1 done', projectId, taskId });
    expect((await nextTo(ME, 3)).text).toContain('SHOP-1 done');
    expect(messagesTo(ME).some((m) => String(m.text).includes('SHOP-1 failed'))).toBe(false);
  });

  it('sends safety approvals with buttons and marks them once decided', async () => {
    await t.app.inject({ method: 'PUT', url: '/api/telegram', payload: { token: TOKEN } });
    await linkPhone();
    const decide = vi.spyOn(t.ctx.safety, 'decide').mockImplementation(
      (id) =>
        ({
          id,
          status: 'approved',
        }) as never,
    );
    const approval = {
      id: 'apr_1',
      projectId: null,
      projectName: 'Shop App',
      taskId: null,
      taskKey: 'SHOP-2',
      role: 'developer',
      engineId: 'claude-code',
      tool: 'Bash',
      summary: 'rm -rf build',
      reason: 'Deletes files',
      status: 'pending' as const,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      decidedAt: null,
    };
    t.ctx.bus.emit('safety.approval', { approval });
    const msg = await nextTo(ME, 1);
    expect(msg.text).toContain('rm -rf build');
    tg.button(ME, 2, 'ap:apr_1:y');
    expect((await nextTo(ME, 2)).text).toContain('Approved');
    expect(decide).toHaveBeenCalledWith('apr_1', { decision: 'approve' });
    t.ctx.bus.emit('safety.approval', { approval: { ...approval, status: 'approved' } });
    await until(() =>
      tg.sent.some(
        (s) => s.method === 'editMessageText' && String(s.body.text).includes('Approved'),
      ),
    );
  });
});

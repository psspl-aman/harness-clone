/** Minimal Telegram Bot API client (https://core.telegram.org/bots/api) over fetch. */

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

export interface TgUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}
export interface TgChat {
  id: number;
  type: string;
  title?: string;
  first_name?: string;
  last_name?: string;
  username?: string;
}
export interface TgMessage {
  message_id: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  reply_to_message?: { message_id: number };
}
export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: { message_id: number; chat: TgChat };
  data?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}
export interface TgButton {
  text: string;
  callback_data: string;
}
export type TgKeyboard = TgButton[][];

export class TelegramApi {
  constructor(
    private readonly token: string,
    private readonly base = 'https://api.telegram.org',
  ) {}

  async call<T>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal) {
    let res: Response;
    try {
      res = await fetch(`${this.base}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: signal ?? AbortSignal.timeout(20_000),
      });
    } catch (err) {
      // Never surface the request URL: it holds the token.
      const e = err as Error;
      if (e.name === 'AbortError' || e.name === 'TimeoutError') throw e;
      throw new TelegramError('Could not reach Telegram — check the internet connection', 0);
    }
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: T;
      description?: string;
      error_code?: number;
    } | null;
    if (!body?.ok)
      throw new TelegramError(
        body?.description ?? `Telegram answered HTTP ${res.status}`,
        body?.error_code ?? res.status,
      );
    return body.result as T;
  }

  getMe() {
    return this.call<{ id: number; username: string; first_name: string }>('getMe');
  }

  getUpdates(offset: number, timeoutSec: number, signal: AbortSignal) {
    return this.call<TgUpdate[]>(
      'getUpdates',
      { offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] },
      signal,
    );
  }

  sendMessage(chatId: string, text: string, keyboard?: TgKeyboard, replyTo?: number) {
    return this.call<TgMessage>('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(keyboard?.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      ...(replyTo
        ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }
        : {}),
    });
  }

  editText(chatId: string, messageId: number, text: string) {
    return this.call('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  }

  clearButtons(chatId: string, messageId: number) {
    return this.call('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    });
  }

  answerCallback(id: string, text?: string) {
    return this.call('answerCallbackQuery', { callback_query_id: id, text });
  }

  setCommands(commands: { command: string; description: string }[]) {
    return this.call('setMyCommands', { commands });
  }

  deleteWebhook() {
    return this.call('deleteWebhook', {});
  }
}

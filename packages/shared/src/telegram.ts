import { z } from 'zod';

/** What the Telegram bot can send to linked phones (each can be switched off). */
export const TELEGRAM_EVENTS = [
  'needs_human',
  'approvals',
  'task_done',
  'task_failed',
  'reviews',
  'deploys',
  'engines',
  'planner',
] as const;
export type TelegramEvent = (typeof TELEGRAM_EVENTS)[number];

export const TELEGRAM_EVENT_LABELS: Record<TelegramEvent, { label: string; detail: string }> = {
  needs_human: {
    label: 'A task needs you',
    detail: 'Reply with an answer and the task continues',
  },
  approvals: { label: 'Safety approvals', detail: 'Approve or deny a blocked agent action' },
  task_done: { label: 'Task finished', detail: 'Merged, or a pull request opened' },
  task_failed: { label: 'Task failed', detail: 'With Retry and Fix buttons' },
  reviews: { label: 'Reviews and pauses', detail: 'A review asked for changes, a task paused' },
  deploys: { label: 'Deploys', detail: 'Finished (with the live URL) or failed' },
  engines: { label: 'AI tools', detail: 'Usage limit reached, login expired' },
  planner: {
    label: 'Planner replies',
    detail: 'Answers to requests you sent from the phone',
  },
};

export const TelegramConfigInputSchema = z.object({
  /** A bot token from @BotFather; null disconnects the bot. Omitted keeps the saved one. */
  token: z
    .string()
    .trim()
    .regex(/^\d{5,15}:[\w-]{30,60}$/, 'That doesn’t look like a bot token (123456789:ABC…)')
    .nullable()
    .optional(),
  events: z.partialRecord(z.enum(TELEGRAM_EVENTS), z.boolean()).optional(),
});
export type TelegramConfigInput = z.input<typeof TelegramConfigInputSchema>;

export interface TelegramChatDto {
  id: string;
  /** The person or group, as Telegram names it. */
  name: string;
  linkedAt: number;
}

export interface TelegramStatusDto {
  /** A token is saved. */
  configured: boolean;
  /** The bot is reachable and listening for messages. */
  connected: boolean;
  bot: { username: string; name: string } | null;
  error: string | null;
  chats: TelegramChatDto[];
  events: Record<TelegramEvent, boolean>;
  /** An open link code: tap the URL on the phone (or send `/start <code>` to the bot). */
  link: { code: string; url: string; expiresAt: number } | null;
}

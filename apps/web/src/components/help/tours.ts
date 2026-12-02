import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { uiStorage } from '@/lib/stores';

export interface TourStep {
  /** `data-tour` value of the element to highlight; none shows the card in the middle. */
  target?: string;
  title: string;
  body: string;
  /** Preferred side for the card; it moves if there's no room. */
  side?: 'right' | 'bottom' | 'left' | 'top';
}

export const TOURS = {
  app: {
    title: 'Welcome tour',
    steps: [
      {
        title: 'Welcome to AI Harness',
        body: 'You describe what you want; AI coding agents plan it, write it, review it, test it and document it, on your machine. This short tour shows where everything is.',
      },
      {
        target: 'nav',
        side: 'right',
        title: 'Main sections',
        body: 'Projects, the AI tools you’ve connected, usage and cost, integrations such as Telegram, and global settings. Help is here too.',
      },
      {
        target: 'nav-agents',
        side: 'right',
        title: 'Connect an AI tool first',
        body: 'Agents & Accounts shows which coding tools (Claude Code, Codex, Gemini CLI, Antigravity) are installed and signed in. You need at least one.',
      },
      {
        target: 'new-project',
        side: 'bottom',
        title: 'Start a project',
        body: 'Create a new codebase from scratch, or use Attach existing to bring in a local folder or a GitHub repository.',
      },
      {
        target: 'search',
        side: 'bottom',
        title: 'Jump anywhere',
        body: 'Search projects, pages and commands. Shortcut: Ctrl/⌘ K. Press G then a letter (P, A, U, I, S, H) to switch pages.',
      },
      {
        target: 'connection',
        side: 'right',
        title: 'Live connection',
        body: 'Shows whether the page is connected to the AI Harness service running on this computer. Everything updates live.',
      },
      {
        target: 'help',
        side: 'bottom',
        title: 'Help is always here',
        body: 'Open the Help center for a guide to every feature, or replay this tour. Inside a project you can also take the project tour. Press ? any time.',
      },
    ],
  },
  project: {
    title: 'Project tour',
    steps: [
      {
        title: 'Your project workspace',
        body: 'Everything for one codebase: what you asked for, the plan, the running app, the code, git and deploys. Here’s the layout.',
      },
      {
        target: 'chat',
        side: 'right',
        title: 'Requirements chat',
        body: 'Tell the planner what to build or fix. Choose Plan for a new plan, Add tasks to extend it, or Discuss to just talk. It may ask questions first.',
      },
      {
        target: 'tab-plan',
        side: 'bottom',
        title: 'Plan & Tasks',
        body: 'The plan as a list, a board or a dependency graph. Approve the draft tasks to let agents start. Open a task to follow its pipeline, guide its agent, retry or cancel it. Tasks that need you show up under Needs attention.',
      },
      {
        target: 'tab-preview',
        side: 'bottom',
        title: 'Preview',
        body: 'The running app, right here. Flutter apps open in a phone frame, or on a device.',
      },
      {
        target: 'run',
        side: 'bottom',
        title: 'Run the app',
        body: 'Starts the project with its run command (set in Overview → Commands). Output goes to the Terminals panel.',
      },
      {
        target: 'tab-code',
        side: 'bottom',
        title: 'Code, Docs and Memory',
        body: 'Browse the files, read the docs and task reports agents write, and see what agents remember about this project.',
      },
      {
        target: 'tab-git',
        side: 'bottom',
        title: 'Git',
        body: 'The working branch, changes, and where each task went: merged, in a pull request or in progress. Push, merge or open pull requests here.',
      },
      {
        target: 'deploy',
        side: 'bottom',
        title: 'Deploy',
        body: 'Ship to Vercel, Firebase, a git remote or with your own command. Set it up in the Deploy tab, including auto deploy when a branch changes.',
      },
      {
        target: 'tab-overview',
        side: 'bottom',
        title: 'Overview',
        body: 'Commands, cost, which AI tool and model each role uses, pipeline settings, secrets and issue-tracker links for this project.',
      },
      {
        target: 'bottom-panel',
        side: 'top',
        title: 'Live output',
        body: 'Agents at work, terminals, errors and an activity timeline. Drag the top edge to resize.',
      },
    ],
  },
} satisfies Record<string, { title: string; steps: TourStep[] }>;

export type TourId = keyof typeof TOURS;

interface TourState {
  active: TourId | null;
  step: number;
  /** Tours finished or skipped; they don't start on their own again. */
  seen: Partial<Record<TourId, boolean>>;
  start: (id: TourId) => void;
  go: (step: number) => void;
  end: () => void;
}

export const useTour = create<TourState>()(
  persist(
    (set, get) => ({
      active: null,
      step: 0,
      seen: {},
      start: (id) => set({ active: id, step: 0 }),
      go: (step) => set({ step }),
      end: () => {
        const { active, seen } = get();
        set({ active: null, step: 0, seen: active ? { ...seen, [active]: true } : seen });
      },
    }),
    { name: 'ai-harness-tour', storage: uiStorage, partialize: (s) => ({ seen: s.seen }) },
  ),
);

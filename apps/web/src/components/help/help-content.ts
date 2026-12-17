import {
  BarChart3,
  Bell,
  Bot,
  BookOpen,
  Brain,
  Code2,
  FolderKanban,
  GitBranch,
  LayoutDashboard,
  ListChecks,
  MessageCircle,
  MessageSquare,
  MonitorPlay,
  Plug,
  Rocket,
  Settings,
  ShieldCheck,
  SquareTerminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

/** One feature explained on the Help page. */
export interface HelpTopic {
  /** Anchor on /help (#id). */
  id: string;
  title: string;
  icon: LucideIcon;
  /** Where to find it, in words. */
  where: string;
  /** A link to open it, when it lives on a page of its own. */
  href?: string;
  summary: string;
  /** How to use it, in order. */
  steps: string[];
  tips?: string[];
}

export interface HelpGroup {
  title: string;
  topics: HelpTopic[];
}

/** The first run, start to finish. */
export const QUICK_START: { title: string; body: string; href?: string }[] = [
  {
    title: 'Connect an AI coding tool',
    body: 'Open Agents & Accounts and check that at least one tool (Claude Code, Codex, Gemini CLI or Antigravity) is installed and signed in.',
    href: '/agents',
  },
  {
    title: 'Create or attach a project',
    body: 'Start a new codebase from scratch, or attach an existing one from a local folder or GitHub. Existing code is analysed first: stack, conventions and commands.',
    href: '/projects/new?mode=scratch',
  },
  {
    title: 'Describe what you want',
    body: 'In the project’s Requirements chat, write what to build or fix and send it as Plan. The planner may ask a few questions first.',
  },
  {
    title: 'Review and approve the plan',
    body: 'Plan & Tasks shows the proposed tasks. Edit or regenerate them, then Approve (one at a time, or Approve all).',
  },
  {
    title: 'Let the agents work',
    body: 'Each approved task goes through Develop → Review → Test → Fix → Document on its own branch. Watch it live; answer when a task needs you.',
  },
  {
    title: 'Preview, merge and ship',
    body: 'Run the app in Preview, check the result in Git (merged or in a pull request), then Deploy.',
  },
];

export const HELP_GROUPS: HelpGroup[] = [
  {
    title: 'Projects',
    topics: [
      {
        id: 'projects',
        title: 'Projects',
        icon: FolderKanban,
        where: 'Sidebar → Projects',
        href: '/',
        summary:
          'Every codebase you work on is a project. The Projects page lists them as cards or a list, with their progress and cost.',
        steps: [
          'Click New project to start from scratch: name it, pick a folder, add stack preferences, describe what to build and optionally attach requirement documents.',
          'Click Attach existing to bring in code you already have, from a Local folder or from GitHub.',
          'For existing code choose Work on this code (add features, fix bugs) or Build a new codebase (start fresh on a new branch; the old code stays untouched on its own branch, and agents can read it as a reference or ignore it).',
          'Open a project to get its workspace: the Requirements chat on the left, the tabs on the right.',
        ],
        tips: [
          'Re-analyse (top right of a project) refreshes the detected stack, conventions and commands after big changes.',
          'Archive hides a project without deleting its files.',
        ],
      },
      {
        id: 'chat',
        title: 'Requirements chat',
        icon: MessageSquare,
        where: 'Inside a project → left panel',
        summary:
          'Talk to the planner. It turns what you write into a plan of small, reviewable tasks.',
        steps: [
          'Pick a mode under the message box: Plan (make a new plan), Add tasks (extend the current plan) or Discuss (just talk, no tasks).',
          'Write the requirement in plain language. Mention files with @ and tasks with #, or attach requirement documents with the clip.',
          'If the planner asks questions, answer them right in the chat; it plans once it has what it needs.',
          'Edit a message you already sent to redo the answer with the change.',
        ],
        tips: ['Hide the panel with the arrow in its header to give the tabs more room.'],
      },
      {
        id: 'plan',
        title: 'Plan & Tasks',
        icon: ListChecks,
        where: 'Inside a project → Plan & Tasks tab (Alt+1)',
        summary:
          'The current plan and every task in it, as a List, a Board (Draft, Approved, Up next, In progress, Needs attention, Done, Cancelled) or a dependency Graph.',
        steps: [
          'Read the drafts. Approve a task to let agents start on it, or Approve all. Edit plan changes the plan itself; Add task adds one by hand.',
          'On the Board, drag a card between Draft and Approved to approve or un-approve it.',
          'Not happy with the plan? Regenerate it with feedback such as “fewer, larger tasks”.',
          'Click a task to open it: its description, the pipeline steps, agent logs, cost, and Pause, Resume, Retry or Cancel.',
          'For web apps, the task’s Review & tests tab shows screenshots of the app before and after the change.',
          'Type in the box at the bottom of an open task to guide its agent: a running step restarts with your message, otherwise the next run gets it.',
        ],
        tips: [
          'Pause building stops new tasks from starting in this project; running ones finish.',
          'Tasks that don’t depend on each other run in parallel, each in its own git worktree.',
          'Tasks can also come from an issue tracker or a spreadsheet (see Integrations), or from a schedule (Overview → Schedules).',
        ],
      },
      {
        id: 'pipeline',
        title: 'How agents work a task',
        icon: Workflow,
        where: 'Every approved task',
        summary:
          'Six agent roles: a planner writes the tasks, then each task goes Develop → Review → Test → Fix → Document.',
        steps: [
          'Developer writes the change on the task’s own branch.',
          'Reviewer reads the diff and can send it back with requested changes.',
          'Tester writes and runs tests (optionally checking they fail without the change).',
          'Fixer repairs what review or tests found, up to the “max fix loops” limit.',
          'Documenter updates docs, then the task is merged or opened as a pull request, depending on your settings.',
          'An open pull request is followed: failing checks and review comments go back to the Fixer, and the same pull request is updated. You merge it on GitHub.',
        ],
        tips: [
          'Complexity routing sends small tasks through a lighter pipeline and a faster model, and hard ones through the full pipeline.',
          'Turn on “Require my review before merge” in Settings → Pipeline to approve each merge yourself.',
          'Not happy with a finished task? Open it and click Revert: its changes are undone, and it can go back to draft to be edited and rebuilt.',
        ],
      },
      {
        id: 'needs-you',
        title: 'When a task needs you',
        icon: ShieldCheck,
        where: 'Needs attention column, the safety pop-up, banners',
        summary:
          'Agents stop and ask instead of guessing. You see it on the board, in a toast, and on your phone if Telegram is connected.',
        steps: [
          'Needs human: open the task, read the question, type your answer in the box at the bottom, then Retry.',
          'Safety approval: when an agent wants to run something risky, a pop-up asks you to Approve or Deny it.',
          'Paused (usage limit or sign-in expired): tasks resume on their own when the tool is usable again, or press Resume.',
          'Failed: open the task to see why, then Retry.',
        ],
      },
    ],
  },
  {
    title: 'Project workspace',
    topics: [
      {
        id: 'preview',
        title: 'Preview and running the app',
        icon: MonitorPlay,
        where: 'Inside a project → Preview tab (Alt+2) and the Run button',
        summary: 'Start the project with its run command and use it right inside AI Harness.',
        steps: [
          'Press Run in the project header. The command comes from Overview → Commands; set it there if it’s missing.',
          'The Preview tab shows the running app; type another address if it serves somewhere else.',
          'Flutter apps open in a phone frame. Pick a device to run on an emulator or a real phone (Android screens are mirrored), and use hot reload or hot restart.',
          'Output goes to the Terminals panel at the bottom; crashes show up under Errors.',
        ],
      },
      {
        id: 'code',
        title: 'Code',
        icon: Code2,
        where: 'Inside a project → Code tab (Alt+3)',
        summary: 'Browse the project’s files in a read-only editor.',
        steps: [
          'Use Find file to jump to a file by name.',
          'Links from errors and logs open the file at the right line.',
        ],
      },
      {
        id: 'bottom-panel',
        title: 'Agents, terminals, errors and activity',
        icon: SquareTerminal,
        where: 'Inside a project → panel at the bottom',
        summary: 'Live output from everything running in the project.',
        steps: [
          'Agents: each agent run as it happens.',
          'Terminals: the app, builds, tests and deploys, with their full output.',
          'Errors: problems found in terminals, runs and builds, linked to the task or file.',
          'Activity: a timeline of what happened in the project.',
        ],
        tips: ['Drag the panel’s top edge to resize it.'],
      },
      {
        id: 'git',
        title: 'Git',
        icon: GitBranch,
        where: 'Inside a project → Git tab (Alt+7), or click the branch name in the header',
        summary:
          'Branches, uncommitted changes, and where each task’s work went: merged, reverted, in a pull request, or still in progress.',
        steps: [
          'See the working branch, its changes and recent commits.',
          'Push the working branch, merge a task branch, or open a pull request for it.',
          'Switch the working branch; tasks that are still running can carry over to it.',
        ],
      },
      {
        id: 'deploy',
        title: 'Deploy',
        icon: Rocket,
        where: 'Inside a project → Deploy tab, and the Deploy button in the header',
        summary:
          'Ship to Vercel, Firebase, your own server over SSH, the project’s own CI/CD pipeline, a git remote, or with your own command.',
        steps: [
          'Open the Deploy tab and pick a target. AI Harness suggests one from the project’s files: an existing deploy pipeline, vercel.json or firebase.json.',
          'SSH server: enter the server, user and folder, choose Upload files or Pull on the server, add the command to run there afterwards (restart the app…), then press Test connection. Log in with an SSH key (attach the key file or paste it, plus its passphrase if it has one; leave it empty to use this computer’s own keys) or with the user’s password.',
          'CI/CD pipeline: pick the pipeline file (GitHub Actions, GitLab CI…) and the branch it runs on. Each deploy checks the YAML, pushes, and follows the GitHub Actions run until it passes or fails.',
          'Add a token if the target needs one; tokens and keys are stored encrypted on this machine.',
          'Choose whether to run tests and the build first.',
          'Press Deploy for a manual deploy. Turn on Auto deploy to ship whenever the chosen branch gets new commits.',
          'Every deploy keeps its log, and the live URL when it’s found.',
        ],
        tips: [
          'The project’s CI/CD files are kept working: agents update them when a change affects building or deploying, and a task that leaves one invalid goes back for a fix.',
        ],
      },
      {
        id: 'docs',
        title: 'Docs',
        icon: BookOpen,
        where: 'Inside a project → Docs tab (Alt+4)',
        summary: 'The project’s Markdown docs and the reports agents write for each task.',
        steps: ['Filter by name, open a doc to read it, then download it or print it to PDF.'],
      },
      {
        id: 'memory',
        title: 'Memory',
        icon: Brain,
        where: 'Inside a project → Memory tab (Alt+5); global preferences in Settings',
        summary:
          'What agents remember about the project and its tasks: decisions, conventions, gotchas. They read it before they work.',
        steps: [
          'Search the notes, edit any that are wrong, and pin the important ones so they’re always included.',
          'Preferences for every project (for example “always use pnpm”) go in Settings → Global preferences.',
        ],
      },
      {
        id: 'overview',
        title: 'Overview',
        icon: LayoutDashboard,
        where: 'Inside a project → Overview tab (Alt+6)',
        summary: 'The project’s settings and what the analysis found.',
        steps: [
          'Commands: install, run, build, test and lint. Run and the pipeline use them.',
          'Schedules: repeat a task (for example updating dependencies every Monday), or run the build and tests every night and get a bug task when they fail.',
          'Cost: what the project has spent so far.',
          'Agent engines & models: which tool and model each role uses in this project.',
          'Pipeline settings, secrets and environment files, and links to issue trackers.',
          'Stack, Conventions and Structure: what the analysis detected.',
        ],
      },
    ],
  },
  {
    title: 'Tools, usage and phone',
    topics: [
      {
        id: 'agents',
        title: 'Agents & Accounts',
        icon: Bot,
        where: 'Sidebar → Agents & Accounts',
        href: '/agents',
        summary:
          'The AI coding tools AI Harness drives, and whether each is installed and signed in.',
        steps: [
          'Copy the install command for a missing tool and run it in a terminal.',
          'Sign in to the tool the way it asks; the card turns green when it’s ready.',
          'Test sends a tiny real prompt to check the tool really works.',
        ],
      },
      {
        id: 'usage',
        title: 'Usage',
        icon: BarChart3,
        where: 'Sidebar → Usage',
        href: '/usage',
        summary: 'Tokens and cost across projects, tasks, roles, engines and models.',
        steps: [
          'Filter by time range, project and engine; switch between tokens and cost.',
          'Usage windows show how much of each tool’s current limit is used and when it resets.',
        ],
        tips: ['Set a monthly budget in Settings to stop new tasks once it’s reached.'],
      },
      {
        id: 'telegram',
        title: 'Telegram',
        icon: MessageCircle,
        where: 'Sidebar → Integrations → Telegram',
        href: '/integrations',
        summary:
          'Follow progress from your phone, and answer, approve, retry, plan or deploy from the chat.',
        steps: [
          'In Telegram, message @BotFather, send /newbot and copy the token it gives you.',
          'Paste the token under Integrations → Telegram and press Connect.',
          'Press Link a phone, open the link on your phone and tap Start.',
          'Choose which messages you want: a task needs you, approvals, finished or failed tasks, deploys and more.',
          'Reply to a “needs you” message to answer it. Use /help in the chat to see every command.',
        ],
        tips: ['The bot only works while AI Harness is running on this computer.'],
      },
      {
        id: 'integrations',
        title: 'Other integrations',
        icon: Plug,
        where: 'Sidebar → Integrations',
        href: '/integrations',
        summary:
          'Connections AI Harness uses for you. Credentials are encrypted and stay on this machine.',
        steps: [
          'Issue trackers: import tickets from Jira, Linear, GitHub Issues and others, and sync status back. Link one to a project from its Overview.',
          'Spreadsheets: keep tasks in Google Sheets or Excel; new rows become tasks, highest priority first.',
          'MCP servers: give agents extra tools; Test shows what a server offers.',
          'GitHub: create repositories and clone projects into your workspace.',
        ],
      },
      {
        id: 'notifications',
        title: 'Banners and notifications',
        icon: Bell,
        where: 'Top of every page',
        summary: 'AI Harness tells you when something needs attention, wherever you are.',
        steps: [
          'A banner appears if the background service (daemon) is unreachable, a tool hits its usage limit, or work is paused.',
          'If the daemon can’t start, the banner shows the error and where your database and its backup are.',
          'The dot at the bottom of the sidebar shows the live connection.',
          'Small pop-up messages (toasts) announce finished tasks, failures and deploys.',
          'Desktop notifications (Settings → Notifications) reach you when you’re in another tab or app.',
        ],
      },
      {
        id: 'settings',
        title: 'Settings',
        icon: Settings,
        where: 'Sidebar → Settings',
        href: '/settings',
        summary:
          'Defaults for every project. Projects can override most of them in their Overview.',
        steps: [
          'Default engines & models: which tool and model each role uses.',
          'Reasoning effort and complexity routing: how hard agents think, and which tasks get the full pipeline.',
          'Monthly budget: a soft spend cap.',
          'Pipeline: fix loops, review before merge, test checks, browser check with screenshots, auto-approve plans, merge or pull request when done, follow-ups on pull requests.',
          'Concurrency: how many tasks and runs go in parallel.',
          'Usage & sessions, Memory & workspace, Global preferences, Safety and System.',
        ],
      },
    ],
  },
];

/** The task states you'll see on the board. */
export const TASK_STATES: { label: string; meaning: string }[] = [
  { label: 'Draft', meaning: 'Proposed by the planner. Nothing runs until you approve it.' },
  {
    label: 'Approved / Queued',
    meaning: 'Waiting for a free slot or for the tasks it depends on.',
  },
  {
    label: 'In development, review, testing, fixing, documenting',
    meaning: 'An agent is working on that step right now.',
  },
  { label: 'Needs human', meaning: 'An agent has a question only you can answer.' },
  { label: 'Blocked', meaning: 'Waiting on another task that hasn’t finished.' },
  {
    label: 'Paused',
    meaning: 'Stopped by you, by a usage limit or by an expired sign-in. Resumes when cleared.',
  },
  { label: 'Failed', meaning: 'It couldn’t finish. Open it to see why, then Retry.' },
  { label: 'Done', meaning: 'Merged, or opened as a pull request.' },
];

export const SHORTCUTS: { keys: string[]; action: string }[] = [
  { keys: ['Ctrl / ⌘', 'K'], action: 'Search or jump anywhere' },
  { keys: ['Ctrl / ⌘', 'B'], action: 'Show or hide the sidebar' },
  { keys: ['?'], action: 'Open this help' },
  { keys: ['G', 'P'], action: 'Go to Projects' },
  { keys: ['G', 'A'], action: 'Go to Agents & Accounts' },
  { keys: ['G', 'U'], action: 'Go to Usage' },
  { keys: ['G', 'I'], action: 'Go to Integrations' },
  { keys: ['G', 'S'], action: 'Go to Settings' },
  { keys: ['G', 'H'], action: 'Go to Help' },
  {
    keys: ['Alt', '1–7'],
    action: 'Project tabs: Plan, Preview, Code, Docs, Memory, Overview, Git',
  },
];

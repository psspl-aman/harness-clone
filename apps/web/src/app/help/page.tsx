'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Compass, FolderKanban, Keyboard, Search, Tags } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import {
  HELP_GROUPS,
  QUICK_START,
  SHORTCUTS,
  TASK_STATES,
  type HelpTopic,
} from '@/components/help/help-content';
import { useTour } from '@/components/help/tours';
import { PageHeader } from '@/components/shell/page-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api, qk } from '@/lib/api';

const matches = (t: HelpTopic, q: string) =>
  [t.title, t.where, t.summary, ...t.steps, ...(t.tips ?? [])].join(' ').toLowerCase().includes(q);

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="bg-muted rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium">
      {children}
    </kbd>
  );
}

function TopicCard({ t }: { t: HelpTopic }) {
  return (
    <Card id={t.id} className="scroll-mt-4 gap-3 p-5 shadow-xs">
      <div className="flex items-start gap-3">
        <span className="bg-primary/10 text-primary flex size-9 shrink-0 items-center justify-center rounded-lg">
          <t.icon className="size-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold tracking-tight">{t.title}</h3>
          <p className="text-muted-foreground text-xs">{t.where}</p>
        </div>
        {t.href && (
          <Button asChild size="sm" variant="ghost" className="shrink-0">
            <Link href={t.href}>
              Open <ArrowRight />
            </Link>
          </Button>
        )}
      </div>
      <p className="text-sm">{t.summary}</p>
      <ol className="marker:text-muted-foreground list-decimal space-y-1.5 pl-5 text-sm">
        {t.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {t.tips && (
        <ul className="bg-muted/50 space-y-1 rounded-md px-3 py-2 text-xs">
          {t.tips.map((tip) => (
            <li key={tip}>
              <span className="font-medium">Tip:</span> {tip}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export default function HelpPage() {
  const router = useRouter();
  const startTour = useTour((s) => s.start);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const projects = useQuery({ queryKey: qk.projects, queryFn: api.projects.list });
  const firstProject = projects.data?.find((p) => !p.archivedAt);

  const groups = useMemo(
    () =>
      HELP_GROUPS.map((g) => ({
        ...g,
        topics: q ? g.topics.filter((t) => matches(t, q)) : g.topics,
      })).filter((g) => g.topics.length),
    [q],
  );

  return (
    <div className="portal-content py-7">
      <PageHeader
        title="Help"
        description="What every part of AI Harness does, and how to use it."
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                router.push('/');
                startTour('app');
              }}
            >
              <Compass /> Welcome tour
            </Button>
            <Button
              size="sm"
              disabled={!firstProject}
              title={firstProject ? `Opens ${firstProject.name}` : 'Create a project first'}
              onClick={() => {
                if (!firstProject) return;
                router.push(`/projects/${firstProject.id}`);
                startTour('project');
              }}
            >
              <FolderKanban /> Project tour
            </Button>
          </>
        }
      />

      <div className="relative mb-6 max-w-xl">
        <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search help, e.g. deploy, approve, telegram"
          aria-label="Search help"
          className="pl-9"
        />
      </div>

      <div className="grid gap-8 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="Help topics" className="hidden lg:block">
          <div className="sticky top-4 space-y-4 text-sm">
            {!q && (
              <a href="#quick-start" className="hover:text-primary block font-medium">
                Quick start
              </a>
            )}
            {groups.map((g) => (
              <div key={g.title}>
                <p className="text-muted-foreground mb-1 text-[11px] font-semibold tracking-wide uppercase">
                  {g.title}
                </p>
                <ul className="space-y-1">
                  {g.topics.map((t) => (
                    <li key={t.id}>
                      <a href={`#${t.id}`} className="hover:text-primary text-foreground/80">
                        {t.title}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {!q && (
              <div className="space-y-1">
                <a href="#task-states" className="hover:text-primary block font-medium">
                  Task states
                </a>
                <a href="#shortcuts" className="hover:text-primary block font-medium">
                  Keyboard shortcuts
                </a>
              </div>
            )}
          </div>
        </nav>

        <div className="min-w-0 space-y-10">
          {!q && (
            <section id="quick-start" className="scroll-mt-4">
              <h2 className="mb-1 text-lg font-semibold tracking-tight">Quick start</h2>
              <p className="text-muted-foreground mb-4 text-sm">
                From an idea to a deployed change, in six steps.
              </p>
              <ol className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {QUICK_START.map((s, i) => (
                  <li key={s.title}>
                    <Card className="h-full gap-2 p-4 shadow-xs">
                      <div className="flex items-center gap-2.5">
                        <span className="bg-primary text-primary-foreground flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
                          {i + 1}
                        </span>
                        <h3 className="text-sm font-semibold">{s.title}</h3>
                      </div>
                      <p className="text-muted-foreground text-sm">{s.body}</p>
                      {s.href && (
                        <Link
                          href={s.href}
                          className="text-primary mt-auto inline-flex items-center gap-1 text-xs font-medium hover:underline"
                        >
                          Go there <ArrowRight className="size-3" />
                        </Link>
                      )}
                    </Card>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {groups.map((g) => (
            <section key={g.title}>
              <h2 className="mb-4 text-lg font-semibold tracking-tight">{g.title}</h2>
              <div className="grid gap-4 xl:grid-cols-2">
                {g.topics.map((t) => (
                  <TopicCard key={t.id} t={t} />
                ))}
              </div>
            </section>
          ))}

          {q && !groups.length && (
            <div className="text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm">
              Nothing matches “{query.trim()}”. Try another word, or{' '}
              <button className="text-primary hover:underline" onClick={() => setQuery('')}>
                show everything
              </button>
              .
            </div>
          )}

          {!q && (
            <div className="grid gap-4 xl:grid-cols-2">
              <Card id="task-states" className="scroll-mt-4 gap-3 p-5 shadow-xs">
                <h2 className="flex items-center gap-2 font-semibold tracking-tight">
                  <Tags className="text-primary size-4" /> Task states
                </h2>
                <dl className="divide-y text-sm">
                  {TASK_STATES.map((s) => (
                    <div
                      key={s.label}
                      className="grid gap-x-4 gap-y-0.5 py-2 sm:grid-cols-[11rem_1fr]"
                    >
                      <dt className="font-medium">{s.label}</dt>
                      <dd className="text-muted-foreground">{s.meaning}</dd>
                    </div>
                  ))}
                </dl>
              </Card>
              <Card id="shortcuts" className="scroll-mt-4 gap-3 p-5 shadow-xs">
                <h2 className="flex items-center gap-2 font-semibold tracking-tight">
                  <Keyboard className="text-primary size-4" /> Keyboard shortcuts
                </h2>
                <ul className="divide-y text-sm">
                  {SHORTCUTS.map((s) => (
                    <li key={s.action} className="flex items-center justify-between gap-4 py-2">
                      <span>{s.action}</span>
                      <span className="flex shrink-0 items-center gap-1">
                        {s.keys.map((k, i) => (
                          <span key={k} className="flex items-center gap-1">
                            {i > 0 && (
                              <span className="text-muted-foreground text-[10px]">
                                {s.keys[0] === 'G' ? 'then' : '+'}
                              </span>
                            )}
                            <Kbd>{k}</Kbd>
                          </span>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
              </Card>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

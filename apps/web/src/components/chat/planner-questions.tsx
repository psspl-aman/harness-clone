'use client';

import type { PlannerQuestion } from '@ai-harness/shared';
import { MessageSquareReply } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { ComposerDraft } from './composer';

/** What the user gave for one question: a suggested option, their own words, or both. */
interface Answer {
  option: string | null;
  text: string;
}

const EMPTY: Answer = { option: null, text: '' };
const UNANSWERED = '(no answer — use your best judgement)';

function answerText(a: Answer): string | null {
  const text = a.text.trim();
  if (a.option && text) return `${a.option} — ${text}`;
  return a.option ?? (text || null);
}

/** One message answering every question, in the "question → answer" shape the Planner reads. */
export function formatAnswers(questions: PlannerQuestion[], answers: Answer[]): string {
  const lines = questions.map(
    (q, i) => `${i + 1}. ${q.question}\n→ ${answerText(answers[i] ?? EMPTY) ?? UNANSWERED}`,
  );
  return `Answers to your questions:\n\n${lines.join('\n\n')}`;
}

/**
 * The Planner's clarifying questions as one small form: answer each (a suggested option and/or
 * free text), then put all the answers into the composer at once to review and send.
 */
export function PlannerQuestions({
  questions,
  onDraft,
}: {
  questions: PlannerQuestion[];
  onDraft: (d: ComposerDraft) => void;
}) {
  const [answers, setAnswers] = useState<Answer[]>(() => questions.map(() => EMPTY));
  const set = (i: number, patch: Partial<Answer>) =>
    setAnswers((xs) => xs.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  const answered = answers.filter((a) => answerText(a) !== null).length;

  return (
    <div className="mt-3 space-y-3">
      {questions.map((q, i) => {
        const a = answers[i] ?? EMPTY;
        return (
          <fieldset key={i} className="space-y-1.5">
            <legend className="text-sm font-medium">
              {i + 1}. {q.question}
            </legend>
            {q.why && <p className="text-muted-foreground text-xs">{q.why}</p>}
            {q.options && (
              <div className="flex flex-wrap gap-1.5">
                {q.options.map((o) => {
                  const on = a.option === o;
                  return (
                    <button
                      key={o}
                      type="button"
                      aria-pressed={on}
                      onClick={() => set(i, { option: on ? null : o })}
                      className={cn(
                        'rounded-full border px-2.5 py-0.5 text-xs transition-colors',
                        on
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'hover:border-primary/50 hover:bg-accent',
                      )}
                    >
                      {o}
                    </button>
                  );
                })}
              </div>
            )}
            <Input
              value={a.text}
              onChange={(e) => set(i, { text: e.target.value })}
              placeholder={q.options ? 'Or add your own answer…' : 'Your answer…'}
              aria-label={`Answer to question ${i + 1}`}
              className="h-8 text-sm"
            />
          </fieldset>
        );
      })}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          className="h-7"
          disabled={answered === 0}
          onClick={() =>
            onDraft({ content: formatAnswers(questions, answers), intent: 'generate_plan' })
          }
        >
          <MessageSquareReply className="size-3.5" /> Use answers ({answered}/{questions.length})
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-7"
          onClick={() =>
            onDraft({
              content: 'Go ahead and plan with your best assumptions.',
              intent: 'generate_plan',
              skipQuestions: true,
            })
          }
        >
          Skip questions — plan with assumptions
        </Button>
      </div>
    </div>
  );
}

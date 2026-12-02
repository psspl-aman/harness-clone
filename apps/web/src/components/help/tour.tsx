'use client';

import { ArrowLeft, ArrowRight, Check, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { TOURS, useTour, type TourId, type TourStep } from './tours';

const GAP = 14;
const MARGIN = 12;
const PAD = 6;

type Box = { top: number; left: number; width: number; height: number };
type Side = NonNullable<TourStep['side']>;

const sameBox = (a: Box | null, b: Box | null) =>
  a === b ||
  (!!a &&
    !!b &&
    a.top === b.top &&
    a.left === b.left &&
    a.width === b.width &&
    a.height === b.height);

/** The highlighted element's box, or null when it isn't on screen (missing, hidden, zero-size). */
function findTarget(target: string | undefined): { el: HTMLElement; box: Box } | null {
  if (!target) return null;
  const el = document.querySelector<HTMLElement>(`[data-tour="${target}"]`);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return { el, box: { top: r.top, left: r.left, width: r.width, height: r.height } };
}

/** Where the card goes next to the target: the preferred side if it fits, else any side that does. */
function placeCard(t: Box, w: number, h: number, side: Side, vw: number, vh: number) {
  const fits: Record<Side, boolean> = {
    right: t.left + t.width + PAD + GAP + w <= vw - MARGIN,
    left: t.left - PAD - GAP - w >= MARGIN,
    bottom: t.top + t.height + PAD + GAP + h <= vh - MARGIN,
    top: t.top - PAD - GAP - h >= MARGIN,
  };
  const pick = ([side, 'bottom', 'right', 'top', 'left'] as Side[]).find((s) => fits[s]);
  if (!pick) return null;
  const x = (v: number) => Math.min(Math.max(v, MARGIN), vw - w - MARGIN);
  const y = (v: number) => Math.min(Math.max(v, MARGIN), vh - h - MARGIN);
  const midX = x(t.left + t.width / 2 - w / 2);
  const midY = y(t.top + t.height / 2 - h / 2);
  switch (pick) {
    case 'right':
      return { left: t.left + t.width + PAD + GAP, top: midY };
    case 'left':
      return { left: t.left - PAD - GAP - w, top: midY };
    case 'bottom':
      return { left: midX, top: t.top + t.height + PAD + GAP };
    case 'top':
      return { left: midX, top: t.top - PAD - GAP - h };
  }
}

/** Spotlight walkthrough: dims the page, highlights one element per step, explains it. */
export function TourOverlay() {
  const active = useTour((s) => s.active);
  const stepIndex = useTour((s) => s.step);
  const go = useTour((s) => s.go);
  const end = useTour((s) => s.end);
  const tour = active ? TOURS[active] : null;
  const steps: TourStep[] = tour?.steps ?? [];
  const step = steps[stepIndex];
  const last = stepIndex === steps.length - 1;

  const [box, setBox] = useState<Box | null>(null);
  const [view, setView] = useState({ w: 0, h: 0 });
  const [card, setCard] = useState({ w: 340, h: 200 });
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);

  // Follow the target: it may mount late (data loading), move (sidebar animating) or scroll.
  useEffect(() => {
    if (!step) return;
    let scrolled = false;
    const measure = () => {
      const found = findTarget(step.target);
      if (found && !scrolled) {
        scrolled = true;
        found.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      const next = found?.box ?? null;
      setBox((prev) => (sameBox(prev, next) ? prev : next));
      setView((v) =>
        v.w === window.innerWidth && v.h === window.innerHeight
          ? v
          : { w: window.innerWidth, h: window.innerHeight },
      );
    };
    const raf = requestAnimationFrame(measure);
    const timer = window.setInterval(measure, 200);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [step]);

  // The card's real size, so it can be placed without overflowing the window.
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() =>
      setCard((c) =>
        c.w === el.offsetWidth && c.h === el.offsetHeight
          ? c
          : { w: el.offsetWidth, h: el.offsetHeight },
      ),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, [active]);

  useEffect(() => {
    if (!active) return;
    nextRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        end();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (last) end();
        else go(stepIndex + 1);
      } else if (e.key === 'ArrowLeft' && stepIndex > 0) {
        e.preventDefault();
        go(stepIndex - 1);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, stepIndex, last, go, end]);

  if (!tour || !step) return null;

  const narrow = view.w > 0 && view.w < 640;
  const spot = box && step.target ? box : null;
  const pos =
    spot && !narrow && view.w
      ? placeCard(spot, card.w, card.h, step.side ?? 'bottom', view.w, view.h)
      : null;

  return (
    <div className="fixed inset-0 z-[100]" data-tour-overlay>
      {/* Catches clicks so the page underneath stays still while the tour is open. */}
      <div
        className={cn('absolute inset-0', !spot && 'bg-black/55')}
        onClick={() => nextRef.current?.focus()}
        aria-hidden="true"
      />
      {spot && (
        <div
          aria-hidden="true"
          className="ring-primary pointer-events-none absolute rounded-lg ring-2 transition-all duration-200 ease-out"
          style={{
            top: spot.top - PAD,
            left: spot.left - PAD,
            width: spot.width + PAD * 2,
            height: spot.height + PAD * 2,
            boxShadow: '0 0 0 9999px rgb(0 0 0 / 0.55)',
          }}
        />
      )}
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-title"
        aria-describedby="tour-body"
        className={cn(
          'bg-popover text-popover-foreground absolute w-[min(22rem,calc(100vw-24px))] rounded-xl border p-4 shadow-2xl',
          pos
            ? 'transition-[top,left] duration-200 ease-out'
            : narrow && spot
              ? 'inset-x-3 bottom-3 w-auto'
              : 'top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2',
        )}
        style={pos ? { top: pos.top, left: pos.left } : undefined}
      >
        <div className="mb-2 flex items-center gap-2">
          <span className="text-primary text-[11px] font-semibold tracking-wide uppercase">
            {tour.title}
          </span>
          <span className="text-muted-foreground text-[11px]">
            {stepIndex + 1} of {steps.length}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="text-muted-foreground -mr-1.5 ml-auto size-7"
            aria-label="Close tour"
            onClick={end}
          >
            <X className="size-4" />
          </Button>
        </div>
        <h2 id="tour-title" className="text-base font-semibold tracking-tight">
          {step.title}
        </h2>
        <p id="tour-body" className="text-muted-foreground mt-1.5 text-sm leading-relaxed">
          {step.body}
        </p>
        <div className="mt-4 flex items-center gap-2">
          <div className="flex flex-1 gap-1" aria-hidden="true">
            {steps.map((_, i) => (
              <span
                key={i}
                className={cn(
                  'h-1.5 rounded-full transition-all',
                  i === stepIndex ? 'bg-primary w-4' : 'bg-muted-foreground/30 w-1.5',
                )}
              />
            ))}
          </div>
          {stepIndex > 0 && (
            <Button size="sm" variant="ghost" onClick={() => go(stepIndex - 1)}>
              <ArrowLeft /> Back
            </Button>
          )}
          <Button ref={nextRef} size="sm" onClick={() => (last ? end() : go(stepIndex + 1))}>
            {last ? (
              <>
                <Check /> Done
              </>
            ) : (
              <>
                Next <ArrowRight />
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Starts a tour once, the first time this page is seen (never in automated browsers). */
export function useAutoTour(id: TourId, ready = true) {
  useEffect(() => {
    if (!ready || navigator.webdriver) return;
    const timer = window.setTimeout(() => {
      const s = useTour.getState();
      if (useTour.persist.hasHydrated() && !s.active && !s.seen[id]) s.start(id);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [id, ready]);
}

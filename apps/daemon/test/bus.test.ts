import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus';

const note = (title: string) => ({ level: 'info' as const, title });

describe('EventBus', () => {
  it('assigns increasing sequence numbers and notifies listeners', () => {
    const bus = new EventBus();
    const seen: number[] = [];
    bus.subscribe((e) => seen.push(e.seq));
    bus.emit('notification', note('a'));
    bus.emit('notification', note('b'));
    expect(seen).toEqual([1, 2]);
    expect(bus.currentSeq).toBe(2);
  });

  it('validates payloads against shared schemas', () => {
    const bus = new EventBus();
    // @ts-expect-error deliberately wrong payload
    expect(() => bus.emit('notification', { level: 'loud', title: 1 })).toThrow();
    expect(bus.currentSeq).toBe(0);
  });

  it('isolates failing listeners', () => {
    const onListenerError = vi.fn();
    const bus = new EventBus({ onListenerError });
    const good = vi.fn();
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe(good);
    bus.emit('notification', note('x'));
    expect(good).toHaveBeenCalledOnce();
    expect(onListenerError).toHaveBeenCalledOnce();
  });

  describe('when the error reporter itself fails (e.g. a dead logger worker)', () => {
    // Regression test for a real incident: a listener threw, and the configured
    // `onListenerError` (which logged via Pino) also threw because Pino's async transport
    // worker had died — the second, unhandled throw crashed the whole daemon. `emit()` must
    // never be able to propagate either failure.
    it('falls back to console.error instead of letting emit() throw', () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const listenerErr = new Error('original listener failure');
      const reporterErr = new Error('logger worker has exited');
      const bus = new EventBus({
        onListenerError: () => {
          throw reporterErr;
        },
      });
      bus.subscribe(() => {
        throw listenerErr;
      });

      expect(() => bus.emit('notification', note('x'))).not.toThrow();
      expect(consoleError).toHaveBeenCalledWith(
        '[bus] onListenerError itself threw',
        reporterErr,
        'original error:',
        listenerErr,
      );
      consoleError.mockRestore();
    });

    it('recovers after a one-time reporting failure — later events are reported normally', () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      let calls = 0;
      const onListenerError = vi.fn(() => {
        calls++;
        if (calls === 1) throw new Error('logger worker has exited');
      });
      const bus = new EventBus({ onListenerError });
      bus.subscribe(() => {
        throw new Error('boom');
      });

      expect(() => bus.emit('notification', note('first'))).not.toThrow();
      expect(() => bus.emit('notification', note('second'))).not.toThrow();

      expect(onListenerError).toHaveBeenCalledTimes(2);
      // First call's own throw was caught and reported via the console.error fallback; the
      // second call succeeded normally (not a fallback), so console.error was called only once.
      expect(consoleError).toHaveBeenCalledOnce();
      consoleError.mockRestore();
    });

    it('keeps other listeners and subsequent emits fully usable after a reporting failure', () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const bus = new EventBus({
        onListenerError: () => {
          throw new Error('logger worker has exited');
        },
      });
      const good = vi.fn();
      bus.subscribe(() => {
        throw new Error('boom');
      });
      bus.subscribe(good); // subscribed after the throwing listener, in the same emit()

      bus.emit('notification', note('x'));
      expect(good).toHaveBeenCalledOnce();

      // The bus as a whole — sequencing, replay, further emits — keeps working normally.
      bus.emit('notification', note('y'));
      expect(good).toHaveBeenCalledTimes(2);
      expect(bus.currentSeq).toBe(2);
      consoleError.mockRestore();
    });
  });

  it('replays buffered events filtered by topic', () => {
    const bus = new EventBus();
    bus.emit('notification', note('g1'));
    bus.emit('project.deleted', { projectId: 'p1' }, ['global', 'project:p1']);
    bus.emit('project.deleted', { projectId: 'p2' }, ['project:p2']);
    const { events, truncated } = bus.replay(1, new Set(['project:p1', 'project:p2']));
    expect(events.map((e) => e.seq)).toEqual([2, 3]);
    expect(truncated).toBe(false);
  });

  it('reports truncation when the ring buffer evicted needed events', () => {
    const bus = new EventBus({ bufferSize: 3 });
    for (let i = 0; i < 6; i++) bus.emit('notification', note(String(i)));
    const r = bus.replay(1, new Set(['global']));
    expect(r.events.map((e) => e.seq)).toEqual([4, 5, 6]);
    expect(r.truncated).toBe(true);
    expect(bus.replay(3, new Set(['global'])).truncated).toBe(false);
  });
});

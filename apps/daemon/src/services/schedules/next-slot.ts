/**
 * The first local `time` (HH:MM) strictly after `after` that falls on one of `days`
 * (0 = Sunday). Built from calendar fields, so it stays at the same wall-clock time across
 * daylight-saving changes: a time the clock skips moves to just after the gap, and a time
 * that happens twice uses the first one.
 */
export function nextSlot(days: readonly number[], time: string, after: number): number {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const from = new Date(after);
  // Up to 7 days ahead: a weekly schedule whose time has just passed runs a week later.
  for (let i = 0; i <= 7; i++) {
    const slot = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, hour, minute);
    if (days.includes(slot.getDay()) && slot.getTime() > after) return slot.getTime();
  }
  throw new Error('A schedule needs at least one day');
}

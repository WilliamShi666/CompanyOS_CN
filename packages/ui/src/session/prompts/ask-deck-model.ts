import type { SessionAsk } from '@kortix/sdk';

/** Shared composer/deck tray surface classes (kept out of composer.tsx to avoid pulling tiptap into Review). */
export const ASK_DECK_TRAY_CLASS = 'bg-card flex w-full flex-col rounded-2xl border p-1';

/**
 * The kinds a deck card draws. A connector approval stays in the inbox list.
 * A kind this build does not know is left out, never drawn as an empty card.
 */
export const DECK_KINDS: ReadonlySet<SessionAsk['kind']> = new Set(['question', 'permission', 'access', 'grant']);

/** The deck's order: oldest first, skipped asks after the rest. Pure; exported for tests. */
export function deckOrder(
  asks: readonly SessionAsk[],
  skipped: readonly string[],
  hidden: ReadonlySet<string>,
): SessionAsk[] {
  const open = asks.filter((ask) => !hidden.has(ask.id));
  const rank = new Map(skipped.map((id, i) => [id, i]));
  return [...open].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined || rb !== undefined) return (ra ?? -1) - (rb ?? -1);
    return a.asked_at < b.asked_at ? -1 : a.asked_at > b.asked_at ? 1 : 0;
  });
}

// Backends return pages newest first. Timestamps are optional and repeated
// messages can belong to one turn, so neither time nor text is an identity.
export function matchesTurn(turn, id) {
  return (
    !!id &&
    (turn.id === id || turn.items?.some((item) => item.id === id && item.type === 'userMessage'))
  );
}

async function* pages(read, method, args) {
  const seen = new Set();
  let cursor;
  do {
    if (seen.has(cursor)) throw Error('Repeated ' + method + ' cursor. History is incomplete.');
    seen.add(cursor);
    const page = await read(method, { ...args, cursor });
    yield page;
    cursor = page.nextCursor;
  } while (cursor != null && cursor !== '');
}

export async function recentTurns(read, live, count) {
  if (count <= 2) return (live.turns || []).slice(0, count).reverse();
  const turns = new Map();
  for await (const page of pages(read, 'history', { limit: Math.min(50, count) })) {
    for (const turn of page.turns) {
      if (!turns.has(turn.id)) turns.set(turn.id, turn);
      if (turns.size === count) return [...turns.values()].reverse();
    }
  }
  return [...turns.values()].reverse();
}

export async function taskTurn(read, live, id) {
  if (!id) return;
  const current = live.turns?.find((turn) => matchesTurn(turn, id));
  if (current) return current;
  for await (const page of pages(read, 'history', { limit: 10 })) {
    const match = page.turns.find((turn) => matchesTurn(turn, id));
    if (match) return match;
  }
}

// Codex summaries can omit every interjection. Fetch details only on request.
// Keep the summary's prompt/final reply if an older adapter only lists activity.
export async function detailTurn(read, turn) {
  const items = new Map();
  for await (const page of pages(read, 'items', { turnId: turn.id, limit: 100 })) {
    for (const { turnId, item } of page.entries) {
      if (turnId && turnId !== turn.id) continue;
      if (!items.has(item.id)) items.set(item.id, item);
    }
  }
  const missing = turn.items.filter((item) => !items.has(item.id));
  return {
    ...turn,
    items: [
      ...missing.filter((item) => item.type === 'userMessage'),
      ...[...items.values()].reverse(),
      ...missing.filter((item) => item.type !== 'userMessage'),
    ],
  };
}

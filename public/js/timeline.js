export function mergeTurns(history = [], live = []) {
  const rows = new Map();
  for (const t of [...history, ...live]) rows.set(t.id, { ...rows.get(t.id), ...t });
  // APIs return newest first; retain that order, including newly-created live turns.
  const order = [...new Set([...live, ...history].map((t) => t.id))];
  return order.map((id) => rows.get(id)).reverse();
}
export function prependHistory(current = [], page = []) {
  const known = new Set(current.map((t) => t.id));
  return [...current, ...page.filter((t) => !known.has(t.id))];
}
// Live reads carry only the newest turns. Turns that leave them join the
// history read when the session opened, which they are newer than. When the
// two reads share no turn, others may have passed in between: `gap`.
export function keepAgedTurns(history, before = [], live = []) {
  const ids = new Set(live.map((t) => t.id)),
    aged = before.filter((t) => !ids.has(t.id));
  const gap = before.length > 0 && live.length > 0 && aged.length === before.length;
  if (!history || !aged.length) return { history, gap };
  const newer = new Map(aged.map((t) => [t.id, t])),
    known = new Set(history.map((t) => t.id));
  return {
    history: [...aged.filter((t) => !known.has(t.id)), ...history.map((t) => newer.get(t.id) || t)],
    gap,
  };
}

const same = (a, b) => (a || '').trim() === (b || '').trim();
// Backends append attachment lists to a prompt, and task texts are clipped.
const covers = (full, part) => (full || '').trim().startsWith((part || '').trim());
// What a turn shows where. The prompt opens it; messages sent while it ran
// show among its operations, where they were taken in. While it runs, its
// latest message (often a question) is not a result: messages keep their order
// with the operations, those older than the operations shown go above them,
// and the bottom is left for the final answer. `sent` are this turn's web sends.
export function layoutTurn(turn, activity, canItems, sent = []) {
  const prompt = turn.items.find((i) => i.type === 'userMessage');
  const commentary = turn.items.filter(
    (i) => i.type === 'agentMessage' && i.phase === 'commentary',
  );
  // Backends without an items API (Claude) carry their operations in the turn.
  const inline = canItems
    ? []
    : turn.items.filter((i) => i !== prompt && i.type !== 'agentMessage');
  const answers = turn.items.filter((i) => i.type === 'agentMessage' && i.phase !== 'commentary');
  const live = turn.status === 'inProgress' && activity?.entries?.length > 0;
  const streamed = live ? activity.entries.map((e) => e.item) : [];
  const inStream = (i) =>
    streamed.some((s) => s.id === i.id || (s.type === i.type && same(s.text, i.text)));
  // Replies sent from here into this turn, unless the turn already shows them.
  const replies = sent.filter(
    (r) =>
      ![...turn.items, ...streamed].some((i) => i.type === 'userMessage' && covers(i.text, r.text)),
  );
  const compacted = turn.items.some((i) => i.type === 'contextCompaction');
  return {
    prompt,
    compacted,
    commentary,
    inline,
    answers,
    live,
    earlier: live ? answers.filter((i) => !inStream(i)) : [],
    replies,
    // Ids the operations list leaves out because they show above or below it.
    shown: new Set([
      prompt?.id,
      ...turn.items.filter((i) => i.type === 'contextCompaction').map((i) => i.id),
      ...turn.items
        .filter((i) => i.type === 'agentMessage' && !(live && inStream(i)))
        .map((i) => i.id),
    ]),
  };
}

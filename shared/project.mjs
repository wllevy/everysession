// Only public summaries cross the relay; command output is requested on expansion.
export const textOf = (item) =>
  item.text ?? item.content?.map((c) => c.text || '').join('\n') ?? '';
const clip = (value, limit) => String(value ?? '').slice(0, limit);
const jsonText = (value, limit = 2000) =>
  clip(typeof value === 'string' ? value : JSON.stringify(value), limit);
export function threadMeta(t) {
  return {
    id: t.id,
    name: t.name,
    preview: clip(t.preview, 200),
    cwd: t.cwd || '',
    status: {
      type: t.status?.type || 'notLoaded',
      activeFlags: t.status?.activeFlags || [],
      ...(t.status?.derived ? { derived: true } : {}),
    },
    updatedAt: Number(t.updatedAt) || 0,
    model: t.model,
    serviceTier: t.serviceTier,
    serviceTierSource: t.serviceTierSource,
    reasoningEffort: t.reasoningEffort,
    reasoningEffortSource: t.reasoningEffortSource,
    actualReasoningEffort: t.actualReasoningEffort,
    actualReasoningEffortCurrent: t.actualReasoningEffortCurrent,
    desktopOwned: t.desktopOwned || undefined,
    readOnly: t.readOnly || undefined,
    canSteer: t.canSteer,
    managed: t.managed,
    execution: t.execution,
    runningExecution: t.runningExecution,
    archived: t.archived,
    openInTerminal: t.openInTerminal || undefined,
    backgroundTasks: t.backgroundTasks?.length ? t.backgroundTasks.slice(0, 10) : undefined,
    context: t.context || undefined,
  };
}
// The index is persisted in the browser. Keep command arguments, answers,
// options and secret prompts in the detail view only.
export function decisionFields(pending) {
  if (!pending) return {};
  const input = pending.kind === 'input',
    questions = pending.questions || [];
  const secret = pending.isSecret || questions.some((q) => q.isSecret);
  const titleKey = ['pendingCommandApproval', 'pendingFileApproval'].includes(pending.titleKey)
    ? pending.titleKey
    : !input && pending.titleKey === 'awaitingApproval'
      ? 'toolCall'
      : null;
  const label = secret ? '' : input ? questions[0]?.question : pending.title;
  return {
    attention: input ? 'input' : 'approval',
    decision: {
      ...(pending.id != null && { id: String(pending.id) }),
      ...(pending.originClientOnly && { originClientOnly: true }),
      ...(pending.canApprove === false && { declineOnly: true }),
      ...(secret && { secret: true }),
      ...(questions.length && { questionCount: questions.length }),
      ...(titleKey && { titleKey }),
      ...(label && { summary: clip(label, 120).replace(/\s+/g, ' ').trim() }),
    },
  };
}
export function indexRow(t, pending) {
  const meta = threadMeta(t);
  return {
    id: meta.id,
    title: clip(t.name || t.preview?.split('\n')[0] || '未命名会话', 120),
    preview: meta.preview,
    cwd: meta.cwd,
    status: meta.status,
    updatedAt: meta.updatedAt,
    model: meta.model ?? null,
    effort: meta.reasoningEffort ?? null,
    managed: meta.managed ?? null,
    execution: meta.execution ?? null,
    archived: !!meta.archived,
    attention: meta.status.activeFlags.includes('waitingOnUserInput')
      ? 'input'
      : meta.status.activeFlags.includes('waitingOnApproval')
        ? 'approval'
        : null,
    ...(meta.readOnly && { readOnly: true }),
    ...(meta.openInTerminal && { openInTerminal: true }),
    ...decisionFields(pending),
  };
}
export function projectItem(item, details = false) {
  const out = { id: item.id, type: item.type };
  switch (item.type) {
    case 'userMessage':
    case 'agentMessage': {
      const images =
        item.images ||
        (Array.isArray(item.content) ? item.content : [])
          .filter((part) => part.type === 'localImage' && typeof part.path === 'string')
          .map((part) => part.path);
      return {
        ...out,
        text: textOf(item),
        phase: item.phase,
        ...(images.length && { images: images.slice(0, 8) }),
      };
    }
    case 'commandExecution':
      Object.assign(out, {
        command: item.command,
        cwd: item.cwd,
        status: item.status,
        exitCode: item.exitCode,
        durationMs: item.durationMs,
        hasDetails: true,
      });
      if (details)
        Object.assign(out, {
          aggregatedOutput: String(item.aggregatedOutput || '').slice(-4000),
          outputTruncated: (item.aggregatedOutput?.length || 0) > 4000,
        });
      break;
    case 'mcpToolCall':
    case 'dynamicToolCall':
      Object.assign(out, {
        server: item.server,
        tool: item.tool,
        status: item.status,
        hasDetails: true,
      });
      if (details)
        Object.assign(out, { arguments: jsonText(item.arguments), result: jsonText(item.result) });
      break;
    case 'reasoning':
      out.summary = (item.summary || [])
        .map((s) => (typeof s === 'string' ? s : s.text || ''))
        .filter(Boolean);
      break;
    case 'fileChange':
      out.changes = (item.changes || []).map((c) => ({
        path: c.path,
        kind: typeof c.kind === 'string' ? c.kind : c.kind?.type,
      }));
      break;
    case 'webSearch':
      out.query = item.query || item.action?.query;
      break;
    case 'plan':
      out.plan = item.plan || item.steps;
      out.text = item.text;
      break;
    case 'contextCompaction':
      break;
    default:
      out.status = item.status;
  }
  return out;
}
export function projectTurn(t) {
  return {
    id: t.id,
    status: t.status,
    items: (t.items || []).map((i) => projectItem(i)),
    startedAt: t.startedAt,
    completedAt: t.completedAt,
    error: t.error
      ? { message: t.error.message || t.error.error, code: t.error.code, params: t.error.params }
      : undefined,
  };
}
export function projectLive(snapshot) {
  const out = {
    thread: threadMeta(snapshot.thread),
    turns: (snapshot.turns || []).slice(0, 2).map(projectTurn),
  };
  if (snapshot.activity)
    out.activity = {
      turnId: snapshot.activity.turnId,
      entries: snapshot.activity.entries.slice(0, 30).map((e) => ({
        turnId: e.turnId,
        item: projectItem(e.item),
        startedAtMs: e.startedAtMs,
        completedAtMs: e.completedAtMs,
      })),
      error: snapshot.activity.error,
      code: snapshot.activity.code,
      params: snapshot.activity.params,
      limited: snapshot.activity.entries.length >= 30,
    };
  if (snapshot.permissionNotice) out.permissionNotice = snapshot.permissionNotice;
  if (snapshot.pendingAction) out.pendingAction = snapshot.pendingAction;
  return out;
}

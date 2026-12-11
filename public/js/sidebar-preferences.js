export const sidebarDefaults = { devices: [], agents: [], agentDisplay: 'icons' };
export const sidebarPreferenceKey = 'everysession.sidebar-shortcuts';

function preferencesFor(entries) {
  if (!Array.isArray(entries)) return [];
  return [
    ...new Map(
      entries
        .filter((x) => typeof x?.id === 'string' && x.id)
        .map(({ id, pinned, ordered }) => [
          id,
          { id, pinned: pinned !== false, ...(ordered === false && { ordered }) },
        ]),
    ).values(),
  ];
}

function normalize(pref) {
  return {
    devices: preferencesFor(pref?.devices),
    agents: preferencesFor(pref?.agents),
    agentDisplay: pref?.agentDisplay === 'labels' ? 'labels' : sidebarDefaults.agentDisplay,
  };
}

export function readSidebarPreferences(storage) {
  try {
    return normalize(JSON.parse(storage.getItem(sidebarPreferenceKey)));
  } catch {
    return normalize(null);
  }
}

export function writeSidebarPreferences(storage, value) {
  const pref = normalize(value);
  try {
    storage.setItem(sidebarPreferenceKey, JSON.stringify(pref));
  } catch {}
  return pref;
}

export function orderShortcuts(items, preferences, key = 'id') {
  const remaining = new Map(items.map((item) => [item[key], item]));
  const visibility = new Map(preferences.map(({ id, pinned }) => [id, pinned]));
  const ordered = [];
  for (const { id, pinned, ordered: position } of preferences) {
    if (position === false || !remaining.has(id)) continue;
    ordered.push({ ...remaining.get(id), pinned });
    remaining.delete(id);
  }
  return [
    ...ordered,
    ...Array.from(remaining.values(), (item) => ({
      ...item,
      pinned: visibility.get(item[key]) ?? true,
    })),
  ];
}

// Pinned items can scroll on either viewport. The menu also exposes anything
// not fully visible, so users can jump straight to an off-screen item.
export function shortcutOverflow({ widths, scrollLeft, space, menuWidth, unpinned }) {
  const visibleWithoutMenu = widths.every(({ end }) => end <= space + 1);
  if (visibleWithoutMenu && !unpinned.length) return [];
  const end = scrollLeft + space - menuWidth;
  return [
    ...widths
      .filter((item) => item.start < scrollLeft - 1 || item.end > end + 1)
      .map(({ id }) => id),
    ...unpinned,
  ];
}

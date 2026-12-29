const STORAGE_KEY = "agentbox.pi.open-tabs.v1";
const MAX_IDS = 100;
const MAX_ID_LENGTH = 512;

function sanitizeTabs(ids, selected) {
  const sanitized = [];
  const seen = new Set();
  if (Array.isArray(ids)) {
    for (const id of ids) {
      if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID_LENGTH || seen.has(id)) continue;
      seen.add(id);
      sanitized.push(id);
      if (sanitized.length === MAX_IDS) break;
    }
  }
  return {
    ids: sanitized,
    selected: typeof selected === "string" && seen.has(selected) ? selected : null,
  };
}

/** Read tab metadata only; unavailable or malformed storage is an empty workspace. */
export function readTabs(storage) {
  try {
    const value = JSON.parse(storage.getItem(STORAGE_KEY));
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !Array.isArray(value.ids) || !(value.selected === null || typeof value.selected === "string")) {
      return { ids: [], selected: null };
    }
    return sanitizeTabs(value.ids, value.selected);
  } catch {
    return { ids: [], selected: null };
  }
}

// Only follow supervisor-declared restarts, never infer a replacement from a
// title or an unrelated manual resume. Live tabs can also check native identity.
export function restartedTabs(sessions, previous = []) {
  const prior = new Map(previous.map(session => [session.id, session]));
  const replacements = new Map();
  for (const session of sessions) {
    if (!session.restoredFrom || session.status !== "running") continue;
    const old = prior.get(session.restoredFrom);
    if (old && (old.profile !== session.profile || old.nativeSessionId !== session.nativeSessionId)) continue;
    replacements.set(session.restoredFrom, session.id);
  }
  return replacements;
}

/** Persist only sanitized IDs and selection. Returns whether the write succeeded. */
export function saveTabs(storage, ids, selected) {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(sanitizeTabs(ids, selected)));
    return true;
  } catch {
    return false;
  }
}

/** Remove persisted tab metadata. Returns whether removal succeeded. */
export function clearTabs(storage) {
  try {
    storage.removeItem(STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

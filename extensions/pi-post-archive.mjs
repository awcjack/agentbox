import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

// The standalone CLI and local extension can both see broker records. A child
// with no history file still inherits its root's archive. Unknown state fails
// closed until the session registers again with a trustworthy location.
function archived(dir, id) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,512}$/.test(id)) return true;
  try {
    lstatSync(join(dir, `.archived-${id.toLowerCase()}`));
    return true;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}

export function isArchived(record) {
  if (record.brokerVersion === 1) {
    const dir = record.archiveDir;
    return typeof dir !== "string" || !isAbsolute(dir)
      || archived(dir, record.sessionId) || archived(dir, record.rootSessionId);
  }
  if (record.sessionFile === null) return false; // Explicitly ephemeral.
  return typeof record.sessionFile !== "string" || !isAbsolute(record.sessionFile)
    || archived(dirname(record.sessionFile), record.sessionId);
}

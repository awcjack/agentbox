import { ApiError, retryCatalogRead, createTransport, eventCursor, messageKey, messageText, messageEntry, updatePartial, visibleMessages } from "./transport.mjs";
import { copyText, element, imageSource, renderMarkdown } from "./markdown.mjs";
import { renderSubagents } from "./subagents.mjs";
import { mountSubagentViewer } from "./subagent-viewer.mjs";
import { compareArchivedSessions, recentIdentity, resolveRecentEntries, initSidebarResize, sessionActivitySymbol, sessionFolderKey, normalizeFolder, readSessionFolders, saveSessionFolders, readPinnedFolders, savePinnedFolders, pinnedFoldersForProfile, initSessionDragDrop, folderOpenKey, isFolderOpen, partitionFolderEntries, partitionProjectEntries } from "./sidebar.mjs";
import { attentionTitle, createAttentionTracker } from "./attention.mjs";
import { canGroupActions, toolPreview, toolState } from "./tool-display.mjs";
import { retryState, retryLabel } from "./retry-state.mjs";
import { accumulateChange, changesFromTool, createChangeAccumulator, formatDiffCount, summarizeFileChanges } from "./file-changes.mjs";
import { findFilePreview, isMarkdownPath, pathBreadcrumb } from "./context-pane.mjs";
import { archiveCommand, bangCommand, compactCommand, turnActivity, downloadCommand, commandQuery, commandSuggestions, fastModeControl } from "./commands.mjs";
import { thinkingLevels, thinkingModelKey } from "./thinking.mjs";
import { mountResources } from "./resources.mjs";
import { mountSessionUsage } from "./session-usage.mjs";
import { mountContextWindow } from "./context-window.mjs";
import { readAttachments, attachmentMessage, uploadAttachments, initComposerFileDrop } from "./attachments.mjs";
import { sessionTitle } from "./session-title.mjs";
import { modelKey, readHiddenModels, saveHiddenModels, visibleModels } from "./model-visibility.mjs";
import { STORAGE_KEY, isRememberableToken, readRememberedToken, saveRememberedToken, clearRememberedToken } from "./auth-storage.mjs";
import { readTabs, saveTabs, clearTabs, restartedTabs } from "./tab-storage.mjs";
import { isConnectionInterruption, waitForReconnect } from "./connection.mjs";
import { transcriptCursor, invalidateTranscript, applyTranscriptEvent } from "./transcript-cache.mjs";
import { mountBrowserPanel } from "./browser-panel.mjs";
import { mountBrowserIdleSettings } from "./browser-idle-settings.mjs";
import { mountProjectMcp } from "./project-mcp.mjs";
import { fetchDownload, saveDownload } from "./downloads.mjs";
import { createFilePreview, isMediaPreviewPath } from "./file-preview.mjs";
import { initContextResize } from "./context-resize.mjs";
import { canNavigatePromptHistory, createPromptHistory } from "./prompt-history.mjs";

let preferenceStorage;
try { preferenceStorage = window.localStorage; } catch { /* Browser storage may be blocked. */ }
let tabStorage;
try { tabStorage = window.sessionStorage; } catch { /* Browser storage may be blocked. */ }
let pendingTabs = readTabs(tabStorage);
const hiddenModels = readHiddenModels(preferenceStorage);
const sessionFolders = new Map();
const legacyFolders = readSessionFolders(preferenceStorage);
let pinnedFolders = readPinnedFolders(preferenceStorage);
// One-time cleanup: Projects are profiles now, so drop leftover browser folder
// pins/assignments that still recreate empty sidebar folders after migration.
const clearFoldersKey = "agentbox.pi.clear-folder-structure.v1";
try {
  if (preferenceStorage?.getItem(clearFoldersKey) !== "done") {
    preferenceStorage.removeItem("agentbox.pi.pinned-folders.v1");
    preferenceStorage.removeItem("agentbox.pi.session-folders.v1");
    preferenceStorage.setItem(clearFoldersKey, "done");
    pinnedFolders = [];
    legacyFolders.clear();
  }
} catch { /* Browser storage may be blocked. */ }
const folderProfiles = new Set(), movingFolders = new Set(), deletingFolders = new Set();
let folderPoll = null, folderVersion = 0, foldersLoading = false;
let folderDeleteTarget = null;
const profileRoots = new Map();
const folderOpen = new Map();
const CREATE_FOLDER_OPTION = "__create__";
const rowSources = new Map();
const renaming = new Set();

initSidebarResize();
const paneResize = initContextResize();

const $ = (id) => document.getElementById(id);
// Upgrade the HTML `open` fallback to a modal as early as possible so a later
// boot failure cannot leave the workspace stuck with no login UI.
try {
  const loginDialog = $("login-dialog");
  if (loginDialog?.open) loginDialog.close();
  loginDialog?.showModal();
} catch { /* Dialog may be unavailable during tests or unsupported hosts. */ }
const hideProfileKey = "agentbox.pi.hide-profile.v1";
const recentsKey = "agentbox.pi.recents.v1";
let hideProfile = false;
let recentSessions = [];
try { hideProfile = preferenceStorage?.getItem(hideProfileKey) === "true"; } catch { /* Use the default. */ }
try {
  const raw = preferenceStorage?.getItem(recentsKey);
  const parsed = raw ? JSON.parse(raw) : [];
  if (Array.isArray(parsed)) {
    recentSessions = parsed.map(recentIdentity).filter(Boolean).slice(0, 12);
    const sanitized = JSON.stringify(recentSessions);
    if (raw !== sanitized) preferenceStorage.setItem(recentsKey, sanitized);
  }
} catch { /* Keep usable in-memory identifiers if storage is unavailable. */ }
$("profile-section").hidden = hideProfile;
$("hide-profile-section").checked = hideProfile;
const api = createTransport(() => token);
let token = "", auth = new AbortController(), epoch = 0, selection = 0, listVersion = 0;
let tabsSignature = "";
let openTabs = [], newTargetProfile = null;
const projectMcp = mountProjectMcp($, {
  request: api.request,
  onUnauthorized: report,
  restoreFocus(trigger) {
    // A sidebar refresh can replace the button while the dialog is open.
    const button = trigger.isConnected ? trigger
      : $("sessions").querySelector(`[data-folder-key="${CSS.escape(trigger.dataset.folderKey)}"]`);
    button?.focus({ preventScroll: true });
  },
});
let current = null, sessions = [], profiles = [], history = [], readOnly = false, createDenied = false, createBusy = false;
let endTarget = null, deleteDenied = false, purgeDenied = false;
const historyCursors = new Map();
let conversationTarget = null, settingsTarget = null;
let browserPanel = null, browserBinding = null;
// Recently used panes stay detached and paused until their conversation returns.
const parkedBrowserPanes = new Map();
const MAX_PARKED_BROWSER_PANES = 4;
let subagentViewer = null;
let filePreview = null, previewBinding = null, contextRevision = 0, contextText = null;
const records = new Map();
const baseTitle = document.title;
const attention = createAttentionTracker();
// Ending a runtime must not immediately resurrect its saved history as a row.
// History stays on disk and becomes visible again after logging in/reloading.
const endedHistory = new Set();
let sessionPoll = null;
const dialogMethods = new Set(["confirm", "select", "input", "editor"]);
const conversation = $("conversation");
let followBottom = true, renderPending = false;
let commandItems = [], commandIndex = 0, commandKey = "", dismissedCommands = null;
const composeArea = document.querySelector(".compose-area");
const phoneLayout = window.matchMedia("(max-width: 720px)");
const messagePlaceholder = () => phoneLayout.matches ? "Message Pi · / commands" : "Ask anything, type / for commands, or ! for shell...";
let promptExpanded = false;
function setComposerCompact(compact) {
  composeArea.classList.toggle("compact", compact);
  updatePromptExpansion();
  if (compact) hideCommandSuggestions();
}
function updatePromptExpansion() {
  const expanded = promptExpanded && !composeArea.classList.contains("compact");
  composeArea.classList.toggle("expanded", expanded);
  $("expand-prompt").setAttribute("aria-expanded", String(expanded));
  $("expand-prompt").setAttribute("aria-label", expanded ? "Collapse message box" : "Expand message box");
  $("expand-prompt").title = expanded ? "Collapse message box" : "Expand message box";
  $("expand-prompt").textContent = expanded ? "⤡" : "⤢";
}
$("expand-prompt").addEventListener("click", () => {
  promptExpanded = !composeArea.classList.contains("expanded");
  setComposerCompact(false);
  $("prompt").focus();
});
// Keep the jump control above the composer at every size, including approvals.
new ResizeObserver(() => {
  document.querySelector(".main").style.setProperty("--compose-height", `${composeArea.offsetHeight}px`);
}).observe(composeArea);

function record(id) {
  if (!records.has(id)) records.set(id, { draft: { text: "", images: [], version: 0 }, messages: [], messagesNativeId: null, models: [], uiDrafts: new Map(), forbidden: new Set(), sending: false, notice: null });
  return records.get(id);
}
function active(ctx) { return current === ctx && !ctx.controller.signal.aborted && Boolean(token); }
function path(ctx, suffix = "") { return `/v1/sessions/${encodeURIComponent(ctx.id)}${suffix}`; }
async function rpc(ctx, command, write = false, nativeId = ctx.state.sessionId || ctx.meta.nativeSessionId) {
  const value = await api.request(path(ctx, "/rpc"), { body: command, nativeSessionId: write ? nativeId : undefined, signal: write ? auth.signal : ctx.controller.signal });
  return value.data;
}
function showNotice(message, error = false) {
  $("notice-text").textContent = message;
  $("notice").classList.toggle("error", error);
  $("notice").hidden = !message;
}
function report(error, ctx, { write = false, command, ambiguous = false } = {}) {
  if (ctx && !active(ctx)) return;
  if (error.status === 401) { logout("Your access token was rejected. Log in again to reconnect."); return; }
  if (write && error.code === "insufficient_scope") readOnly = true;
  if (ctx && error.code === "command_forbidden" && command) ctx.record.forbidden.add(command);
  if (ctx && error.code === "conversation_stale") { ctx.ready = false; ctx.reset = true; ctx.streamController?.abort(); requestRefresh(ctx); }
  const uncertain = ambiguous && (!error.status || error.status >= 500);
  const message = `${error.message || "Something went wrong."}${uncertain ? " It may already have been accepted. Nothing was retried; check the conversation and queue before sending again." : ""}${readOnly && write ? " This token is read-only; writing controls are disabled." : ""}`;
  if (ctx) ctx.record.notice = { message, error: true };
  showNotice(message, true);
  updateControls();
}
function setNetwork(status, label) {
  $("connection-dot").className = `connection-dot ${status}`;
  $("connection-label").textContent = label;
}
function canWrite(ctx, command = "prompt") {
  return Boolean(ctx && active(ctx) && ctx.ready && ctx.online && ctx.meta?.status === "running" && !ctx.record.ending && !ctx.record.conversationBusy && !ctx.replacing && !ctx.meta.conversationReplacing && !readOnly && (!ctx.record.settingsBusy || command === "ui") && !ctx.record.forbidden.has(command));
}
function isCompacting(ctx) {
  return Boolean(ctx?.state.isCompacting || ctx?.meta.compacting || ctx?.record.compactionSending);
}
function canCompact(ctx) {
  return canWrite(ctx, "compact") && ctx.meta.compactAllowed === true && !ctx.meta.promptPending && !isCompacting(ctx)
    && !ctx.state.isStreaming && !ctx.bash?.running && !ctx.state.pendingMessageCount && !ctx.meta.pendingUi?.length;
}
function canChangeConversation(ctx, { allowStreaming = false, command = "prompt" } = {}) {
  return canWrite(ctx, command) && !ctx.meta.promptPending && !isCompacting(ctx)
    && (allowStreaming || (!ctx.state.isStreaming && !ctx.state.pendingMessageCount))
    && !ctx.meta.pendingUi?.length && !ctx.record.sending && !ctx.record.readingImages && !ctx.record.autoModeBusy && !ctx.modelBusy && !ctx.thinkingBusy;
}
function canExportConversation(ctx) {
  return Boolean(ctx && active(ctx) && ctx.ready && ctx.online && ctx.meta?.status === "running"
    && !ctx.record.ending && !ctx.record.conversationBusy && !ctx.record.settingsBusy
    && !ctx.replacing && !ctx.meta.conversationReplacing && !ctx.state.isStreaming
    && !isCompacting(ctx) && !ctx.meta.promptPending && !ctx.state.pendingMessageCount && !ctx.meta.pendingUi?.length
    && !ctx.record.sending && !ctx.record.autoModeBusy && !ctx.modelBusy && !ctx.thinkingBusy);
}
function browserPaneEligible(ctx) {
  return Boolean(ctx && active(ctx) && ctx.meta?.status === "running"
    && ctx.meta.nativeSessionId && !ctx.record.ending && !ctx.record.conversationBusy
    && !ctx.replacing && !ctx.meta.conversationReplacing);
}
function browserViewAvailable(ctx) {
  return browserPaneEligible(ctx) && ctx.ready && ctx.online;
}
function syncBrowserPane(ctx) {
  if (!browserPanel) return;
  if (browserBinding.ctx !== ctx || browserBinding.nativeId !== ctx?.meta.nativeSessionId || !browserPaneEligible(ctx)) {
    closeContextPane();
  } else if (browserViewAvailable(ctx)) {
    browserBinding.waiting = false;
    const visible = !document.hidden;
    if (browserBinding.visible !== visible) {
      browserBinding.visible = visible;
      if (visible) browserPanel.setVisible(true);
      else browserPanel.suspend();
    }
  } else if (!browserBinding.waiting) {
    closeContextPane();
  }
}
function canDownloadFile(ctx) {
  return canWrite(ctx, "prompt") && Boolean(ctx.meta.nativeSessionId);
}
const resources = mountResources({ $, api, path, active, report, showNotice,
  readOnly: () => readOnly, authSignal: () => auth.signal,
});
const renderSessionUsage = mountSessionUsage({ $, api, active, report, requestRefresh });
const renderContextWindow = mountContextWindow({ $,
  canEdit: (ctx) => canChangeConversation(ctx, { command: "set_context_window" }) && !ctx.bash?.running,
  async save(ctx, nativeId, command) {
    ctx.record.settingsBusy = true;
    updateControls();
    try {
      await rpc(ctx, command, true, nativeId);
    } catch (error) {
      report(error, ctx, { write: true, command: command.type, ambiguous: true });
    } finally {
      ctx.record.settingsBusy = false;
      if (current?.record === ctx.record) { updateControls(); requestRefresh(current); }
    }
  },
});
function updateControls() {
  const ctx = current;
  resources.sync(ctx);
  $("open-file").disabled = !canDownloadFile(ctx) || Boolean(ctx?.record.downloading);
  if (previewBinding && (previewBinding.ctx !== ctx || previewBinding.nativeId !== ctx?.meta.nativeSessionId || !canDownloadFile(ctx))) closeContextPane();
  $("open-browser").disabled = !browserViewAvailable(ctx);
  syncBrowserPane(ctx);
  if (ctx?.restorePane) restoreContextPane(ctx);
  $("export-conversation").disabled = !canExportConversation(ctx);
  $("export-conversation").textContent = ctx?.record.exporting ? "Exporting..." : "Export JSON";
  $("settings").disabled = !token;
  if ($("settings-dialog").open && settingsTarget) {
    if (settingsTarget?.ctx !== ctx || settingsTarget?.nativeId !== ctx?.meta.nativeSessionId || !canWrite(ctx)) {
      settingsTarget = null;
      $("conversation-settings").hidden = $("model-visibility-settings").hidden = true;
    } else {
      const supported = ctx.commands?.some((command) => command.name === "agentbox-defaults");
      const disabled = !supported || !canChangeConversation(ctx) || ctx.record.settingsBusy;
      for (const id of ["save-defaults", "default-model", "default-thinking", "default-auto"]) $(id).disabled = disabled;
      $("save-defaults").disabled ||= !validDefaultSettings(ctx);
      const subagentsSupported = ctx.commands?.some((command) => command.name === "agentbox-subagents");
      for (const id of ["subagent-cap", "save-subagent-cap", "reset-subagent-cap", "show-subagent-cap"]) $(id).disabled = !subagentsSupported || !canChangeConversation(ctx) || ctx.record.settingsBusy;
      $("subagent-help").textContent = ctx.commandLoading ? "Checking command support..." : subagentsSupported ? "Status and results appear in session notifications. No chat draft or attachments are sent." : ctx.commandError || "This Pi process does not register /agentbox-subagents. Start a new session with the updated extension. Nothing will be sent to the model.";
      $("settings-help").textContent = ctx.commandLoading ? "Checking command support..." : supported ? "" : "Defaults unavailable. Start a new session with the updated extension.";
    }
  }
  const streaming = Boolean(ctx?.state.isStreaming);
  const draft = ctx?.record.draft;
  const answering = Boolean(ctx?.meta?.pendingUi?.some((request) => dialogMethods.has(request.method)));
  main.classList.toggle("no-session", !ctx);
  $("composer").hidden = answering;
  document.querySelector(".activity").hidden = answering;
  document.querySelector(".composer-foot").hidden = answering;
  $("new-session").disabled = !token || !profiles.length || createDenied || createBusy;
  $("refresh-sessions").disabled = !token;
  $("new-folder-button").disabled = !token || readOnly;
  $("profile-filter").disabled = !token || !profiles.length;
  $("logout").disabled = !token;
  $("end-session").disabled = !ctx || !token || deleteDenied || ctx.record.ending;
  $("end-session").textContent = ctx?.record.ending ? "Ending..." : "End & archive";
  const fastMode = ctx?.meta?.fastMode;
  const fastSupported = fastMode?.available === true;
  const fastControl = fastModeControl(fastMode, { supported: fastSupported, writable: canChangeConversation(ctx, { allowStreaming: true }), refreshing: Boolean(ctx?.fastModeRefresh) });
  $("fast-mode").disabled = fastControl.disabled;
  $("fast-mode").setAttribute("aria-pressed", String(fastControl.pressed));
  $("fast-mode").textContent = fastControl.text;
  $("fast-mode-help").textContent = fastControl.help;
  $("fast-mode").title = `${fastControl.help} Opt-in priority service may incur extra cost.`;
  const autoMode = ctx?.meta?.autoMode;
  $("auto-mode").disabled = !canWrite(ctx) || !autoMode?.available || ctx.record.autoModeBusy;
  $("auto-mode").setAttribute("aria-pressed", String(autoMode?.enabled === true));
  $("auto-mode").textContent = ctx?.record.autoModeBusy || (ctx && !ctx.ready) ? "Auto: ..." : ctx && !autoMode ? "Auto: unknown" : autoMode?.enabled ? "Auto: on" : autoMode?.review ? "Auto: review" : "Auto: off";
  $("auto-mode").title = ctx && !autoMode ? "This Pi session has not reported auto-mode support. Deploy the updated runtime and policy extension, then start a new Pi session; the current mode cannot be confirmed." : !autoMode?.available ? "Auto mode is unavailable in this session's policy." : autoMode.enabled ? "Auto-approve eligible calls. Anything it cannot approve asks you; explicit rules and safety guards still apply. This session's choice is retained on restart/resume." : autoMode.review ? "Review mode checks default asks and may request human approval. Click to switch to Auto, or use /auto off to disable Review." : "Auto mode is off. Normal permission rules apply. Click to enable for this session and retain its choice on restart/resume.";
  $("prompt").disabled = !ctx || readOnly;
  const shellDraft = bangCommand(draft?.text?.trim() || "");
  const shellMode = Boolean(shellDraft);
  $("composer").classList.toggle("shell-mode", shellMode);
  $("shell-prompt").hidden = !shellMode;
  $("shell-badge").hidden = !shellMode;
  $("shell-badge").textContent = shellDraft?.excludeFromContext ? "Shell · hidden" : "Shell";
  $("shell-badge").title = shellDraft?.excludeFromContext
    ? "!! runs the command and excludes its output from the next model context."
    : "! runs the command through Pi bash and includes output in the next model context.";
  $("attach").hidden = shellMode;
  $("model").hidden = shellMode;
  $("thinking-level").hidden = shellMode;
  renderContextWindow(ctx, shellMode);
  renderSessionUsage(ctx, shellMode);
  $("prompt").placeholder = shellMode
    ? (shellDraft.excludeFromContext ? "!!command — run shell, hide output from the model" : "!command — run shell immediately")
    : messagePlaceholder();
  $("composer-foot-left").innerHTML = shellMode
    ? "<kbd>Enter</kbd> run <span class=\"foot-divider\">/</span> <kbd>Shift Enter</kbd> new line <span class=\"foot-divider\">/</span> <kbd>Esc</kbd> clear !"
    : "<kbd>Enter</kbd> send <span class=\"foot-divider\">/</span> <kbd>Shift Enter</kbd> new line <span class=\"foot-divider\">/</span> <kbd>↑↓</kbd> history <span class=\"foot-divider\">/</span> <kbd>/</kbd> commands";
  $("attach").disabled = !ctx || readOnly || ctx.record.sending;
  const bashRunning = Boolean(ctx?.bash?.running);
  const downloadDraft = Boolean(downloadCommand(draft?.text?.trim()));
  const compactDraft = Boolean(compactCommand(draft?.text?.trim()));
  const compacting = isCompacting(ctx);
  const working = Boolean(streaming || bashRunning || compacting || ctx?.meta.promptPending);
  syncBashElapsedTimer(ctx);
  $("send").disabled = !canWrite(ctx, compactDraft ? "compact" : "prompt") || compacting || ctx.meta.promptPending || ctx.record.sending || ctx.record.readingImages || ctx.modelBusy || ctx.thinkingBusy || (downloadDraft && ctx.record.downloading) || !(draft.text.trim() || draft.images.length);
  $("send").firstChild.textContent = ctx?.record.sending
    ? (ctx.record.compactionSending ? "Compacting " : bashRunning ? "Running " : "Sending ")
    : compactDraft ? "Compact " : downloadDraft ? (ctx?.record.downloading ? "Downloading " : "Download ")
    : shellMode ? (streaming ? "Queue " : "Run ")
    : streaming ? "Queue " : "Send ";
  $("send-mode").hidden = !streaming || bashRunning || downloadDraft || compactDraft || compacting;
  $("send-mode").disabled = !canWrite(ctx);
  $("stop").hidden = !streaming && !bashRunning && !ctx?.state.isCompacting;
  $("stop").disabled = bashRunning
    ? !canWrite(ctx, "abort_bash") || ctx?.stopping
    : !canWrite(ctx, "abort") || ctx?.stopping;
  $("stop").textContent = ctx?.stopping ? "Stopping..." : "Stop";
  $("model").disabled = !canWrite(ctx, "set_model") || streaming || compacting || bashRunning || ctx?.modelBusy || ctx?.thinkingBusy || !ctx?.record.models.length;
  renderThinking(ctx);
  $("session-title").textContent = ctx ? displayTitle(ctx.meta) : "Pi coding workspace";
  $("session-subtitle").textContent = ctx ? `${ctx.meta?.profile || "workspace"} / ${ctx.meta?.cwd || ctx.state.sessionId || ctx.id}` : "Code, tools, and persistent conversations.";
  $("session-status").textContent = !ctx ? "WORKSPACE" : !ctx.ready ? "SYNCING" : readOnly ? "READ ONLY" : ctx.meta?.status !== "running" ? (ctx.meta?.status || "OFFLINE").toUpperCase() : !ctx.online ? "OFFLINE" : working ? "WORKING" : ctx.meta.truncated ? "INCOMPLETE" : "READY";
  $("session-status").classList.toggle("working", working);
  const bashLabel = bashRunning
    ? (() => {
      const prefix = ctx.bash.excludeFromContext ? "!!" : "!";
      const command = ctx.bash.command || "";
      const short = command.length > 48 ? `${command.slice(0, 45)}…` : command;
      return `Running ${prefix}${short}`;
    })()
    : "";
  const compactionDetail = ctx?.meta.compactRpc;
  $("activity-text").title = !compacting && ctx?.meta.lastCompaction === "failed" && compactionDetail?.status === "failed" ? compactionDetail.error || "" : "";
  $("activity-text").textContent = !ctx ? "Choose a session to start" : readOnly ? "Read-only access" : ctx.meta?.status !== "running" ? "This process has ended. Resume from history to continue." : !ctx.online ? (ctx.meta.activity === "starting" ? "Starting Pi and initializing extensions. Your draft stays here." : "Synchronizing safely. Your draft stays here.") : ctx.stopping ? "Waiting for the agent to stop..." : turnActivity({
    compacting, promptPending: ctx.meta.promptPending, bashLabel, streaming, truncated: ctx.meta.truncated,
    uncertain: ctx.record.compactionRequest, outcome: ctx.meta.lastCompaction,
  });
  document.querySelector(".activity").classList.toggle("busy", working && ctx?.online);
  const pending = ctx?.state.pendingMessageCount || 0;
  $("queue-count").textContent = pending ? `${pending} queued` : "";
  $("welcome-foot").textContent = !token ? "Connect to your runtime to get started." : ctx ? "Your session is ready. Make the first move." : "Create a new session or pick up where you left off.";
  for (const button of document.querySelectorAll(".starter")) button.disabled = readOnly || (!ctx && (!profiles.length || createDenied));
  for (const input of $("approvals").querySelectorAll("input, textarea, select, button")) {
    const card = input.closest(".approval");
    input.disabled = !canWrite(ctx, "ui") || card.dataset.busy === "true";
  }
  for (const button of $("messages").querySelectorAll("[data-conversation-action]")) button.disabled = !canChangeConversation(ctx);
  renderCommandSuggestions();
}

function hideCommandSuggestions() {
  $("command-suggestions").hidden = true;
  $("prompt").setAttribute("aria-expanded", "false");
  $("prompt").removeAttribute("aria-activedescendant");
  commandItems = [];
}
async function loadCommands(ctx) {
  ctx.commandLoading = true;
  const nativeId = ctx.meta.nativeSessionId;
  try {
    const data = await rpc(ctx, { type: "get_commands" });
    if (active(ctx) && ctx.meta.nativeSessionId === nativeId) ctx.commands = data?.commands || [];
  } catch (error) {
    if (!active(ctx) || ctx.meta.nativeSessionId !== nativeId) return;
    if (error.status === 401) { report(error, ctx); return; }
    ctx.commands = [];
    ctx.commandError = error.code === "command_forbidden" || error.status === 403
      ? "Command suggestions are unavailable: this profile/token must allow get_commands."
      : "Could not load commands. Use Refresh to try again.";
  } finally {
    ctx.commandLoading = false;
    if (active(ctx)) updateControls();
  }
}
function renderCommandSuggestions() {
  const ctx = current, input = $("prompt"), root = $("command-suggestions");
  const key = `${ctx?.id}:${input.value}`;
  const compactAllowed = canWrite(ctx, "compact") && ctx.meta.compactAllowed === true;
  if ((!canWrite(ctx) && !compactAllowed) || $("composer").hidden || document.activeElement !== input
    || commandQuery(input.value, input.selectionStart, input.selectionEnd) === null || dismissedCommands === key) {
    hideCommandSuggestions(); return;
  }
  if (canWrite(ctx) && ctx.commands === undefined && !ctx.commandLoading) loadCommands(ctx);
  commandItems = commandSuggestions(input.value, canWrite(ctx) ? ctx.commands : [], { compactAllowed });
  if (key !== commandKey) commandIndex = 0;
  commandKey = key;
  commandIndex = Math.max(0, Math.min(commandIndex, commandItems.length - 1));
  root.replaceChildren(); root.hidden = false; input.setAttribute("aria-expanded", "true");
  input.removeAttribute("aria-activedescendant");
  if (!commandItems.length) {
    root.append(element("div", "command-empty", ctx.commandLoading ? "Loading commands..." : ctx.commandError || "No matching commands in this Pi session."));
    return;
  }
  commandItems.forEach((command, index) => {
    const button = element("button", "command-option");
    button.type = "button"; button.id = `command-option-${index}`; button.tabIndex = -1;
    button.setAttribute("role", "option"); button.setAttribute("aria-selected", String(index === commandIndex));
    button.append(element("strong", "", `/${command.name}`), element("span", "", command.description));
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("click", () => chooseCommand(index)); root.append(button);
  });
  input.setAttribute("aria-activedescendant", `command-option-${commandIndex}`);
}
function chooseCommand(index) {
  const ctx = current, command = commandItems[index];
  if (!command || !canWrite(ctx, command.name === "compact" ? "compact" : "prompt")) return;
  ctx.record.promptRecall?.history.resetNavigation();
  ctx.record.draft.text = `/${command.name} `; ctx.record.draft.version++;
  dismissedCommands = null; restoreDraft(); $("prompt").focus();
  $("prompt").setSelectionRange($("prompt").value.length, $("prompt").value.length);
  renderCommandSuggestions();
}
function commandKeydown(event) {
  if (event.isComposing || event.keyCode === 229 || $("command-suggestions").hidden) return false;
  const input = $("prompt");
  if (commandQuery(input.value, input.selectionStart, input.selectionEnd) === null) { hideCommandSuggestions(); return false; }
  if (event.key === "Escape") {
    dismissedCommands = commandKey; hideCommandSuggestions(); event.preventDefault(); event.stopPropagation(); return true;
  }
  if (commandItems.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
    event.preventDefault();
    commandIndex = (commandIndex + (event.key === "ArrowDown" ? 1 : commandItems.length - 1)) % commandItems.length;
    renderCommandSuggestions(); $(`command-option-${commandIndex}`)?.scrollIntoView({ block: "nearest" }); return true;
  }
  if (commandItems.length && ["Enter", "Tab"].includes(event.key) && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    event.preventDefault(); chooseCommand(commandIndex); return true;
  }
  return false;
}

const compactHeader = window.matchMedia("(max-width: 1000px)");
const sidebar = $("sidebar");
const main = document.querySelector(".main");
const actionsToggle = $("actions-toggle");
const sessionTools = $("session-tools");
const contextPane = $("context-pane");
let contextReturnFocus;

function syncWorkspaceInert() {
  const drawerOpen = sidebar.classList.contains("open");
  main.inert = drawerOpen || (compactHeader.matches && !contextPane.hidden);
  contextPane.inert = drawerOpen;
}

function sessionActions(open, { restoreFocus = false } = {}) {
  actionsToggle.setAttribute("aria-expanded", String(open));
  if (restoreFocus) actionsToggle.focus();
}

// Pane resizing can switch the header to inline actions without a window resize.
new ResizeObserver(() => {
  if (!actionsToggle.getClientRects().length) sessionActions(false);
}).observe(actionsToggle);

function drawer(open) {
  open &&= phoneLayout.matches;
  const wasOpen = sidebar.classList.contains("open");
  sidebar.classList.toggle("open", open);
  if (open) sessionActions(false);
  sidebar.inert = phoneLayout.matches && !open;
  $("drawer-shade").hidden = !open;
  $("open-drawer").setAttribute("aria-expanded", String(open));
  syncWorkspaceInert();
  if (open) $("close-drawer").focus();
  else if (wasOpen && phoneLayout.matches) $("open-drawer").focus();
}
function updateTabTitle(viewedId = document.visibilityState === "visible" && document.hasFocus() ? current?.id : null) {
  document.title = attentionTitle(attention.update(sessions.filter((session) => !records.get(session.id)?.ending), viewedId), baseTitle);
}
function displayTitle(session) {
  const ctx = current?.id === session?.id ? current : null;
  const saved = history.find((item) => item.profile === session?.profile && item.id === session?.nativeSessionId);
  return sessionTitle(session, ctx?.state, records.get(session?.id)?.messages, saved);
}
const sessionPreview = element("div", "session-preview");
sessionPreview.id = "session-preview";
sessionPreview.setAttribute("role", "tooltip");
sessionPreview.hidden = true;
document.body.append(sessionPreview);
function hideSessionPreview() { sessionPreview.hidden = true; }
function previewSession(button) {
  if (!$('workspace').classList.contains('sidebar-collapsed') || phoneLayout.matches) return;
  sessionPreview.textContent = button.title;
  sessionPreview.hidden = false;
  const rect = button.getBoundingClientRect();
  sessionPreview.style.left = `${rect.right + 12}px`;
  sessionPreview.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - sessionPreview.offsetHeight - 8))}px`;
}
$("sessions").addEventListener("scroll", hideSessionPreview, true);
window.addEventListener("resize", hideSessionPreview);
document.addEventListener("keydown", (event) => { if (event.key === "Escape") hideSessionPreview(); });
async function renameSession(session) {
  if (renaming.has(session.id)) return;
  const name = window.prompt("Session name", displayTitle(session));
  if (name === null) return;
  if (!name.trim()) { showNotice("Session name cannot be empty.", true); return; }
  const ownEpoch = epoch;
  renaming.add(session.id);
  renderSessions();
  try {
    await api.request(`/v1/sessions/${encodeURIComponent(session.id)}/rpc`, {
      body: { type: "set_session_name", name: name.trim() }, nativeSessionId: session.nativeSessionId, signal: auth.signal,
    });
    if (ownEpoch !== epoch) return;
    const meta = sessions.find((item) => item.id === session.id);
    if (meta) meta.name = name.trim();
    const saved = history.find((item) => item.profile === session.profile && item.id === session.nativeSessionId);
    if (saved) saved.name = name.trim();
    if (current?.id === session.id) { current.state.sessionName = name.trim(); requestRefresh(current); }
    // Refresh the runtime's cached name even when renaming a non-selected row.
    await api.request(`/v1/sessions/${encodeURIComponent(session.id)}/rpc`, { body: { type: "get_state" }, signal: auth.signal });
    if (ownEpoch === epoch) showNotice("Session renamed.");
  } catch (error) { if (ownEpoch === epoch) report(error, null, { write: true }); }
  finally { renaming.delete(session.id); if (ownEpoch === epoch) renderSessions(); }
}
function canMoveSession({ session, historical }) {
  return Boolean(token && !readOnly && !foldersLoading && folderProfiles.has(session.profile)
    && !movingFolders.has(sessionFolderKey(session, historical)) && (historical || session.nativeSessionId));
}
const sessionDrag = initSessionDragDrop($("sessions"), {
  getSource: (key) => rowSources.get(key),
  canMove: canMoveSession,
  move: ({ session, historical }, { folder, profile } = {}) => {
    if (profile && profile !== session.profile) moveSessionProject(session, historical, profile, folder);
    else assignSessionFolder(session, historical, folder);
  },
  onEnd: () => renderSessions(),
});
const folderPath = (profile) => `/v1/session-folders?profile=${encodeURIComponent(profile)}`;
async function refreshFolders(migrate = false) {
  if (!token || foldersLoading || movingFolders.size) return;
  if (sessionDrag.isDragging()) {
    clearTimeout(folderPoll); folderPoll = setTimeout(() => refreshFolders(), 15000);
    return;
  }
  const ownEpoch = epoch, version = folderVersion;
  foldersLoading = true;
  try {
    for (const profile of profiles) {
      try {
        const result = await api.request(folderPath(profile), { signal: auth.signal });
        if (ownEpoch !== epoch || version !== folderVersion) return;
        const assignments = new Map((result.folders || []).map(({ id, folder }) => [sessionFolderKey({ profile, id }, true), folder]));
        // One-time migration: existing server assignments win. Retain failed
        // imports locally so they can be retried on the next login.
        if (migrate) {
          for (const [key, folder] of legacyFolders) {
            let identity;
            try { identity = JSON.parse(key); } catch { continue; }
            if (!Array.isArray(identity) || identity[0] !== profile || typeof identity[1] !== "string" || identity[1].startsWith("runtime:")) continue;
            if (!assignments.has(key)) {
              try {
                const imported = await api.request(folderPath(profile), { method: "PUT", body: { id: identity[1], folder, importOnly: true }, signal: auth.signal });
                if (ownEpoch !== epoch) return;
                assignments.set(key, imported.folder);
              } catch (error) {
                if (ownEpoch !== epoch) return;
                if (error.status === 401) { report(error); return; }
                showNotice(`A browser-saved folder could not be imported: ${error.message}`, true);
                continue;
              }
            }
            legacyFolders.delete(key);
            saveSessionFolders(preferenceStorage, legacyFolders);
          }
        }
        if (ownEpoch !== epoch || version !== folderVersion) return;
        for (const key of sessionFolders.keys()) {
          if (JSON.parse(key)[0] === profile) sessionFolders.delete(key);
        }
        for (const [key, folder] of assignments) sessionFolders.set(key, folder);
        folderProfiles.add(profile);
      } catch (error) {
        if (ownEpoch !== epoch) return;
        if (error.status === 401) { report(error); return; }
        if (migrate) showNotice(`Session folders unavailable for ${profile}: ${error.message}`, true);
      }
    }
  } finally {
    if (ownEpoch === epoch) {
      foldersLoading = false;
      if ($("new-dialog").open) renderNewFolderOptions();
      renderSessions();
      clearTimeout(folderPoll);
      folderPoll = setTimeout(() => refreshFolders(), 15000);
    }
  }
}
async function assignSessionFolder(session, historical, value) {
  if (!canMoveSession({ session, historical })) return;
  const key = sessionFolderKey(session, historical);
  const ownEpoch = epoch;
  movingFolders.add(key); folderVersion++; renderSessions();
  try {
    const folder = normalizeFolder(value);
    await api.request(folderPath(session.profile), { method: "PUT", body: { id: historical ? session.id : session.nativeSessionId, folder }, signal: auth.signal });
    if (ownEpoch !== epoch) return;
    if (folder) sessionFolders.set(key, folder); else sessionFolders.delete(key);
    legacyFolders.delete(key); saveSessionFolders(preferenceStorage, legacyFolders);
    showNotice("Folder saved on the server and shared across devices.");
  } catch (error) { if (ownEpoch === epoch) report(error, null, { write: true }); }
  finally {
    if (ownEpoch === epoch) {
      movingFolders.delete(key); folderVersion++; renderSessions();
      clearTimeout(folderPoll); folderPoll = setTimeout(() => refreshFolders(), 15000);
    }
  }
}
async function moveSessionProject(session, historical, targetProfile, value) {
  if (!historical) {
    showNotice("End the running session before moving it to another project.", true);
    return;
  }
  if (!canMoveSession({ session, historical }) || !targetProfile || !folderProfiles.has(targetProfile)) return;
  const key = sessionFolderKey(session, historical);
  const ownEpoch = epoch;
  movingFolders.add(key); folderVersion++; renderSessions();
  try {
    const folder = normalizeFolder(value);
    const result = await api.request(`/v1/history/${encodeURIComponent(session.id)}/move`, {
      method: "POST",
      body: { profile: session.profile, targetProfile, folder },
      signal: auth.signal,
    });
    if (ownEpoch !== epoch) return;
    sessionFolders.delete(key);
    legacyFolders.delete(key); saveSessionFolders(preferenceStorage, legacyFolders);
    const nextKey = sessionFolderKey({ profile: targetProfile, id: session.id }, true);
    if (folder) sessionFolders.set(nextKey, folder); else sessionFolders.delete(nextKey);
    const saved = history.find((item) => item.profile === session.profile && item.id === session.id);
    if (saved) {
      saved.profile = targetProfile;
      if (result?.cwd) saved.cwd = result.cwd;
    }
    folderOpen.set(`main:project:${targetProfile}`, true);
    if (folder) {
      for (let size = 1; size <= folder.split("/").length; size++) {
        folderOpen.set(folderOpenKey("main", folder.split("/").slice(0, size).join("/"), targetProfile), true);
      }
    }
    showNotice(`Moved to project ${targetProfile}${folder ? ` / ${folder}` : ""}.`);
    await refreshSessions();
  } catch (error) { if (ownEpoch === epoch) report(error, null, { write: true }); }
  finally {
    if (ownEpoch === epoch) {
      movingFolders.delete(key); folderVersion++; renderSessions();
      clearTimeout(folderPoll); folderPoll = setTimeout(() => refreshFolders(), 15000);
    }
  }
}
function renderSessions() {
  // Refresh attention before tabs so finished/unread status colors stay current.
  updateTabTitle();
  renderTabs();
  hideSessionPreview();
  const filter = $("profile-filter").value;
  projectMcp.syncProfiles(profiles, filter);
  // Polls and streaming events must not detach the native drag source/targets.
  if (sessionDrag.isDragging()) return;
  rowSources.clear();
  const root = $("sessions");
  const focusedKey = root.contains(document.activeElement) ? document.activeElement.dataset.sessionKey : null;
  const focusedFolder = root.contains(document.activeElement) ? document.activeElement.dataset.folderKey : null;
  const hoveredKey = root.querySelector(".session-item:hover")?.dataset.sessionKey;
  const archiveOpen = root.querySelector(".archived-sessions")?.open || false;
  const archiveFocused = document.activeElement === root.querySelector(".archived-sessions > summary");
  root.replaceChildren();
  const live = sessions.filter((session) => !filter || session.profile === filter);
  const isArchived = (session) => session.archived || endedHistory.has(`${session.profile}:${session.id}`);
  function row(session, historical, container = root) {
    const button = element("button", `session-item${!historical && current?.id === session.id ? " active" : ""}`);
    button.dataset.sessionKey = `${historical ? session.profile : "runtime"}:${session.id}`;
    rowSources.set(button.dataset.sessionKey, { session, historical });
    button.draggable = canMoveSession({ session, historical });
    button.dataset.activity = historical ? "history" : attention.activity(session);
    if (!historical && current?.id === session.id) button.setAttribute("aria-current", "page");
    button.title = `${displayTitle(session)}\n${historical ? "Resume" : activityLabel(session)} / ${session.profile}`;
    button.setAttribute("aria-label", button.title);
    const symbol = element("span", "session-symbol", sessionActivitySymbol(button.dataset.activity));
    symbol.setAttribute("aria-hidden", "true");
    button.append(symbol);
    const copy = element("span", "session-copy");
    copy.append(element("strong", "", displayTitle(session)));
    const date = (historical && isArchived(session) && session.createdAt) || session.modifiedAt || session.lastActivityAt || session.createdAt;
    const parsed = new Date(date);
    const when = Number.isNaN(parsed.getTime()) ? "" : parsed.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    copy.append(element("small", "session-meta sr-only", `${session.profile} / ${historical ? "resume" : activityLabel(session)}${when ? ` / ${when}` : ""}`));
    button.append(copy);
    button.title += `${session.cwd ? `\n${session.cwd}` : ""}${when ? `\n${when}` : ""}`;
    button.setAttribute("aria-label", button.title);
    button.addEventListener("click", () => historical ? resume(session) : activate(session));
    button.disabled = historical ? createDenied || createBusy : Boolean(records.get(session.id)?.ending);
    button.addEventListener("pointerenter", () => previewSession(button));
    button.addEventListener("pointerleave", hideSessionPreview);
    button.addEventListener("focus", () => previewSession(button));
    button.addEventListener("blur", hideSessionPreview);
    const wrapper = element("div", "session-row");
    const actions = element("div", "session-actions");
    const rename = element("button", "text-button", "✎");
    rename.title = historical ? "Reopen this conversation to rename it" : "Rename session";
    rename.setAttribute("aria-label", `${rename.title}: ${displayTitle(session)}`);
    rename.dataset.sessionKey = `${button.dataset.sessionKey}:rename`;
    rename.disabled = historical || readOnly || session.status !== "running" || !session.nativeSessionId || renaming.has(session.id) || Boolean(records.get(session.id)?.ending);
    rename.addEventListener("click", () => renameSession(session));
    const pin = element("button", "text-button", session.pinned ? "★" : "☆");
    pin.title = session.pinned ? "Unpin session" : "Pin session to prevent automatic cleanup";
    pin.setAttribute("aria-label", `${pin.title}: ${displayTitle(session)}`);
    pin.setAttribute("aria-pressed", String(Boolean(session.pinned)));
    pin.dataset.sessionKey = `${button.dataset.sessionKey}:pin`;
    pin.disabled = readOnly || typeof session.pinned !== "boolean";
    pin.addEventListener("click", async () => {
      const ownEpoch = epoch;
      pin.disabled = true;
      try {
        await api.request(`/v1/history/${encodeURIComponent(session.id)}/pin?profile=${encodeURIComponent(session.profile)}`,
          { body: { pinned: !session.pinned }, signal: auth.signal });
        if (ownEpoch === epoch) await refreshSessions();
      } catch (error) { if (ownEpoch === epoch) report(error); }
      finally { pin.disabled = false; }
    });
    const purge = historical && isArchived(session);
    const archive = element("button", "text-button");
    archive.title = purge ? "Delete permanently" : "Archive session";
    archive.setAttribute("aria-label", `${archive.title}: ${displayTitle(session)}`);
    archive.dataset.sessionKey = `${button.dataset.sessionKey}:${purge ? "purge" : "archive"}`;
    archive.disabled = (purge ? purgeDenied || session.pinned : deleteDenied) || Boolean(records.get(historical ? `history:${session.profile}:${session.id}` : session.id)?.ending);
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24"); icon.setAttribute("width", "16"); icon.setAttribute("height", "16");
    icon.setAttribute("fill", "none"); icon.setAttribute("stroke", "currentColor"); icon.setAttribute("stroke-width", "1.6"); icon.setAttribute("aria-hidden", "true");
    const outline = document.createElementNS("http://www.w3.org/2000/svg", "path");
    outline.setAttribute("d", purge ? "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" : "M3 4h18v4H3zM5 8v12h14V8M10 12h4"); icon.append(outline); archive.append(icon);
    archive.addEventListener("click", () => requestArchive(session, historical, purge));
    actions.append(historical ? pin : rename, archive);
    wrapper.append(button, actions);
    container.append(wrapper);
    for (const control of [button, historical ? pin : rename, archive]) {
      if (focusedKey === control.dataset.sessionKey) control.focus({ preventScroll: true });
    }
    if (hoveredKey === button.dataset.sessionKey) previewSession(button);
  }
  function grouped(entries, container, sectionKey, { projectNames = null, includeEmptyProjects = false } = {}) {
    const names = projectNames || (filter ? (profiles.includes(filter) ? [filter] : []) : profiles.slice());
    const byProfile = partitionProjectEntries(entries, names);
    let rendered = 0;
    for (const profileName of names) {
      const profileEntries = byProfile.get(profileName) || [];
      // Browser-pinned empty groups belong to Projects, not to saved archives.
      const pins = sectionKey === "archive" ? new Set() : pinnedFoldersForProfile(pinnedFolders, profileName);
      if (!includeEmptyProjects && !profileEntries.length && !pins.size) continue;
      rendered += 1;
      const projectOpenKey = `${sectionKey}:project:${profileName}`;
      const project = element("details", "session-folder session-project");
      project.dataset.projectProfile = profileName;
      project.dataset.folderPath = "";
      project.open = folderOpen.has(projectOpenKey) ? folderOpen.get(projectOpenKey) !== false : true;
      const projectSummary = element("summary", "folder-heading project-heading");
      projectSummary.append(element("span", "folder-label", profileName));
      const cwd = profileRoots.get(profileName);
      if (cwd) projectSummary.title = `${profileName}\n${cwd}`;
      else projectSummary.title = profileName;
      const projectAdd = element("button", "folder-new-session", "+"); projectAdd.type = "button";
      projectAdd.setAttribute("aria-label", `New session in project ${profileName}`);
      projectAdd.title = `New session in ${profileName}`;
      projectAdd.dataset.folderKey = `${projectOpenKey}:new`;
      projectAdd.disabled = !token || createDenied || createBusy;
      projectAdd.addEventListener("keydown", (event) => { if (["Enter", " "].includes(event.key)) event.stopPropagation(); });
      projectAdd.addEventListener("click", (event) => {
        event.preventDefault(); event.stopPropagation();
        openNew({ profile: profileName, folder: "" });
      });
      const mcp = element("button", "project-mcp-button", "MCP"); mcp.type = "button";
      mcp.title = `MCP tool visibility for project ${profileName}`;
      mcp.setAttribute("aria-label", `${mcp.title}${sectionKey === "archive" ? " (Archived)" : ""}`);
      mcp.setAttribute("aria-haspopup", "dialog");
      mcp.setAttribute("aria-controls", "project-mcp-dialog");
      mcp.dataset.folderKey = `${projectOpenKey}:mcp`;
      mcp.disabled = !token;
      mcp.addEventListener("keydown", (event) => { if (["Enter", " "].includes(event.key)) event.stopPropagation(); });
      mcp.addEventListener("click", (event) => {
        event.preventDefault(); event.stopPropagation();
        if (token && profiles.includes(profileName)) void projectMcp.open(profileName, { authSignal: auth.signal, trigger: mcp });
      });
      projectSummary.append(mcp, projectAdd);
      projectSummary.dataset.folderKey = projectOpenKey;
      const projectChildren = element("div", "folder-children");
      project.append(projectSummary, projectChildren);
      projectSummary.addEventListener("click", (event) => {
        event.preventDefault();
        project.open = !project.open;
        folderOpen.set(projectOpenKey, project.open);
      });
      project.addEventListener("toggle", () => { if (project.isConnected) folderOpen.set(projectOpenKey, project.open); });
      container.append(project);
      if (focusedFolder === projectOpenKey) projectSummary.focus({ preventScroll: true });
      if (focusedFolder === `${projectOpenKey}:mcp`) mcp.focus({ preventScroll: true });
      if (focusedFolder === `${projectOpenKey}:new`) projectAdd.focus({ preventScroll: true });

      const folders = new Map();
      function group(name, path, parent) {
        const details = element("details", "session-folder");
        details.dataset.folderPath = path;
        details.dataset.projectProfile = profileName;
        const key = folderOpenKey(sectionKey, path, profileName);
        details.open = isFolderOpen(folderOpen, sectionKey, path, profileName);
        const summary = element("summary", "folder-heading");
        summary.append(element("span", "folder-label", name));
        const add = element("button", "folder-new-session", "+"); add.type = "button";
        add.setAttribute("aria-label", `New session in ${profileName}${path ? ` / ${path}` : " / Ungrouped"}`);
        add.title = `New session in ${profileName}${path ? ` / ${path}` : ""}`;
        add.dataset.folderKey = `${key}:new`;
        add.disabled = !token || createDenied || createBusy || (Boolean(path) && readOnly);
        add.addEventListener("keydown", (event) => { if (["Enter", " "].includes(event.key)) event.stopPropagation(); });
        add.addEventListener("click", (event) => {
          event.preventDefault(); event.stopPropagation();
          openNew({ folder: path, profile: profileName });
        });
        summary.append(add);
        if (path) {
          const remove = element("button", "folder-delete", "×"); remove.type = "button";
          remove.setAttribute("aria-label", `Delete folder ${path}`);
          remove.title = `Delete folder ${path}`;
          remove.dataset.folderKey = `${key}:delete`;
          const deleteId = `${profileName}:${path}`;
          remove.disabled = !token || readOnly || foldersLoading || deletingFolders.has(deleteId) || Boolean(folderDeleteTarget);
          remove.addEventListener("keydown", (event) => { if (["Enter", " "].includes(event.key)) event.stopPropagation(); });
          remove.addEventListener("click", (event) => {
            event.preventDefault(); event.stopPropagation();
            requestDeleteFolder(path, profileName);
          });
          summary.append(remove);
        }
        summary.dataset.folderKey = key;
        summary.title = path
          ? `Toggle ${path}; drop a session here to move it into ${profileName} / ${path}`
          : `Toggle Ungrouped; drop a session here to place it in ${profileName} without a folder`;
        const children = element("div", "folder-children");
        details.append(summary, children);
        summary.addEventListener("click", (event) => {
          event.preventDefault();
          details.open = !details.open;
          folderOpen.set(key, details.open);
        });
        details.addEventListener("toggle", () => { if (details.isConnected) folderOpen.set(key, details.open); });
        parent.append(details);
        if (focusedFolder === key) summary.focus({ preventScroll: true });
        if (focusedFolder === `${key}:new`) add.focus({ preventScroll: true });
        if (focusedFolder === `${key}:delete`) summary.querySelector(".folder-delete")?.focus({ preventScroll: true });
        return children;
      }
      function ensurePath(path) {
        let target = projectChildren, prefix = "";
        for (const part of path.split("/")) {
          prefix = prefix ? `${prefix}/${part}` : part;
          if (!folders.has(prefix)) folders.set(prefix, group(part, prefix, target));
          target = folders.get(prefix);
        }
        return target;
      }
      const partitioned = partitionFolderEntries(
        profileEntries,
        ({ session, historical }) => sessionFolders.get(sessionFolderKey(session, historical)) || "",
        pins,
      );
      for (const path of partitioned.folders.keys()) ensurePath(path);
      for (const [path, members] of partitioned.folders) {
        const target = ensurePath(path);
        for (const { session, historical } of members) row(session, historical, target);
      }
      const target = group("Ungrouped", "", projectChildren);
      if (!partitioned.folders.size) {
        target.parentElement.classList.add("ungrouped-only");
        target.parentElement.open = true;
      }
      for (const { session, historical } of partitioned.ungrouped) row(session, historical, target);
      if (!partitioned.ungrouped.length) target.append(element("p", "folder-empty", "Drop sessions here to ungroup"));
      for (const path of pins) {
        const children = folders.get(path);
        if (children && !children.querySelector(".session-row, .session-folder")) {
          children.append(element("p", "folder-empty", "Drop sessions here or create one with +"));
        }
      }
    }
    return rendered;
  }
  const activeNative = new Set(sessions.filter((session) => ["running", "stopping"].includes(session.status)).map((session) => `${session.profile}:${session.nativeSessionId}`));
  const available = history.filter((session) => (!filter || session.profile === filter) && !activeNative.has(`${session.profile}:${session.id}`));
  const past = available.filter((session) => !isArchived(session));
  // Live + resumeable history share one folder tree so headings/Ungrouped are not duplicated.
  const mainEntries = [
    ...live.slice().sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt))).map((session) => ({ session, historical: false })),
    ...past.slice().sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt))).map((session) => ({ session, historical: true })),
  ];
  const recentEntries = resolveRecentEntries(recentSessions, {
    sessions, history, filter, activeNative, isArchived, limit: 8,
  });
  const projectNames = filter ? (profiles.includes(filter) ? [filter] : []) : profiles.slice();
  const hasPinnedProjects = projectNames.some((name) => pinnedFoldersForProfile(pinnedFolders, name).size);
  // Recents first so recently opened threads stay above the Projects tree.
  if (token && recentEntries.length) {
    root.append(element("div", "list-heading recents-heading", "Recents"));
    const recents = element("div", "recents-list");
    for (const { session, historical } of recentEntries) row(session, historical, recents);
    root.append(recents);
  }
  if (token && (mainEntries.length || hasPinnedProjects || projectNames.length)) {
    root.append(element("div", "list-heading projects-heading", "Projects"));
  }
  const projectCount = grouped(mainEntries, root, "main", {
    projectNames,
    includeEmptyProjects: Boolean(token && projectNames.length),
  });
  if (!live.length && !past.length && !projectCount) {
    root.append(element("p", "sidebar-empty", token ? "Create a session or reopen an archived conversation below." : "Connect to find your sessions."));
  }
  if (token) {
    const archived = available.filter(isArchived).sort(compareArchivedSessions);
    const section = element("details", "archived-sessions");
    section.open = archiveOpen;
    const summary = element("summary", "list-heading archived-heading", archived.length ? `Archived (${archived.length})` : "Archived");
    section.append(summary);
    root.append(section);
    section.append(element("p", "sidebar-empty", archived.length ? "Reopen to read or continue. Use End & archive when done. Reopening starts a Pi process." : "No archived conversations in this profile selection."));
    grouped(archived.map((session) => ({ session, historical: true })), section, "archive", { projectNames });
    if (archiveFocused) summary.focus({ preventScroll: true });
  }
}
function activityLabel(session) {
  return ({ starting: "Starting agent", running: "Running", waiting_reply: "Waiting for user reply", waiting_action: "Waiting for user action", finished: "Finished (unread)", idle: "Idle", stopping: "Stopping", exited: "Ended" })[attention.activity(session)] || session.status;
}
// One lightweight list request updates every session, not one SSE connection or
// expensive transcript/history scan per sidebar row. Do not overlap polls.
function scheduleSessionPoll() {
  clearTimeout(sessionPoll);
  if (!token) return;
  sessionPoll = setTimeout(async () => {
    const ownEpoch = epoch, version = listVersion;
    try {
      const result = await api.request("/v1/sessions", { signal: auth.signal });
      if (ownEpoch === epoch && version === listVersion) {
        const nextSessions = (result.sessions || []).filter((session) => !records.get(session.id)?.ending);
        const nextIds = new Set(nextSessions.map((session) => session.id));
        if (sessions.some((session) => !nextIds.has(session.id))) {
          // Idle/exited processes can be reaped between polls. Resolve their
          // saved conversations before removing live rows, without a page reload.
          await refreshSessions({ sessionSnapshot: nextSessions });
        } else {
          sessions = nextSessions;
          if (!current) setNetwork("online", "Connected");
          renderSessions();
        }
      }
    } catch (error) {
      if (ownEpoch === epoch && error.status === 401) report(error);
      else if (ownEpoch === epoch && !current && isConnectionInterruption(error)) setNetwork("reconnecting", navigator.onLine ? "Reconnecting" : "Offline");
    } finally { if (ownEpoch === epoch) scheduleSessionPoll(); }
  }, 1500);
}
// Commit the catalog and its directories together, only for the latest list
// request. A failed/denied read leaves the last usable project data intact.
async function refreshProjects(isCurrent) {
  try {
    const result = await api.request("/v1/profiles", { signal: auth.signal });
    if (!isCurrent()) return;
    const roots = await api.request("/v1/folders", { signal: auth.signal });
    if (!isCurrent()) return;
    const nextProfiles = [...new Set((result.profiles || []).filter((profile) => typeof profile === "string"))];
    const nextRoots = new Map();
    for (const root of roots.roots || []) {
      if (typeof root?.profile === "string" && typeof root?.path === "string" && root.path.startsWith("/")) {
        nextRoots.set(root.profile, root.path);
      }
    }
    const filter = $("profile-filter"), selected = filter.value;
    const all = element("option", "", "All profiles"); all.value = "";
    filter.replaceChildren(all);
    for (const profile of nextProfiles) {
      const option = element("option", "", profile); option.value = profile;
      filter.append(option);
    }
    filter.value = nextProfiles.includes(selected) ? selected : "";
    profiles = nextProfiles;
    resources.configure(result);
    profileRoots.clear();
    for (const [profile, path] of nextRoots) profileRoots.set(profile, path);
    updateControls(); renderSessions();
  } catch (error) {
    if (!isCurrent()) return;
    if (error.status === 401) report(error);
    else showNotice(`Projects could not be refreshed: ${error.message} Previous project data is unchanged; existing sessions can still be opened.`, true);
  }
}
async function refreshSessions({ refreshProjects: projects = false, sessionSnapshot = null } = {}) {
  const version = ++listVersion, ownEpoch = epoch;
  const isCurrent = () => ownEpoch === epoch && version === listVersion;
  try {
    if (projects) await refreshProjects(isCurrent);
    if (!isCurrent()) return;
    refreshFolders();
    const result = sessionSnapshot === null
      ? await api.request("/v1/sessions", { signal: auth.signal })
      : { sessions: sessionSnapshot };
    if (!isCurrent()) return;
    const names = [...new Set([
      ...($("profile-filter").value ? [$("profile-filter").value] : profiles),
      // Reconcile vanished rows even outside the selected profile.
      ...sessions.filter((session) => !(result.sessions || []).some((next) => next.id === session.id)).map((session) => session.profile),
    ])];
    const results = await Promise.allSettled(names.map(async profile => {
      const cursor = historyCursors.get(profile);
      try {
        return await api.request(`/v1/sync?profile=${encodeURIComponent(profile)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { signal: auth.signal });
      } catch (error) {
        // Fall back for older runtimes and directories exceeding sync limits.
        if (error.status !== 404 && (cursor || error.code !== "sync_unavailable")) throw error;
        return api.request(`/v1/history?profile=${encodeURIComponent(profile)}&includeArchived=true`, { signal: auth.signal });
      }
    }));
    if (ownEpoch !== epoch || version !== listVersion) return;
    const failedProfiles = new Set(names.filter((_, index) => results[index].status === "rejected"));
    // Apply each cursor with its corresponding rows, only after the epoch and
    // selection checks. A late request must not advance the next checkpoint.
    const replaced = new Map(), updates = [];
    results.forEach((result, index) => {
      if (result.status !== "fulfilled") return;
      const profile = names[index], { sessions = [], cursor, reset, deleted = [] } = result.value;
      if (cursor) historyCursors.set(profile, cursor); else historyCursors.delete(profile);
      replaced.set(profile, reset === false ? new Set([...deleted, ...sessions.map(s => s.id)]) : null);
      updates.push(...sessions);
    });
    history = [...history.filter(s => {
      if (!replaced.has(s.profile)) return true;
      const changed = replaced.get(s.profile);
      return changed !== null && !changed.has(s.id);
    }), ...updates];
    const nextSessions = result.sessions || [];
    const nextIds = new Set(nextSessions.map((session) => session.id));
    // Failed history reads must not erase the last known row. Keeping vanished
    // live entries also makes the next lightweight poll retry reconciliation.
    const replacements = restartedTabs(nextSessions, sessions);
    sessions = [...nextSessions, ...sessions.filter((session) => !nextIds.has(session.id) && failedProfiles.has(session.profile))];
    const replacement = current && nextSessions.find(session => session.id === replacements.get(current.id));
    openTabs = [...new Set(openTabs.map(id => {
      const next = replacements.get(id);
      if (!next || records.get(id)?.ending) return id;
      // Keep unsent text/images, not pending RPCs, event cursors or approvals.
      const draft = records.get(id)?.draft;
      if (draft && !records.has(next)) record(next).draft = { ...draft, images: draft.images.slice() };
      return next;
    }))];
    if (replacement && !current.record.ending) {
      activate(replacement, { reconnect: true });
      showNotice("Pi restarted. Conversation reopened without resending work. Check the history before continuing.");
    } else renderSessions();
    if (results.some((result) => result.status === "fulfilled" && result.value.truncated)) {
      showNotice("History listing is truncated by the server. Some conversations may not be shown.", true);
    }
    const failed = results.find((result) => result.status === "rejected");
    if (failed) {
      if (failed.reason.status === 401) report(failed.reason);
      else showNotice(`Historical sessions could not be loaded: ${failed.reason.message}`, true);
    }
  } catch (error) { if (ownEpoch === epoch && version === listVersion) report(error); }
}
function renderModels(ctx) {
  if (!active(ctx)) return;
  const root = $("model"); root.replaceChildren();
  const model = ctx.state.model;
  const models = visibleModels(ctx.record.models, hiddenModels, model);
  if (model && !models.some((item) => item.id === model.id && item.provider === model.provider)) models.unshift(model);
  if (!models.length) root.append(element("option", "", "No model available"));
  for (const item of models) {
    const option = element("option", "", `${item.name || item.id} / ${item.provider}`);
    option.value = JSON.stringify([item.provider, item.id]);
    option.selected = model?.id === item.id && model?.provider === item.provider;
    root.append(option);
  }
  updateControls();
}

function renderModelVisibility(ctx) {
  const root = $("model-visibility-list"); root.replaceChildren();
  const query = $("model-visibility-search").value.trim().toLowerCase();
  const models = ctx.record.models.slice();
  if (ctx.state.model && !models.some((model) => modelKey(model) === modelKey(ctx.state.model))) models.unshift(ctx.state.model);
  for (const model of models) {
    const title = `${model.name || model.id} / ${model.provider} (${model.id})`;
    if (!title.toLowerCase().includes(query)) continue;
    const row = element("label", "model-visibility-row");
    const checkbox = document.createElement("input"); checkbox.type = "checkbox";
    checkbox.checked = !hiddenModels.has(modelKey(model));
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) hiddenModels.delete(modelKey(model)); else hiddenModels.add(modelKey(model));
      persistModelVisibility(ctx);
    });
    row.append(checkbox, document.createTextNode(title)); root.append(row);
  }
  if (!root.childElementCount) root.append(element("p", "field-note", "No matching models."));
}
function persistModelVisibility(ctx) {
  const saved = saveHiddenModels(preferenceStorage, hiddenModels);
  $("model-visibility-status").textContent = saved ? "Saved in this browser." : "Applied for this page only; browser storage is unavailable.";
  renderModels(ctx);
}

// Independent of SSE and routine transcript reconciliation. Each request owns its
// retries, and cancellation also guards against fetch implementations resolving late.
function cancelModels(ctx) { ctx.modelController?.abort(); }
function refreshModels(ctx, force = false) {
  cancelModels(ctx);
  const controller = new AbortController(), nativeId = ctx.meta.nativeSessionId;
  ctx.modelController = controller;
  const abort = () => controller.abort();
  ctx.controller.signal.addEventListener("abort", abort, { once: true });
  const valid = () => active(ctx) && !controller.signal.aborted && ctx.meta.nativeSessionId === nativeId;
  retryCatalogRead(() => api.request(path(ctx, "/rpc"), {
    body: { type: "get_available_models", ...(force ? { refresh: true } : {}) }, signal: controller.signal,
  }), controller.signal).then((value) => {
    if (!valid()) return;
    ctx.record.models = value?.data?.models || [];
    renderModels(ctx);
    if ($("settings-dialog").open && settingsTarget?.ctx === ctx) { renderModelVisibility(ctx); renderDefaultModels(ctx); updateControls(); }
  }).catch((error) => {
    if (valid()) report(error, ctx, { command: "get_available_models" });
  }).finally(() => ctx.controller.signal.removeEventListener("abort", abort));
}

function renderThinking(ctx) {
  const root = $("thinking-level"), currentLevel = ctx?.state.thinkingLevel;
  const catalog = ctx?.thinkingCatalog;
  const levels = catalog?.key === thinkingModelKey(ctx?.meta, ctx?.state) ? catalog.levels : [];
  root.replaceChildren();
  if (!currentLevel || !levels.includes(currentLevel)) {
    const option = element("option", "", currentLevel ? `Thinking: ${currentLevel}` : catalog?.loading ? "Thinking: loading..." : "Thinking: unavailable");
    option.value = ""; option.selected = true; option.disabled = true; root.append(option);
  }
  for (const level of levels) {
    const option = element("option", "", `Thinking: ${level}`);
    option.value = level; option.selected = level === currentLevel; root.append(option);
  }
  root.disabled = !canWrite(ctx, "set_thinking_level") || ctx?.state.isStreaming || isCompacting(ctx)
    || ctx?.modelBusy || ctx?.thinkingBusy || catalog?.loading || !levels.length || (levels.length === 1 && levels[0] === currentLevel);
  root.title = catalog?.error || (catalog?.loading ? "Loading this model's supported thinking levels" : "Reasoning effort for the current model");
}
function refreshThinkingLevels(ctx, force = false) {
  const key = thinkingModelKey(ctx.meta, ctx.state);
  if (!active(ctx) || !key || ctx.modelBusy || (!force && ctx.thinkingCatalog?.key === key)) return;
  const catalog = { key, levels: [], loading: true, error: null };
  ctx.thinkingCatalog = catalog;
  rpc(ctx, { type: "get_available_thinking_levels" }).then((data) => {
    if (!active(ctx) || ctx.thinkingCatalog !== catalog || thinkingModelKey(ctx.meta, ctx.state) !== key) return;
    catalog.levels = thinkingLevels(data?.levels);
    if (!catalog.levels.length) catalog.error = "Pi did not report supported thinking levels. Refresh to try again.";
  }).catch((error) => {
    if (!active(ctx) || ctx.thinkingCatalog !== catalog) return;
    if (error.status === 401) { report(error, ctx); return; }
    catalog.error = error.status === 403 ? "This profile/token does not allow reading thinking levels." : "Could not load thinking levels. Refresh to try again.";
  }).finally(() => {
    catalog.loading = false;
    if (active(ctx) && ctx.thinkingCatalog === catalog) updateControls();
  });
}

function renderContent(parent, content, markdownOptions) {
  if (typeof content === "string") { parent.append(renderMarkdown(content, markdownOptions)); return; }
  for (const block of Array.isArray(content) ? content : []) {
    if (block.type === "text") parent.append(renderMarkdown(block.text || "", markdownOptions));
    if (block.type === "image") {
      const src = imageSource(block);
      if (src) { const img = element("img", "message-image"); img.src = src; img.alt = "Conversation attachment"; img.loading = "lazy"; parent.append(img); }
    }
  }
}
function rememberRecent(session) {
  const entry = recentIdentity(session);
  if (!entry) return;
  recentSessions = [entry, ...recentSessions.filter((item) => item.id !== entry.id)].slice(0, 12);
  try { preferenceStorage?.setItem(recentsKey, JSON.stringify(recentSessions)); } catch { /* Browser storage may be blocked. */ }
}
function forgetRecent(...ids) {
  const drop = new Set(ids.filter((id) => typeof id === "string" && id));
  if (!drop.size) return;
  const next = recentSessions.filter((item) => !drop.has(item.id) && !drop.has(item.nativeSessionId));
  if (next.length === recentSessions.length) return;
  recentSessions = next;
  try { preferenceStorage?.setItem(recentsKey, JSON.stringify(recentSessions)); } catch { /* Browser storage may be blocked. */ }
}

function rememberContextPane(ctx) {
  const pane = $("context-pane");
  // A rapid A → B → A switch may happen before A finished restoring.
  if (!ctx || (ctx.restorePane && pane.hidden)) return;
  ctx.record.paneState = {
    nativeId: ctx.meta.nativeSessionId,
    mode: pane.hidden ? null : pane.dataset.mode,
    path: $("context-pane-path").title,
    width: $("workspace").style.getPropertyValue("--context-width"),
    scrollTop: $("context-pane-body").scrollTop,
    browser: browserPanel?.getViewState(),
  };
}

function discardParkedBrowser(id) {
  const parked = parkedBrowserPanes.get(id);
  parkedBrowserPanes.delete(id);
  parked?.panel.dispose();
}

function restoreContextPane(ctx) {
  if (!ctx.restorePane) return;
  const saved = ctx.record.paneState;
  if (!saved || saved.nativeId !== ctx.meta.nativeSessionId) {
    ctx.restorePane = false; delete ctx.record.paneState; discardParkedBrowser(ctx.id); return;
  }
  if (saved.width) $("workspace").style.setProperty("--context-width", saved.width);
  else $("workspace").style.removeProperty("--context-width");
  const parked = saved.mode === "browser" && parkedBrowserPanes.get(ctx.id);
  if (parked && parked.nativeId === saved.nativeId && browserPaneEligible(ctx)) {
    parkedBrowserPanes.delete(ctx.id);
    // Reattach immediately, but keep it paused until the stream is confirmed.
    openBrowserPane({ parked, focus: false });
    $("context-pane-body").scrollTop = saved.scrollTop;
    return;
  }
  if (!ctx.ready || !ctx.online || !active(ctx)) return;
  if (saved.mode === "browser" && !browserViewAvailable(ctx)) return;
  if (saved.mode === "workspace-file" && (!canDownloadFile(ctx) || ctx.record.downloading)) return;
  ctx.restorePane = false;
  if (saved.mode === "browser") openBrowserPane({ viewState: saved.browser, focus: false });
  else if (saved.mode === "file") openContextPane(saved.path);
  else if (saved.mode === "workspace-file") {
    // Re-read under the selected session's credentials; never retain file blobs
    // or let a response from the previous selection reopen this pane.
    const revision = contextRevision + 1;
    void downloadWorkspaceFile(ctx, saved.path, { preview: true }).then(() => {
      if (active(ctx) && contextRevision === revision) $("context-pane-body").scrollTop = saved.scrollTop;
    });
    return;
  }
  $("context-pane-body").scrollTop = saved.scrollTop;
}

function revealContextPane() {
  contextReturnFocus = main.contains(document.activeElement) ? document.activeElement : null;
  contextPane.hidden = false;
  $("workspace").classList.add("context-open");
  syncWorkspaceInert();
  if (compactHeader.matches) $("close-context-pane").focus();
}

function dismissContextPane() {
  const returnFocus = contextReturnFocus;
  closeContextPane();
  if (compactHeader.matches) {
    if (returnFocus?.isConnected && returnFocus.getClientRects().length && !returnFocus.disabled) returnFocus.focus();
    else actionsToggle.focus();
  }
}

function closeContextPane({ remember = false, parkBrowser = false } = {}) {
  if (remember) rememberContextPane(current);
  else if (current) { delete current.record.paneState; current.restorePane = false; discardParkedBrowser(current.id); }
  closeSubagentPane();
  contextRevision++;
  previewBinding = null;
  contextText = null;
  $("copy-context-file").hidden = true;
  $("copy-context-file").textContent = "Copy content";
  filePreview?.dispose(); filePreview = null;
  $("download-context-file").hidden = true;
  $("download-context-file").disabled = true;
  if (browserPanel && parkBrowser && browserBinding.ctx === current && browserBinding.nativeId === current.meta.nativeSessionId && browserPaneEligible(current)) {
    discardParkedBrowser(current.id);
    browserPanel.suspend();
    parkedBrowserPanes.set(current.id, { panel: browserPanel, root: browserBinding.root, nativeId: browserBinding.nativeId });
    if (parkedBrowserPanes.size > MAX_PARKED_BROWSER_PANES) discardParkedBrowser(parkedBrowserPanes.keys().next().value);
  } else browserPanel?.dispose();
  browserPanel = null; browserBinding = null;
  $("open-browser").setAttribute("aria-expanded", "false");
  const pane = $("context-pane");
  if (!pane || pane.hidden) return;
  pane.hidden = true;
  contextReturnFocus = null;
  $("workspace").classList.remove("context-open");
  syncWorkspaceInert();
  $("context-pane-body").replaceChildren();
  $("context-pane-path").textContent = "";
  $("context-pane-path").title = "";
  delete pane.dataset.mode;
}

function openBrowserPane({ viewState = null, focus = true, parked = null } = {}) {
  const ctx = current;
  if (parked ? !browserPaneEligible(ctx) : !browserViewAvailable(ctx)) return;
  closeContextPane();
  const pane = $("context-pane");
  pane.dataset.mode = "browser";
  pane.setAttribute("aria-label", "Browser preview and human control");
  $("context-pane-path").textContent = "Browser · main conversation";
  $("close-context-pane").setAttribute("aria-label", "Close browser preview");
  revealContextPane();
  $("open-browser").setAttribute("aria-expanded", "true");
  // Capture both identity and auth BEFORE cleanup/replacement/logout. A late
  // acquire can then release only its original session, never the new selection.
  const ownToken = token;
  const browserApi = createTransport(() => ownToken);
  const root = parked?.root || element("div");
  $("context-pane-body").replaceChildren(root);
  browserBinding = { ctx, nativeId: ctx.meta.nativeSessionId, root, visible: !parked && !document.hidden, waiting: Boolean(parked && !browserViewAvailable(ctx)) };
  browserPanel = parked?.panel || mountBrowserPanel(root, {
    sessionId: ctx.id, nativeSessionId: browserBinding.nativeId, viewState, paneResize,
    request: (route, options) => browserApi.request(route, options),
  });
  if (parked) syncBrowserPane(ctx);
  if (focus && !compactHeader.matches) $("context-pane-body").focus();
}

function openContextPane(path) {
  if (!path || !current) return;
  closeContextPane();
  const messages = visibleMessages(current.record.messages, current.partial);
  const preview = findFilePreview(messages, current.tools, path);
  const pane = $("context-pane");
  const body = $("context-pane-body");
  pane.dataset.mode = "file";
  pane.setAttribute("aria-label", "File preview");
  $("close-context-pane").setAttribute("aria-label", "Close file preview");
  $("context-pane-path").textContent = pathBreadcrumb(preview?.path || path);
  $("context-pane-path").title = preview?.path || path;
  body.replaceChildren();
  contextText = preview?.text ?? null;
  $("copy-context-file").hidden = contextText === null;
  if (!preview) {
    body.append(element("p", "context-pane-empty", "No transcript content is available for this path yet. Open a matching read/write/edit tool result, or wait for the agent to finish writing it."));
  } else if (!preview.text) {
    body.append(element("p", "context-pane-empty", preview.source === "edit" ? "This edit only removed text." : "This file is empty."));
  } else if (isMarkdownPath(preview.path)) {
    body.append(renderMarkdown(preview.text));
  } else {
    body.append(element("pre", "context-pane-code", preview.text));
  }
  revealContextPane();
}

function fileChangeRow(ctx, file) {
  const row = element("li", "file-changes-row");
  const open = element("button", "file-changes-path", file.path);
  open.type = "button";
  open.title = `Preview ${file.path}`;
  open.addEventListener("click", () => {
    if (!active(ctx)) return;
    // Tool messages have text excerpts, not the bytes of a changed image or PDF.
    if (isMediaPreviewPath(file.path) && canDownloadFile(ctx)) {
      void downloadWorkspaceFile(ctx, file.path, { preview: true });
    } else {
      openContextPane(file.path);
    }
  });
  row.append(open);
  const stats = element("span", "file-changes-counts");
  stats.append(
    element("span", "file-changes-stat add", `+${formatDiffCount(file.added)}`),
    document.createTextNode(" "),
    element("span", "file-changes-stat del", `-${formatDiffCount(file.removed)}`),
  );
  row.append(stats);
  return row;
}

function renderFileChangesCard(ctx, summary, key) {
  const article = element("article", "message changes-card");
  article.dataset.messageKey = key;
  const card = element("div", "file-changes");
  const header = element("div", "file-changes-header");
  const title = element("div", "file-changes-title");
  const count = summary.files.length;
  title.append(
    element("strong", "", `Edited ${count} file${count === 1 ? "" : "s"}`),
    element("span", "file-changes-stat add", `+${formatDiffCount(summary.added)}`),
    element("span", "file-changes-stat del", `-${formatDiffCount(summary.removed)}`),
  );
  header.append(title);
  card.append(header);
  const previewLimit = 3;
  const list = element("ul", "file-changes-list");
  for (const file of summary.files.slice(0, previewLimit)) list.append(fileChangeRow(ctx, file));
  card.append(list);
  if (summary.files.length > previewLimit) {
    const more = element("details", "file-changes-more");
    more.dataset.detailKey = `${key}:more`;
    const rest = element("ul", "file-changes-list");
    for (const file of summary.files.slice(previewLimit)) rest.append(fileChangeRow(ctx, file));
    more.append(element("summary", "", `Show ${summary.files.length - previewLimit} more files`), rest);
    card.append(more);
  }
  article.append(card);
  return article;
}

function flushFileChanges(ctx, parent, store, turnKey) {
  const summary = summarizeFileChanges(store);
  store.clear();
  if (!summary.files.length) return;
  parent.append(renderFileChangesCard(ctx, summary, `changes:${turnKey}`));
}

function closeSubagentPane() {
  const viewer = subagentViewer;
  subagentViewer = null;
  viewer?.dispose();
}

function openSubagentPane(ctx, job) {
  if (!active(ctx) || !ctx.meta.nativeSessionId) return;
  closeContextPane();
  const nativeSessionId = ctx.meta.nativeSessionId;
  const conversation = $("conversation"), top = conversation.scrollTop, following = followBottom;
  subagentViewer = mountSubagentViewer(document.querySelector(".main"), {
    sessionId: ctx.id, nativeSessionId, taskId: job.taskId, role: job.role,
    request: (route, options) => api.request(route, options),
    valid: () => active(ctx) && ctx.meta.nativeSessionId === nativeSessionId,
    onClose: () => {
      closeSubagentPane();
      followBottom = following;
      conversation.scrollTop = top;
    },
  });
}

function renderTool(call, result, key, parent) {
  const ctx = current;
  const subagents = renderSubagents(call, result, key, { onOpen: (job) => openSubagentPane(ctx, job), parent });
  if (subagents) return subagents;
  const detail = element("details", `tool-detail${result?.isError ? " error" : ""}`);
  detail.dataset.detailKey = `tool:${key}`;
  const summary = element("summary", "tool-summary");
  summary.append(element("span", "tool-name", call.name || result?.toolName || "Tool"));
  const preview = toolPreview(call, result);
  if (preview) summary.append(element("span", "tool-preview", preview));
  summary.append(element("span", "tool-state", toolState(result, parent)));
  detail.append(summary);
  if (call.arguments !== undefined) detail.append(element("div", "tool-label", "INPUT"), element("pre", "", typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments, null, 2)));
  if (result) {
    detail.append(element("div", "tool-label", "OUTPUT"));
    for (const block of typeof result.content === "string" ? [{ type: "text", text: result.content }] : result.content || []) {
      if (block.type === "text") detail.append(element("pre", "", block.text));
      else renderContent(detail, [block]);
    }
    if (result.details != null) detail.append(element("div", "tool-label", "DETAILS"), element("pre", "", JSON.stringify(result.details, null, 2)));
  }
  return detail;
}

let bashElapsedTimer = null;
function syncBashElapsedTimer(ctx = current) {
  const running = Boolean(ctx?.bash?.running);
  if (running && !bashElapsedTimer) {
    bashElapsedTimer = setInterval(() => {
      if (!current?.bash?.running) {
        clearInterval(bashElapsedTimer); bashElapsedTimer = null; return;
      }
      scheduleRender();
    }, 1000);
  } else if (!running && bashElapsedTimer) {
    clearInterval(bashElapsedTimer); bashElapsedTimer = null;
  }
}

function bashState(bash) {
  if (bash?.running) {
    if (bash.startedAt) {
      const seconds = Math.max(0, Math.floor((Date.now() - bash.startedAt) / 1000));
      return `running · ${seconds}s`;
    }
    return "running";
  }
  if (bash?.cancelled) return "cancelled";
  if (typeof bash?.exitCode === "number" && bash.exitCode !== 0) return `exit ${bash.exitCode}`;
  if (bash?.truncated) return "truncated";
  return "complete";
}

// OpenCode / Claude Code-style shell card: live "running" while output streams,
// then a collapsible command/result after completion.
function renderBashExecution(bash, key) {
  const failed = Boolean(bash?.cancelled || (typeof bash?.exitCode === "number" && bash.exitCode !== 0));
  const detail = element("details", `tool-detail${failed ? " error" : ""}${bash?.running ? " running" : ""}`);
  detail.dataset.detailKey = `bash:${key}`;
  const summary = element("summary", "tool-summary");
  const prefix = bash?.excludeFromContext ? "!!" : "!";
  summary.append(element("span", "tool-name", "Shell"));
  summary.append(element("span", "tool-preview", `${prefix}${bash?.command || ""}`));
  summary.append(element("span", "tool-state", bashState(bash)));
  detail.append(summary);
  detail.append(element("div", "tool-label", "COMMAND"), element("pre", "", `${prefix}${bash?.command || ""}`));
  if (bash?.output || bash?.running) {
    detail.append(element("div", "tool-label", "OUTPUT"), element("pre", "", bash?.output || ""));
  }
  if (bash?.fullOutputPath) {
    detail.append(element("div", "tool-label", "FULL OUTPUT"), element("pre", "", bash.fullOutputPath));
  }
  if (bash?.running) detail.open = true;
  return detail;
}

// Keep live transcript nodes mounted: replacing the tree on every token resets
// disclosure layout, image loading, selection and browser scroll anchoring.
function patchTranscript(parent, next) {
  const key = (node) => node?.nodeType === 1 ? node.dataset.detailKey || node.dataset.messageKey || "" : "";
  let cursor = parent.firstChild;
  for (const fresh of [...next.childNodes]) {
    if (key(fresh) && key(cursor) !== key(fresh)) {
      const match = [...parent.childNodes].find((node) => key(node) === key(fresh));
      if (match) { parent.insertBefore(match, cursor); cursor = match; }
      else { parent.insertBefore(fresh, cursor); continue; }
    }
    if (!cursor) { parent.append(fresh); continue; }
    const old = cursor;
    cursor = old.nextSibling;
    if (old.nodeType !== fresh.nodeType || old.nodeName !== fresh.nodeName || key(old) !== key(fresh)) {
      parent.replaceChild(fresh, old);
    } else if (old.nodeType === 3) {
      if (old.data !== fresh.data) old.data = fresh.data;
    } else if (old.nodeType === 1) {
      // These controls have closures over the rendered message/code. Use fresh
      // handlers rather than retaining ones that would copy an earlier delta.
      if (fresh.classList.contains("message-actions") || fresh.classList.contains("file-download") || fresh.classList.contains("file-preview-button") || fresh.classList.contains("changes-card") || (fresh.classList.contains("code-block") && !old.isEqualNode(fresh))) {
        parent.replaceChild(fresh, old);
        continue;
      }
      for (const attr of [...old.attributes]) if (!fresh.hasAttribute(attr.name)) old.removeAttribute(attr.name);
      for (const attr of fresh.attributes) if (old.getAttribute(attr.name) !== attr.value) old.setAttribute(attr.name, attr.value);
      patchTranscript(old, fresh);
    }
  }
  while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
}
let transcriptContext = null;
function openTranscriptDetails(root) {
  return new Set([...root.querySelectorAll("details[open]")].map((node) => node.dataset.detailKey));
}
function renderMessages() {
  const ctx = current, root = $("messages");
  const retry = $("retry-status");
  retry.textContent = retryLabel(ctx?.retry);
  retry.hidden = !retry.textContent;
  retry.classList.toggle("error", ["failed", "exhausted"].includes(ctx?.retry?.phase));
  const contextChanged = transcriptContext !== ctx;
  let saved;
  if (contextChanged) {
    root.replaceChildren(); transcriptContext = ctx;
    if (ctx) {
      const view = ctx.record.transcriptView;
      delete ctx.record.transcriptView;
      if (view && view.nativeId === ctx.meta.nativeSessionId) saved = view;
    }
    followBottom = saved?.followBottom ?? true;
  }
  const next = document.createElement("div");
  const open = saved?.open ?? openTranscriptDetails(root);
  const previousTop = saved?.top ?? conversation.scrollTop;
  if (!ctx) { $("welcome").hidden = false; return; }
  const messages = visibleMessages(ctx.record.messages, ctx.partial);
  const results = new Map(ctx.tools);
  for (const message of messages) if (message.role === "toolResult") results.set(message.toolCallId, message);
  const shown = new Set();
  let previousMessage = null, previousArticle = null;
  const turnChanges = createChangeAccumulator();
  let turnKey = "start";
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "toolResult") continue;
    if (message.role === "user") {
      flushFileChanges(ctx, next, turnChanges, turnKey);
      turnKey = messageKey(message) || `user:${index}`;
    }
    const article = element("article", `message ${message.role === "user" ? "user" : "assistant"}`);
    article.dataset.messageKey = `${message.role}:${index}`;
    const header = element("div", "message-header");
    const speaker = message.role === "user" ? "You" : message.role === "assistant" ? "Pi agent"
      : message.role === "bashExecution" ? "Shell" : message.role === "compactionSummary" ? "Compaction summary" : message.role || "Context";
    header.append(element("span", "avatar", message.role === "user" ? "u" : message.role === "bashExecution" ? "!" : "pi"), element("span", "", speaker));
    if (message.role === "assistant" && message.model) {
      const model = element("span", "message-model", `${message.model}${message.provider ? ` / ${message.provider}` : ""}`);
      model.title = message.responseModel ? `Response model: ${message.responseModel}` : model.textContent;
      header.append(model);
    }
    if (message.timestamp) {
      const date = new Date(message.timestamp);
      if (!Number.isNaN(date.getTime())) { const time = element("time", "", date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })); time.dateTime = date.toISOString(); header.append(time); }
    }
    const body = element("div", "message-content");
    const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content || [];
    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      const block = content[blockIndex];
      if (block.type === "thinking") {
        if (!block.thinking?.trim()) continue;
        const detail = element("details", "thinking"); detail.dataset.detailKey = `thinking:${messageKey(message) || index}:${blockIndex}`;
        detail.append(element("summary", "", "Thinking"), renderMarkdown(block.thinking || "")); body.append(detail);
      } else if (block.type === "toolCall") {
        shown.add(block.id);
        const result = results.get(block.id);
        for (const change of changesFromTool(block, result)) accumulateChange(turnChanges, change);
        body.append(renderTool(block, result, block.id, message));
      } else renderContent(body, [block], message.role === "assistant" ? {
        onFilePreview: (filePath) => downloadWorkspaceFile(ctx, filePath, { preview: true }),
      } : undefined);
    }
    if (message.summary) body.append(renderMarkdown(message.summary));
    if (message.role === "bashExecution") {
      body.append(renderBashExecution(message, messageKey(message) || String(index)));
    }
    if (message.errorMessage || ["error", "aborted"].includes(message.stopReason)) body.append(element("div", "message-error", message.errorMessage || (message.stopReason === "aborted" ? "Response stopped." : "The agent could not complete this response.")));
    if (message.role === "assistant" && message.stopReason === "length" && !message.errorMessage) {
      body.append(element("div", "message-error", "Response incomplete: output token limit reached."));
    }
    if (message.role === "assistant" && !body.childElementCount) continue;
    if (previousArticle && canGroupActions(previousMessage, message)) {
      previousArticle.classList.add("action-group");
      previousArticle.querySelector(".message-content").append(...body.childNodes);
      const fork = previousArticle.querySelector('[data-conversation-action="fork"]');
      if (fork) fork.replaceWith(conversationActionButton(ctx, message, "fork", true));
      previousMessage = message;
      continue;
    }
    article.append(header, body);
    if (["user", "assistant"].includes(message.role)) {
      const actions = element("div", "message-actions");
      const text = messageText(message);
      if (text) {
        const copy = element("button", "text-button", "Copy"); copy.type = "button"; copy.setAttribute("aria-label", `Copy ${message.role === "user" ? "message" : "response"}`);
        copy.addEventListener("click", async () => {
          if (await copyText(text)) {
            if (active(ctx)) showNotice("Copied to clipboard.");
          } else {
            if (!active(ctx)) return;
            $("copy-text").value = text; $("copy-dialog").showModal(); $("copy-text").focus(); $("copy-text").select();
          }
        });
        actions.append(copy);
      }
      actions.append(conversationActionButton(ctx, message, message.role === "user" ? "revert" : "fork"));
      if (actions.childElementCount) article.append(actions);
    }
    next.append(article);
    previousArticle = article; previousMessage = message;
  }
  for (const [id, result] of results) if (!shown.has(id)) {
    const call = { name: result.toolName, arguments: result.args };
    for (const change of changesFromTool(call, result)) accumulateChange(turnChanges, change);
    next.append(renderTool(call, result, id));
  }
  flushFileChanges(ctx, next, turnChanges, turnKey);
  if (ctx.bash?.running) {
    const article = element("article", "message assistant");
    article.dataset.messageKey = "bash:live";
    const header = element("div", "message-header");
    header.append(element("span", "avatar", "!"), element("span", "", "Shell"));
    const body = element("div", "message-content");
    body.append(renderBashExecution(ctx.bash, "live"));
    article.append(header, body);
    next.append(article);
  }
  if (ctx.meta?.status !== "running" && ctx.meta?.stderr) {
    const detail = element("details", "tool-detail"); detail.dataset.detailKey = "stderr";
    detail.append(element("summary", "", "Process diagnostics"), element("pre", "", ctx.meta.stderr)); next.append(detail);
  }
  for (const node of next.querySelectorAll("details")) node.open = open.has(node.dataset.detailKey);
  // Keep the in-flight shell card expanded so streamed output stays visible.
  for (const node of next.querySelectorAll("details.tool-detail.running")) node.open = true;
  patchTranscript(root, next);
  const welcome = $("welcome");
  const showingWelcome = !root.childElementCount;
  const resetWelcome = contextChanged || welcome.hidden;
  welcome.hidden = !showingWelcome;
  if (phoneLayout.matches && showingWelcome) conversation.scrollTop = resetWelcome ? 0 : previousTop;
  else if (followBottom) conversation.scrollTop = conversation.scrollHeight;
  else conversation.scrollTop = previousTop;
  $("jump-latest").hidden = followBottom || !root.childElementCount;
}
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => { renderPending = false; renderMessages(); updateControls(); });
}
function promptHistory(ctx) {
  const nativeId = ctx.meta.nativeSessionId;
  if (!ctx.record.promptRecall || ctx.record.promptRecall.nativeId !== nativeId) {
    ctx.record.promptRecall = { nativeId, history: createPromptHistory() };
  }
  const history = ctx.record.promptRecall.history;
  // A reactivated runtime can have new metadata but an old cached transcript
  // until its initial snapshot settles. Never seed recall across that boundary.
  if (ctx.record.messagesNativeId === nativeId) history.sync(ctx.record.messages);
  return history;
}
function recallPrompt(event) {
  const ctx = current, input = $("prompt");
  if (!ctx || !ctx.ready || $("composer").hidden || !$("command-suggestions").hidden
    || ctx.record.sending || ctx.record.readingImages || !canNavigatePromptHistory(event, input)) return false;
  const text = promptHistory(ctx).navigate(event.key === "ArrowUp" ? "older" : "newer", input.value);
  if (text === null) return false;
  event.preventDefault();
  ctx.record.draft.text = text; ctx.record.draft.version++;
  // Recalled slash commands remain editable text, not a new menu selection.
  dismissedCommands = `${ctx.id}:${text}`;
  setComposerCompact(false); restoreDraft();
  const caret = event.key === "ArrowUp" ? 0 : text.length;
  input.setSelectionRange(caret, caret);
  return true;
}
function restoreDraft() {
  $("prompt").value = current?.record.draft.text || "";
  $("attachments").replaceChildren();
  for (const image of current?.record.draft.images || []) {
    const attachment = element("div", "attachment");
    const preview = element(image.type === "file" ? "span" : "img");
    if (image.type === "file") preview.textContent = "FILE";
    else { preview.src = imageSource(image); preview.alt = image.name; }
    const remove = element("button", "icon-button", "\u00d7"); remove.type = "button"; remove.setAttribute("aria-label", `Remove ${image.name}`);
    const ctx = current;
    remove.addEventListener("click", () => {
      if (!active(ctx) || ctx.record.sending) return;
      ctx.record.draft.images = ctx.record.draft.images.filter((item) => item !== image); ctx.record.draft.version++; restoreDraft();
    });
    attachment.append(preview, element("span", "", image.name), remove); $("attachments").append(attachment);
  }
  updateControls();
}

function renderApprovals(ctx) {
  if (!active(ctx)) return;
  const root = $("approvals");
  const focusAnswer = root.contains(document.activeElement) || $("composer").contains(document.activeElement) || document.activeElement === document.body;
  const pending = new Map((ctx.meta.pendingUi || []).filter((request) => dialogMethods.has(request.method)).map((request) => [request.id, request]));
  for (const card of [...root.children]) if (!pending.has(card.dataset.id)) card.remove();
  for (const [id, request] of pending) {
    if ([...root.children].some((card) => card.dataset.id === id)) continue;
    const card = element("form", "approval"); card.dataset.id = id;
    card.append(element("span", "approval-type", `AGENT REQUEST / ${request.method.toUpperCase()}`), element("h3", "", request.title || "Your input is needed"));
    if (request.message) card.append(element("p", "", request.message));
    let input;
    if (request.method !== "confirm") {
      input = element(request.method === "select" ? "select" : request.method === "editor" ? "textarea" : "input");
      input.setAttribute("aria-label", request.title || "Your response");
      if (request.method === "select") for (const value of request.options || []) { const option = element("option", "", value); option.value = value; input.append(option); }
      input.value = ctx.record.uiDrafts.get(id) ?? request.prefill ?? (request.method === "select" ? request.options?.[0] || "" : "");
      if (request.placeholder) input.placeholder = request.placeholder;
      input.addEventListener("input", () => ctx.record.uiDrafts.set(id, input.value)); card.append(input);
      // The workflow tool follows this exact choice with an input request. Advance
      // immediately so choosing Other opens its typing box, not another Submit step.
      if (request.method === "select" && request.options?.at(-1) === `${request.options.length}. Other (type an answer)`) {
        input.addEventListener("change", () => {
          if (input.value === request.options.at(-1)) answer({ id, value: input.value });
        });
      }
    }
    const actions = element("div", "approval-actions");
    if (request.timeout) actions.append(element("span", "approval-expiry", "Time-limited request"));
    const cancel = element("button", "", "Cancel"); cancel.type = "button";
    cancel.addEventListener("click", () => answer({ id, cancelled: true })); actions.append(cancel);
    if (request.method === "confirm") {
      const deny = element("button", "", "Decline"); deny.type = "button";
      deny.addEventListener("click", () => answer({ id, confirmed: false })); actions.append(deny);
    }
    const accept = element("button", "approve", request.method === "confirm" ? "Confirm" : "Submit"); accept.type = "submit"; actions.append(accept);
    card.append(actions); root.append(card);
    if (focusAnswer && root.firstElementChild === card) (input || accept).focus();
    card.addEventListener("submit", (event) => { event.preventDefault(); answer(request.method === "confirm" ? { id, confirmed: true } : { id, value: input.value }); });
    async function answer(body) {
      if (!canWrite(ctx, "ui") || card.dataset.busy === "true") return;
      card.dataset.busy = "true"; updateControls();
      try {
        await api.request(path(ctx, "/ui"), { body, nativeSessionId: ctx.state.sessionId || ctx.meta.nativeSessionId, signal: auth.signal });
        if (!active(ctx)) return;
        ctx.uiRevision++;
        ctx.record.uiDrafts.delete(id);
        ctx.meta.pendingUi = ctx.meta.pendingUi.filter((item) => item.id !== id); renderApprovals(ctx);
      } catch (error) {
        if (!active(ctx)) return;
        if (error.code === "ui_request_not_found") {
          // Expiry or another client's reply won the race. Never retry an answer.
          ctx.uiRevision++;
          ctx.record.uiDrafts.delete(id);
          ctx.meta.pendingUi = (ctx.meta.pendingUi || []).filter((item) => item.id !== id);
          renderApprovals(ctx);
          showNotice("This request expired or was already answered. Refreshing pending requests.");
        } else report(error, ctx, { write: true, ambiguous: true });
      }
      finally {
        if (active(ctx)) { card.dataset.busy = "false"; updateControls(); requestRefresh(ctx); }
      }
    }
  }
  updateControls();
}

function applyMeta(ctx, meta) {
  if (ctx.meta?.nativeSessionId && ctx.meta.nativeSessionId !== meta.nativeSessionId) {
    delete ctx.record.paneState; ctx.restorePane = false;
    closeSubagentPane();
    if (browserBinding?.ctx === ctx) closeContextPane();
    cancelModels(ctx); ctx.modelsRequested = true; ctx.record.models = [];
    ctx.record.messages = []; ctx.record.messagesNativeId = null; delete ctx.record.promptRecall;
    invalidateTranscript(ctx.record);
    ctx.partial = null; ctx.bash = null; ctx.tools.clear(); ctx.record.uiDrafts.clear();
    ctx.state = {}; ctx.stateRevision++; ctx.uiRevision++;
    ctx.commands = undefined; ctx.commandError = null; ctx.thinkingCatalog = null;
    renderMessages();
  }
  ctx.meta = meta;
  if (ctx.record.compactionRequest) reconcileCompaction(ctx);
  if (ctx.record.promptRequest) reconcilePrompt(ctx);
  const index = sessions.findIndex((session) => session.id === ctx.id);
  if (index >= 0) sessions[index] = meta;
  renderApprovals(ctx); renderSessions();
}
async function snapshot(ctx, initial = false) {
  // Capture the cursor BEFORE snapshot RPCs. Anything racing them is replayed.
  const uiRevision = ctx.uiRevision;
  const fastModeRefresh = ctx.fastModeRefresh;
  let { session: meta } = await api.request(path(ctx), { signal: ctx.controller.signal });
  while (meta.conversationReplacing && active(ctx)) {
    cancelModels(ctx);
    ctx.replacing = true; updateControls();
    await new Promise((resolve) => setTimeout(resolve, 150));
    ({ session: meta } = await api.request(path(ctx), { signal: ctx.controller.signal }));
  }
  if (!active(ctx)) return null;
  ctx.replacing = false;
  const cursor = eventCursor(meta.latestEventId);
  if (cursor === null) throw new ApiError("The runtime must expose latestEventId in session metadata for safe streaming.", 409, "missing_cursor");
  if (uiRevision !== ctx.uiRevision) {
    meta.pendingUi = ctx.meta.pendingUi;
    ctx.refreshAgain = true;
  }
  if (ctx.fastModeRefresh === fastModeRefresh) ctx.fastModeRefresh = null;
  applyMeta(ctx, meta);
  const cached = transcriptCursor(ctx.record, meta);
  if (initial && meta.status === "running") setNetwork("reconnecting", meta.activity === "starting" ? "Starting agent" : cached === null ? "Syncing conversation" : "Catching up");
  if (meta.status !== "running") { ctx.ready = true; ctx.state.isStreaming = false; renderMessages(); updateControls(); return cursor; }
  const revision = ctx.stateRevision, messagesNativeId = ctx.meta.nativeSessionId;
  const transcriptRevision = ctx.record.transcriptRevision || 0;
  const [messages, state] = await Promise.all([
    cached === null ? rpc(ctx, { type: "get_messages" }) : null,
    rpc(ctx, { type: "get_state" }),
  ]);
  if (!active(ctx) || ctx.replacing) return null;
  if (cached === null) {
    ctx.record.messages = messages?.messages || [];
    ctx.record.messagesNativeId = messagesNativeId;
    if (transcriptRevision === (ctx.record.transcriptRevision || 0)) ctx.record.transcriptCursor = cursor;
    else { invalidateTranscript(ctx.record); ctx.refreshAgain = true; }
  }
  if (initial) ctx.replayUntil = cached !== null && cached < cursor ? cursor : null;
  const freshState = initial || revision === ctx.stateRevision;
  if (freshState) ctx.state = state || {};
  if (ctx.partial && ctx.record.messages.some((message) => messageKey(message) && messageKey(message) === messageKey(ctx.partial))) ctx.partial = null;
  for (const message of ctx.record.messages) if (message.role === "toolResult") ctx.tools.delete(message.toolCallId);
  ctx.ready = ctx.replayUntil == null;
  if (freshState) refreshThinkingLevels(ctx, initial);
  if (initial || ctx.modelsRequested) { const force = ctx.forceModelsRequested; ctx.modelsRequested = false; ctx.forceModelsRequested = false; refreshModels(ctx, force); }
  renderModels(ctx); renderSessions(); scheduleRender();
  return initial && cached !== null ? cached : cursor;
}
function requestRefresh(ctx) {
  if (!active(ctx)) return;
  ctx.refreshAgain = true;
  if (ctx.record.conversationBusy) return;
  if (ctx.refreshTimer || ctx.refreshing || ctx.connecting || ctx.replayUntil != null) return;
  ctx.refreshTimer = setTimeout(async () => {
    ctx.refreshTimer = null;
    if (!active(ctx)) return;
    if (ctx.record.conversationBusy) return;
    ctx.refreshAgain = false; ctx.refreshing = true;
    try { await snapshot(ctx); }
    catch (error) {
      if (active(ctx)) {
        if (error.code === "conversation_locked") ctx.refreshAgain = true;
        else { report(error, ctx); ctx.online = false; ctx.streamController?.abort(); }
      }
    } finally {
      ctx.refreshing = false;
      if (ctx.refreshAgain && active(ctx)) requestRefresh(ctx);
    }
  }, 100);
}
function handleEvent(ctx, frame) {
  if (!active(ctx) || ctx.reset || ctx.streamController.signal.aborted) return;
  if (frame.event === "reset") { invalidateTranscript(ctx.record); ctx.reset = true; ctx.streamController.abort(); return; }
  if (frame.event !== "pi") return;
  try {
    const cursor = eventCursor(frame.id);
    if (cursor === null) throw new ApiError("The event stream contained an invalid cursor.");
    if (cursor <= ctx.cursor) return;
    if (cursor !== ctx.cursor + 1) throw new ApiError("The event stream missed conversation events.");
    let event;
    try { event = JSON.parse(frame.data); } catch { throw new ApiError("The event stream contained invalid JSON."); }
    if (!event || typeof event !== "object" || typeof event.type !== "string") throw new ApiError("The event stream contained an invalid event.");
    ctx.cursor = cursor;
    applyTranscriptEvent(ctx.record, event, cursor);
    handleSessionEvent(ctx, event);
    if (!ctx.reset && ctx.replayUntil != null && cursor >= ctx.replayUntil) {
      ctx.replayUntil = null;
      // Replay can contain older queue/state events. Reconcile lightweight state
      // once more before enabling writes; never fetch history just for this.
      ctx.ready = false;
      requestRefresh(ctx);
    }
  } catch (error) {
    invalidateTranscript(ctx.record); ctx.reset = true; ctx.streamController.abort();
    throw error;
  }
}
function handleSessionEvent(ctx, event) {
  const type = event.type;
  if (["auto_retry_start", "auto_retry_end", "message_start", "message_end", "agent_settled"].includes(type)) {
    if (type === "agent_settled") ctx.usageDirty = true;
    ctx.retry = retryState(ctx.retry, event);
    scheduleRender();
  }
  if (type === "message_start" || type === "message_update") {
    ctx.partial = updatePartial(ctx.partial, event);
    ctx.state.isStreaming = true; ctx.stateRevision++;
    scheduleRender();
  } else if (type === "message_end") {
    if (event.message?.role === "assistant") ctx.partial = null;
    scheduleRender(); requestRefresh(ctx);
  } else if (type === "agent_start") {
    ctx.state.isStreaming = true; ctx.stateRevision++; updateControls();
  } else if (["agent_end", "agent_settled", "turn_end"].includes(type)) {
    requestRefresh(ctx);
  } else if (type?.startsWith("tool_execution_")) {
    // Nested calls belong to their parent (e.g. bulk_edit), not the transcript.
    // Retaining them here creates orphan rows and double-counts file changes;
    // get_messages never includes nested results to prune them on refresh.
    if (event.parentToolCallId) return;
    const previous = ctx.tools.get(event.toolCallId) || {};
    const result = event.result || event.partialResult || {};
    ctx.tools.set(event.toolCallId, { ...previous, ...result, toolName: event.toolName || previous.toolName, args: event.args || previous.args, running: type !== "tool_execution_end", isError: event.isError || false });
    if (type === "tool_execution_end") requestRefresh(ctx);
    scheduleRender();
  } else if (type === "bash_execution_update") {
    const previous = ctx.bash || { command: "", output: "", running: true };
    ctx.bash = {
      ...previous,
      output: `${previous.output || ""}${typeof event.delta === "string" ? event.delta : ""}`,
      running: true,
    };
    scheduleRender();
  } else if (type === "queue_update") {
    ctx.state.pendingMessageCount = (event.steering?.length || 0) + (event.followUp?.length || 0); ctx.stateRevision++; updateControls();
  } else if (type === "extension_ui_request") {
    // Metadata, not replay, decides which dialogs are still pending.
    if (dialogMethods.has(event.method)) { ctx.uiRevision++; requestRefresh(ctx); }
    else if (event.method === "notify") showNotice(event.message || "Agent notification", event.notifyType === "error");
    else if (event.method === "setStatus" && ["agentbox-auto", "agentbox-fast", "agentbox-default-model"].includes(event.statusKey)) requestRefresh(ctx);
  } else if (type === "supervisor") {
    if (["conversation_replacing", "conversation_source_exited"].includes(event.event)) {
      cancelModels(ctx);
      ctx.replacing = true; ctx.ready = false; ctx.stateRevision++; ctx.uiRevision++;
      ctx.reset = true; ctx.streamController.abort(); updateControls();
    } else if (["conversation_changed", "conversation_replace_failed"].includes(event.event)) {
      cancelModels(ctx);
      ctx.ready = false; ctx.reset = true; ctx.streamController.abort(); updateControls();
    } else if (["extension_ui_expired", "extension_ui_resolved"].includes(event.event)) {
      ctx.uiRevision++;
      ctx.meta.pendingUi = (ctx.meta.pendingUi || []).filter((item) => item.id !== event.id);
      ctx.record.uiDrafts.delete(event.id); renderApprovals(ctx); requestRefresh(ctx);
      if (event.event === "extension_ui_expired") showNotice("An agent request expired before it was answered.");
    } else if (["child_exit", "protocol_error"].includes(event.event)) {
      ctx.ready = false; ctx.online = false; ctx.state.isStreaming = false; ctx.stateRevision++;
      showNotice(event.error || "The agent process has ended. Resume a saved session to continue.", true);
      ctx.streamController.abort(); updateControls();
    }
  } else if (type === "response" && ["set_model", "cycle_model", "set_context_window", "set_thinking_level", "cycle_thinking_level", "set_session_name", "abort", "abort_bash", "bash", "compact", "prompt", "steer", "follow_up", "clear_queue"].includes(event.command)) {
    if (["set_model", "cycle_model", "set_context_window", "set_thinking_level", "cycle_thinking_level"].includes(event.command)) ctx.stateRevision++;
    if (["set_model", "cycle_model"].includes(event.command)) ctx.thinkingCatalog = null;
    if (["bash", "abort_bash"].includes(event.command)) ctx.bash = null;
    updateControls(); requestRefresh(ctx);
  } else if (type === "extension_error") {
    showNotice(event.error || event.errorMessage || "An extension failed.", true);
  } else if (type === "auto_retry_end") {
    requestRefresh(ctx);
  } else if (type?.includes("compaction")) requestRefresh(ctx);
}

async function runSession(ctx) {
  let failures = 0;
  while (active(ctx)) {
    clearTimeout(ctx.refreshTimer); ctx.refreshTimer = null;
    cancelModels(ctx);
    // Snapshots do not include retry history. Do not carry live retry claims
    // across a reconnect cursor that may skip the corresponding end event.
    ctx.retry = null; scheduleRender();
    ctx.connecting = true; ctx.online = false; ctx.ready = false; ctx.replayUntil = null; ctx.partial = null; ctx.bash = null; ctx.tools.clear();
    setNetwork("reconnecting", failures ? "Reconnecting" : "Connecting"); updateControls();
    try {
      // Do not overlap a reconnect snapshot with a snapshot started by the old stream.
      while (ctx.refreshing && active(ctx)) await new Promise((resolve) => setTimeout(resolve, 25));
      if (!active(ctx)) return;
      ctx.cursor = await snapshot(ctx, true);
      if (!active(ctx)) return;
      if (ctx.meta.status !== "running") { ctx.online = true; setNetwork("online", "Connected"); updateControls(); return; }
      ctx.connecting = false;
      ctx.streamController = new AbortController();
      let openedAt = 0;
      const abortStream = () => ctx.streamController.abort();
      ctx.controller.signal.addEventListener("abort", abortStream, { once: true });
      try {
        await api.events(`${path(ctx, "/events")}?after=${ctx.cursor}`, {
          signal: ctx.streamController.signal,
          onOpen: () => { if (active(ctx)) { ctx.online = true; openedAt = Date.now(); setNetwork("online", "Connected"); updateControls(); if (ctx.refreshAgain) requestRefresh(ctx); } },
          onEvent: (frame) => handleEvent(ctx, frame),
        });
      } finally {
        ctx.controller.signal.removeEventListener("abort", abortStream);
        if (openedAt && Date.now() - openedAt > 10_000) failures = 0;
      }
    } catch (error) {
      if (!active(ctx)) return;
      if (error.code === "conversation_locked") { ctx.reset = true; await new Promise((resolve) => setTimeout(resolve, 150)); continue; }
      if ([401, 403, 404, 409, 413].includes(error.status)) {
        if (browserBinding?.ctx === ctx) closeContextPane();
        ctx.online = false; report(error, ctx); setNetwork("", "Access unavailable"); updateControls(); return;
      }
      if (!ctx.reset && error.name !== "AbortError") showNotice(`${error.message || "The connection was interrupted."} Check your secure network/VPN. Reconnecting without resending prompts.`, true);
    } finally { ctx.connecting = false; }
    if (!active(ctx)) return;
    ctx.online = false; updateControls();
    if (ctx.reset) { ctx.reset = false; continue; }
    setNetwork("reconnecting", navigator.onLine ? "Reconnecting" : "Offline");
    const delay = Math.min(15_000, 750 * 2 ** Math.min(failures++, 5));
    await waitForReconnect(delay, ctx.controller.signal).catch(() => {});
  }
}
function conversationActionButton(ctx, message, action, grouped = false) {
  const button = element("button", "text-button", action === "revert" ? "Revert" : "Fork");
  button.type = "button"; button.dataset.conversationAction = action;
  button.title = action === "revert" ? "Return to before this message. Files are not undone."
    : grouped ? "Branch after the last agent action in this group, including it. Files are not undone."
    : "Branch after this agent response, including it. Files are not undone.";
  button.addEventListener("click", () => openConversationAction(ctx, message, action));
  button.disabled = !canChangeConversation(ctx);
  return button;
}
async function openConversationAction(ctx, message, action) {
  if (!canChangeConversation(ctx)) return;
  ctx.record.conversationBusy = true; updateControls();
  try {
    while (ctx.refreshing && active(ctx)) await new Promise((resolve) => setTimeout(resolve, 25));
    if (!active(ctx)) return;
    const snapshot = await api.request(path(ctx, "/conversation"), { signal: ctx.controller.signal });
    if (!active(ctx)) return;
    const entryId = messageEntry(message, snapshot.messages);
    if (!entryId || snapshot.nativeSessionId !== ctx.meta.nativeSessionId) throw new ApiError("This message could not be matched safely. Refresh the conversation and try again.", 409, "conversation_stale");
    conversationTarget = { ctx, action, entryId, expectedNativeSessionId: snapshot.nativeSessionId, expectedLeafId: snapshot.leafId };
    $("conversation-action-title").textContent = action === "revert" ? "Revert to this message?" : "Fork from this message?";
    $("conversation-action-description").textContent = action === "revert"
      ? "Switch this session to the history before this message. The original history stays available to resume."
      : "Create a separate session with the history through this agent response, including it. The original session stays open.";
    $("conversation-action-draft-help").textContent = action === "revert"
      ? "The selected message and its images become an unsent draft, replacing this session's current draft."
      : "The new session starts with an empty draft. Your original session's draft is preserved.";
    $("conversation-action-preview").textContent = messageText(message).slice(0, 1000) || (action === "fork" ? "Agent action or thinking (included in fork)" : "Image attachment");
    $("confirm-conversation-action").textContent = action === "revert" ? "Revert conversation" : "Create fork";
    $("conversation-action-dialog").showModal(); $("cancel-conversation-action").focus();
  } catch (error) { report(error, ctx); }
  finally { ctx.record.conversationBusy = false; if (active(ctx)) { updateControls(); requestRefresh(ctx); } }
}

// One entry point opens a preview with a download action in its header.
const openFileButton = element("button", "text-button", "Open file…");
openFileButton.id = "open-file"; openFileButton.type = "button"; openFileButton.disabled = true;
openFileButton.title = "Preview or download a workspace file (maximum 16 MiB)";
$("export-conversation").before(openFileButton);
openFileButton.addEventListener("click", () => {
  const ctx = current;
  if (!canDownloadFile(ctx) || ctx.record.downloading) return;
  const filePath = window.prompt("Preview or download a file (maximum 16 MiB). Enter a workspace path or a sandbox output path under /mnt/data. Symlinks and private /tmp files are not supported:");
  if (filePath?.trim()) downloadWorkspaceFile(ctx, filePath.trim(), { preview: true });
});
$("copy-context-file").addEventListener("click", async () => {
  const text = contextText, ownRevision = contextRevision;
  if (text === null) return;
  const copied = await copyText(text);
  if (ownRevision !== contextRevision) return;
  if (copied) showNotice("Preview content copied.");
  else {
    $("copy-text").value = text; $("copy-dialog").showModal();
    $("copy-text").focus(); $("copy-text").select();
  }
});
$("download-context-file").addEventListener("click", () => {
  if (previewBinding?.blob && canDownloadFile(previewBinding.ctx)) saveDownload(previewBinding.blob, previewBinding.filename);
});
async function downloadWorkspaceFile(ctx, filePath, { preview = false } = {}) {
  if (!canDownloadFile(ctx) || ctx.record.downloading) return false;
  const nativeId = ctx.meta.nativeSessionId, ownSelection = selection, ownEpoch = epoch;
  if (preview) {
    closeContextPane();
    previewBinding = { ctx, nativeId, blob: null, filename: filePath };
    const pane = $("context-pane");
    pane.dataset.mode = "workspace-file";
    pane.setAttribute("aria-label", "File preview");
    $("close-context-pane").setAttribute("aria-label", "Close file preview");
    $("context-pane-path").textContent = pathBreadcrumb(filePath);
    $("context-pane-path").title = filePath;
    $("download-context-file").hidden = false;
    $("context-pane-body").replaceChildren(element("p", "context-pane-empty", "Loading file preview…"));
    revealContextPane();
  }
  const ownPane = contextRevision;
  const valid = () => active(ctx) && selection === ownSelection && epoch === ownEpoch
    && ctx.meta.nativeSessionId === nativeId && canDownloadFile(ctx)
    && (!preview || contextRevision === ownPane);
  ctx.record.downloading = true; updateControls(); scheduleRender();
  try {
    const saved = await fetchDownload({ request: (url, options) => api.request(url, options),
      sessionId: ctx.id, nativeSessionId: nativeId, path: filePath, signal: ctx.controller.signal, valid,
      ...(preview ? { save: async (blob, filename) => {
        const result = await createFilePreview(blob, filename, { renderMarkdown, valid });
        if (!valid()) { result.dispose(); return; }
        filePreview = result; previewBinding = { ctx, nativeId, blob, filename };
        contextText = result.text ?? null;
        $("copy-context-file").hidden = contextText === null;
        $("copy-context-file").textContent = result.truncated ? "Copy preview" : "Copy content";
        $("context-pane-body").replaceChildren(result.node);
        $("download-context-file").disabled = false;
        $("download-context-file").title = `Download ${filename}`;
      } } : {}) });
    if (saved) showNotice(preview ? "File preview opened. Workspace files may contain sensitive data." : "File downloaded. Workspace files may contain sensitive data.");
    return saved;
  } catch (error) {
    if (valid()) {
      if (preview) $("context-pane-body").replaceChildren(element("p", "context-pane-empty", error.message || "File preview unavailable."));
      report(error, ctx);
    }
    return false;
  }
  finally {
    ctx.record.downloading = false;
    if (active(ctx)) { updateControls(); scheduleRender(); }
  }
}

$("export-conversation").addEventListener("click", async () => {
  const ctx = current;
  if (!canExportConversation(ctx)) return;
  const nativeId = ctx.meta.nativeSessionId;
  ctx.record.exporting = true; ctx.record.conversationBusy = true; updateControls();
  try {
    const snapshot = await api.request(path(ctx, "/export"), { signal: ctx.controller.signal });
    if (!active(ctx)) return;
    if (snapshot.nativeSessionId !== nativeId) throw new ApiError("The conversation changed. Refresh before exporting.", 409, "conversation_stale");
    const blob = new Blob([JSON.stringify(snapshot, null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = `conversation-${nativeId}.json`;
    document.body.append(link);
    try { link.click(); }
    finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
    showNotice("Conversation exported. The file may contain sensitive messages, tool output, and embedded attachments.");
  } catch (error) { if (active(ctx)) report(error); }
  finally {
    ctx.record.exporting = false; ctx.record.conversationBusy = false;
    if (active(ctx)) { updateControls(); requestRefresh(ctx); }
  }
});

$("cancel-conversation-action").addEventListener("click", () => { conversationTarget = null; $("conversation-action-dialog").close(); });
$("conversation-action-dialog").addEventListener("cancel", () => { conversationTarget = null; });
$("conversation-action-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const target = conversationTarget;
  conversationTarget = null; $("conversation-action-dialog").close();
  if (!target || !canChangeConversation(target.ctx)) return;
  const { ctx, ...body } = target, ownEpoch = epoch, ownSelection = selection, version = ctx.record.draft.version;
  ctx.record.conversationBusy = true; updateControls();
  try {
    while (ctx.refreshing && active(ctx)) await new Promise((resolve) => setTimeout(resolve, 25));
    if (!active(ctx)) return;
    const result = await api.request(path(ctx, "/conversation"), { body, signal: auth.signal });
    if (ownEpoch !== epoch) return;
    const destination = record(result.session.id);
    destination.messages = []; destination.uiDrafts.clear(); destination.notice = null;
    if (destination !== ctx.record || destination.draft.version === version) {
      destination.draft = { text: result.draft.text, images: result.draft.images.map((image, index) => ({ ...image, name: `Restored image ${index + 1}` })), version: destination.draft.version + 1 };
    }
    const index = sessions.findIndex((session) => session.id === result.session.id);
    if (index < 0) sessions.push(result.session); else sessions[index] = result.session;
    if (selection === ownSelection && active(ctx)) activate(result.session, { reconnect: true });
    refreshSessions();
  } catch (error) {
    if (ownEpoch !== epoch) return;
    const uncertain = !error.status || error.status >= 500;
    const message = `${error.message}${uncertain ? " The conversation change may have completed. Nothing was retried; refresh the session list and inspect history before trying again." : ""}`;
    ctx.record.notice = { message, error: true };
    report(new ApiError(message, error.status, error.code), ctx);
  } finally {
    ctx.record.conversationBusy = false;
    if (current?.record === ctx.record) { updateControls(); requestRefresh(current); }
  }
});
$("close-copy").addEventListener("click", () => $("copy-dialog").close());
function closeMobileTabs() {
  $("tabs-dialog").close();
}
function renderMobileTabs() {
  const root = $("mobile-tabs"), dialog = $("tabs-dialog"), toggle = $("open-tabs");
  toggle.disabled = !openTabs.length;
  $("open-tabs-count").textContent = String(openTabs.length);
  toggle.setAttribute("aria-label", `Open tabs (${openTabs.length})`);
  toggle.dataset.attention = String(openTabs.some((id) => ["waiting_action", "waiting_reply", "finished"].includes(attention.activity(sessions.find((session) => session.id === id)))));
  if (!dialog.open) return;
  if (!openTabs.length) { closeMobileTabs(); return; }
  const focused = root.contains(document.activeElement) ? {
    id: document.activeElement.closest(".mobile-tab-row")?.dataset.id,
    close: document.activeElement.classList.contains("mobile-tab-close"),
    index: [...root.children].indexOf(document.activeElement.closest(".mobile-tab-row")),
  } : null;
  const scroll = root.scrollTop;
  root.replaceChildren();
  for (const id of openTabs) {
    const meta = sessions.find((session) => session.id === id);
    const row = element("div", "mobile-tab-row"); row.dataset.id = id;
    row.dataset.activity = attention.activity(meta); row.setAttribute("role", "listitem");
    row.classList.toggle("active", current?.id === id);
    const select = element("button", "mobile-tab-select"); select.type = "button";
    select.setAttribute("aria-current", current?.id === id ? "page" : "false");
    const symbol = element("span", "session-tab-status"); symbol.setAttribute("aria-hidden", "true");
    const copy = element("span", "mobile-tab-copy");
    copy.append(element("strong", "", displayTitle(meta)), element("small", "", `${current?.id === id ? "Current · " : ""}${meta.profile || "workspace"} · ${activityLabel(meta)}`));
    select.append(symbol, copy);
    select.addEventListener("click", () => { closeMobileTabs(); activate(meta); });
    const close = element("button", "mobile-tab-close", "×"); close.type = "button";
    close.setAttribute("aria-label", `Close tab: ${displayTitle(meta)}`);
    close.title = "Close tab (session keeps running)";
    close.addEventListener("click", () => closeTab(id));
    row.append(select, close); root.append(row);
  }
  if (focused) {
    const row = [...root.children].find((row) => row.dataset.id === focused.id)
      || root.children[Math.min(focused.index, root.children.length - 1)];
    row?.querySelector(focused.close ? ".mobile-tab-close" : ".mobile-tab-select")?.focus({ preventScroll: true });
  }
  root.scrollTop = scroll;
}
$("open-tabs").addEventListener("click", () => {
  if (!phoneLayout.matches || !openTabs.length) return;
  sessionActions(false);
  $("tabs-dialog").showModal();
  $("open-tabs").setAttribute("aria-expanded", "true");
  renderMobileTabs();
  const selected = $("mobile-tabs").querySelector('[aria-current="page"]') || $("mobile-tabs").querySelector(".mobile-tab-select");
  selected?.focus({ preventScroll: true }); selected?.scrollIntoView({ block: "nearest" });
});
$("close-tabs").addEventListener("click", closeMobileTabs);
$("tabs-dialog").addEventListener("close", () => {
  $("open-tabs").setAttribute("aria-expanded", "false");
  $("mobile-tabs").replaceChildren();
  if (phoneLayout.matches) ($("open-tabs").disabled ? $("open-drawer") : $("open-tabs")).focus({ preventScroll: true });
});
$("tabs-dialog").addEventListener("click", (event) => {
  if (event.target !== $("tabs-dialog")) return;
  const rect = event.target.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeMobileTabs();
});
function renderTabs() {
  openTabs = openTabs.filter((id) => sessions.some((session) => session.id === id));
  for (const [id, parked] of parkedBrowserPanes) {
    if (!openTabs.includes(id) || !sessions.some(session => session.id === id && session.nativeSessionId === parked.nativeId && session.status === "running" && !session.conversationReplacing)) discardParkedBrowser(id);
  }
  if (token && !pendingTabs) saveTabs(tabStorage, openTabs, current?.id || null);
  const root = $("session-tabs");
  const signature = JSON.stringify([current?.id, openTabs.map((id) => {
    const meta = sessions.find((session) => session.id === id);
    return [id, displayTitle(meta), meta?.cwd, meta ? attention.activity(meta) : null];
  })]);
  if (signature === tabsSignature) return;
  tabsSignature = signature;
  renderMobileTabs();
  const scroll = root.scrollLeft, changed = root.dataset.active !== (current?.id || "");
  const focused = root.contains(document.activeElement) ? {
    id: document.activeElement.closest(".session-tab")?.dataset.id,
    close: document.activeElement.classList.contains("session-tab-close"),
  } : null;
  root.dataset.active = current?.id || "";
  root.replaceChildren(); root.hidden = !openTabs.length;
  for (const id of openTabs) {
    const meta = sessions.find((session) => session.id === id);
    const activity = attention.activity(meta);
    const status = activityLabel(meta);
    const group = element("div", "session-tab"); group.dataset.id = id;
    group.dataset.activity = activity;
    group.classList.toggle("active", current?.id === id);
    const button = element("button", "session-tab-select");
    button.type = "button"; button.setAttribute("aria-current", current?.id === id ? "page" : "false");
    button.title = `${displayTitle(meta)} — ${status}${meta.cwd ? `\n${meta.cwd}` : ""}`;
    button.setAttribute("aria-label", button.title);
    const symbol = element("span", "session-tab-status", sessionActivitySymbol(activity));
    symbol.setAttribute("aria-hidden", "true");
    button.append(symbol, document.createTextNode(displayTitle(meta)));
    button.addEventListener("click", () => activate(meta));
    button.addEventListener("keydown", (event) => {
      const index = openTabs.indexOf(id);
      const next = event.key === "ArrowRight" ? (index + 1) % openTabs.length
        : event.key === "ArrowLeft" ? (index - 1 + openTabs.length) % openTabs.length
        : event.key === "Home" ? 0 : event.key === "End" ? openTabs.length - 1 : -1;
      if (next >= 0) {
        event.preventDefault(); activate(sessions.find((session) => session.id === openTabs[next]));
        root.querySelectorAll(".session-tab-select")[next]?.focus();
      }
    });
    const close = element("button", "session-tab-close", "×"); close.type = "button";
    close.setAttribute("aria-label", `Close tab: ${displayTitle(meta)}`);
    close.title = "Close tab (session keeps running)";
    close.addEventListener("click", () => closeTab(id));
    group.append(button, close); root.append(group);
    if (focused?.id === id) (focused.close ? close : button).focus({ preventScroll: true });
  }
  root.scrollLeft = scroll;
  if (changed) root.querySelector(".session-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function closeTab(id) {
  const index = openTabs.indexOf(id);
  openTabs = openTabs.filter((value) => value !== id);
  discardParkedBrowser(id);
  if (current?.id === id) {
    closeContextPane({ remember: true });
    current.controller.abort(); clearTimeout(current.refreshTimer); selection++;
    current = null;
    const next = sessions.find((session) => session.id === openTabs[Math.min(index, openTabs.length - 1)]);
    if (next) activate(next);
    else {
      $("approvals").replaceChildren(); $("model").replaceChildren(element("option", "", "No model selected"));
      restoreDraft(); renderMessages(); updateControls(); updateTabTitle(null);
    }
  }
  renderSessions();
}

function activate(meta, { reconnect = false } = {}) {
  if (records.get(meta.id)?.ending) return;
  if (!openTabs.includes(meta.id)) openTabs.push(meta.id);
  updateTabTitle(meta.id);
  // Selecting the current conversation is navigation, not a reconnect request.
  if (!reconnect && current?.id === meta.id && active(current)) { drawer(false); return; }
  // Both foreground recovery and tab switches rebuild the transcript. Capture
  // its layout before closing the pane or clearing the old message nodes.
  if (current) current.record.transcriptView = {
    nativeId: current.meta.nativeSessionId, top: conversation.scrollTop,
    followBottom, open: openTranscriptDetails($("messages")),
  };
  closeContextPane({ remember: true, parkBrowser: true });
  selection++;
  if (current) { current.controller.abort(); clearTimeout(current.refreshTimer); }
  const ctx = { id: meta.id, meta, record: record(meta.id), controller: new AbortController(), state: {}, stateRevision: 0, uiRevision: 0, tools: new Map(), partial: null, bash: null, ready: false, online: false, cursor: 0, restorePane: true };
  const paneWidth = ctx.record.paneState?.width;
  if (paneWidth) $("workspace").style.setProperty("--context-width", paneWidth);
  else $("workspace").style.removeProperty("--context-width");
  ctx.record.models = [];
  current = ctx; setComposerCompact(false);
  if (parkedBrowserPanes.has(ctx.id)) restoreContextPane(ctx);
  rememberRecent(meta);
  if (!reconnect && !readOnly && meta.nativeSessionId && meta.profile) {
    // Selection, not background metadata polling, counts as an open.
    api.request(`/v1/history/${encodeURIComponent(meta.nativeSessionId)}/open?profile=${encodeURIComponent(meta.profile)}`,
      { method: "POST", signal: auth.signal }).catch(error => {
        if (active(ctx) && error.status >= 500) showNotice("Last-opened time could not be saved.", true);
      });
  }
  $("approvals").replaceChildren(); restoreDraft(); renderMessages(); renderSessions(); renderModels(ctx); drawer(false);
  showNotice(ctx.record.notice?.message || "", ctx.record.notice?.error);
  runSession(ctx);
}

async function createSession(body, starter = "") {
  if (createBusy || createDenied || !token) return;
  createBusy = true; const ownEpoch = epoch, ownSelection = selection;
  $("create-session").disabled = true; $("new-error").hidden = true; updateControls(); renderSessions();
  try {
    const { session } = await api.request("/v1/sessions", { body, signal: auth.signal });
    if (ownEpoch !== epoch) return;
    listVersion++;
    if (typeof session.folder === "string") {
      const key = sessionFolderKey(session);
      if (session.folder) sessionFolders.set(key, session.folder); else sessionFolders.delete(key);
      folderOpen.set(`main:project:${session.profile}`, true);
      const parts = session.folder.split("/");
      for (let size = 1; size <= parts.length; size++) {
        folderOpen.set(folderOpenKey("main", parts.slice(0, size).join("/"), session.profile), true);
      }
    }
    sessions = [...sessions.filter((item) => item.id !== session.id), session]; $("new-dialog").close();
    if (ownSelection === selection) {
      if (starter) record(session.id).draft.text = starter;
      activate(session);
      if (starter) $("prompt").focus();
    } else renderSessions();
    // The new row is already available. Avoid scanning native history while
    // Pi is loading the same directory during its cold start.
  } catch (error) {
    if (ownEpoch !== epoch) return;
    if (error.code === "insufficient_scope") {
      if (error.message.includes("sessions:write")) readOnly = true;
      else createDenied = true;
    }
    const message = `${error.message}${!error.status || error.status >= 500 ? " Creation may have succeeded. Refresh the session list before trying again." : ""}`;
    $("new-error").textContent = message; $("new-error").hidden = false;
    report(new ApiError(message, error.status, error.code));
  } finally { if (ownEpoch === epoch) { createBusy = false; $("create-session").disabled = createDenied; updateControls(); renderSessions(); } }
}
async function resume(session) {
  const existing = sessions.find((item) => item.profile === session.profile && item.nativeSessionId === session.id && item.status === "running");
  if (existing) activate(existing);
  else await createSession({ profile: session.profile, resume: session.id });
}
function folderChoicesForProfile(profile) {
  const choices = pinnedFoldersForProfile(pinnedFolders, profile);
  for (const [key, value] of sessionFolders) {
    if (JSON.parse(key)[0] !== profile) continue;
    const parts = value.split("/");
    for (let size = 1; size <= parts.length; size++) choices.add(parts.slice(0, size).join("/"));
  }
  return [...choices].filter(Boolean).sort((a, b) => a.localeCompare(b));
}
function syncNewFolderCreateVisibility({ focus = false } = {}) {
  const creating = $("new-folder").value === CREATE_FOLDER_OPTION;
  $("new-folder-create-wrap").hidden = !creating;
  if (!creating) $("new-folder-create").value = "";
  else if (focus) $("new-folder-create").focus();
}
function renderNewFolderOptions(selected = $("new-folder").value) {
  const choices = folderChoicesForProfile(newTargetProfile);
  const select = $("new-folder");
  const previous = selected ?? select.value;
  const options = [element("option", "", "Ungrouped")];
  options[0].value = "";
  for (const folder of choices) {
    const option = element("option", "", folder);
    option.value = folder;
    options.push(option);
  }
  // Preserve a preselected path that is not yet in the shared choice list.
  if (previous && previous !== CREATE_FOLDER_OPTION && !choices.includes(previous)) {
    const option = element("option", "", previous);
    option.value = previous;
    options.push(option);
  }
  const create = element("option", "", "Create new folder…");
  create.value = CREATE_FOLDER_OPTION;
  options.push(create);
  select.replaceChildren(...options);
  select.value = previous === CREATE_FOLDER_OPTION || choices.includes(previous) || (previous && [...select.options].some((option) => option.value === previous))
    ? previous
    : "";
  if (![...select.options].some((option) => option.value === select.value)) select.value = "";
  $("session-folder-options").replaceChildren(...choices.map((folder) => {
    const option = element("option", "", folder); option.value = folder; return option;
  }));
  syncNewFolderCreateVisibility();
}
function openFolderDialog() {
  if (!token || readOnly) return;
  drawer(false);
  $("folder-error").hidden = true;
  $("folder-name").value = "";
  newTargetProfile = $("profile-filter").value || current?.meta.profile || (profiles.includes("default") ? "default" : profiles[0]);
  renderNewFolderOptions();
  syncNewProjectLabel();
  $("folder-dialog").showModal();
  $("folder-name").focus();
}
function createPinnedFolder(value, profile = newTargetProfile) {
  const folder = normalizeFolder(value);
  if (!folder) throw new Error("Enter a folder name.");
  const targetProfile = profile || $("profile-filter").value || (profiles.includes("default") ? "default" : profiles[0]);
  if (!targetProfile) throw new Error("Choose a project before creating a folder.");
  pinnedFolders = [...pinnedFolders, { profile: targetProfile, folder }];
  for (let size = 1; size <= folder.split("/").length; size++) {
    folderOpen.set(folderOpenKey("main", folder.split("/").slice(0, size).join("/"), targetProfile), true);
  }
  folderOpen.set(`main:project:${targetProfile}`, true);
  savePinnedFolders(preferenceStorage, pinnedFolders);
  renderSessions();
  showNotice(`Folder ${folder} is ready in ${targetProfile}. Drag sessions into it or create one with +.`);
  return folder;
}
function projectLabelText(profile) {
  if (!profile) return "Select a project from the sidebar";
  const cwd = profileRoots.get(profile);
  return cwd ? `${profile} — ${cwd}` : profile;
}
function syncNewProjectLabel() {
  const text = projectLabelText(newTargetProfile || "");
  const newLabel = $("new-project-label");
  if (newLabel) newLabel.textContent = text;
  const folderLabel = $("folder-project-label");
  if (folderLabel) folderLabel.textContent = text;
}
let newSessionStarter = "";
function openNew({ folder, profile, starter = "" } = {}) {
  if (!token || !profiles.length || createDenied || createBusy) return;
  drawer(false);
  newTargetProfile = profile || $("profile-filter").value || current?.meta.profile || (profiles.includes("default") ? "default" : profiles[0]);
  newSessionStarter = starter;
  resources.prepareNew(newTargetProfile);
  const existing = current?.meta.profile === newTargetProfile ? sessionFolders.get(sessionFolderKey(current.meta)) || "" : "";
  const selected = folder ?? (readOnly ? "" : existing);
  $("new-folder-create").value = "";
  renderNewFolderOptions(selected);
  syncNewProjectLabel();
  $("new-error").hidden = true;
  $("new-name").value = "";
  $("new-dialog").showModal();
  $("new-name").focus();
}

// Saved defaults can target a different model: never use the live level catalog.
function defaultThinkingLevels() {
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
}
function renderDefaultThinking(ctx) {
  const root = $("default-thinking"), saved = ctx.meta.defaultModel?.thinkingLevel;
  root.replaceChildren(element("option", "", saved === null ? "Unset (Pi chooses) — select a level" : "Unknown — select a level"));
  root.firstChild.value = "";
  for (const level of defaultThinkingLevels()) {
    const option = element("option", "", level);
    option.value = level;
    root.append(option);
  }
  root.value = defaultThinkingLevels().includes(saved) ? saved : "";
}
function validDefaultSettings(ctx) {
  const model = $("default-model").value;
  return Boolean(ctx?.record.models.some((item) => `${item.provider}/${item.id}` === model))
    && !/\s/.test(model)
    && defaultThinkingLevels().includes($("default-thinking").value)
    && ["on", "off"].includes($("default-auto").value);
}
function renderDefaultModels(ctx, initialize = false) {
  const root = $("default-model"), previous = root.value;
  root.replaceChildren(element("option", "", "Select a model"));
  root.firstChild.value = "";
  for (const model of ctx.record.models) {
    const option = element("option", "", `${model.provider}/${model.id}`);
    option.value = `${model.provider}/${model.id}`;
    root.append(option);
  }
  const saved = ctx.meta.defaultModel?.model;
  root.value = initialize ? (saved ? `${saved.provider}/${saved.id}` : "") : previous;
}
const browserIdleSettings = mountBrowserIdleSettings($, { request: api.request, onUnauthorized: report });
$("settings").addEventListener("click", async () => {
  if (!token) return;
  const ctx = current;
  const hasTarget = canChangeConversation(ctx) && !ctx.record.settingsBusy;
  settingsTarget = hasTarget ? { ctx, nativeId: ctx.meta.nativeSessionId } : null;
  $("conversation-settings").hidden = $("model-visibility-settings").hidden = !hasTarget;
  drawer(false);
  if (hasTarget) {
    $("default-auto").value = typeof ctx.meta.defaultModel?.auto === "boolean" ? (ctx.meta.defaultModel.auto ? "on" : "off") : "";
    $("default-model").value = "";
    $("subagent-cap").value = "";
    $("model-visibility-search").value = "";
    $("model-visibility-status").textContent = "";
    renderModelVisibility(ctx);
    renderDefaultModels(ctx, true);
    // Initialize only on open; metadata/catalog refreshes must preserve this draft.
    renderDefaultThinking(ctx);
  }
  $("settings-dialog").showModal();
  void browserIdleSettings.open();
  updateControls();
  if (hasTarget && ctx.commands === undefined && !ctx.commandLoading) await loadCommands(ctx);
});
$("hide-profile-section").addEventListener("change", () => {
  hideProfile = $("hide-profile-section").checked;
  $("profile-section").hidden = hideProfile;
  try {
    preferenceStorage.setItem(hideProfileKey, String(hideProfile));
    $("sidebar-preference-status").textContent = "Saved in this browser. Hidden Profile shows sessions from all profiles.";
  } catch {
    $("sidebar-preference-status").textContent = "Applied for this page only; browser storage is unavailable.";
  }
  if (hideProfile) {
    $("profile-filter").value = "";
    renderSessions(); refreshSessions();
  }
});
$("model-visibility-search").addEventListener("input", () => {
  if (settingsTarget?.ctx) renderModelVisibility(settingsTarget.ctx);
});
$("show-all-models").addEventListener("click", () => {
  if (!settingsTarget?.ctx) return;
  hiddenModels.clear(); persistModelVisibility(settingsTarget.ctx); renderModelVisibility(settingsTarget.ctx);
});
$("close-settings").addEventListener("click", () => $("settings-dialog").close());
$("settings-dialog").addEventListener("close", () => {
  if ($("settings-dialog").open) return;
  settingsTarget = null;
  browserIdleSettings.close();
});
async function runSettingsCommand(command, args = "", target = settingsTarget) {
  const ctx = target?.ctx, ownEpoch = epoch;
  if (!ctx || target.nativeId !== ctx.meta.nativeSessionId || !canChangeConversation(ctx, { allowStreaming: command === "fast" }) || ctx.record.settingsBusy
    || (command !== "fast" && !ctx.commands?.some((item) => item.name === command))) return;
  if (command === "fast" && (ctx.fastModeRefresh || ctx.meta.fastMode?.available !== true || typeof ctx.meta.fastMode?.enabled !== "boolean")) return;
  // Share the prompt lock without touching the composer draft. Close the modal
  // before dispatch so extension select/confirm requests remain accessible.
  ctx.record.settingsBusy = true; ctx.record.sending = true;
  $("settings-dialog").close();
  updateControls();
  try {
    await rpc(ctx, { type: "prompt", message: `/${command}${args ? ` ${args}` : ""}` }, true, target.nativeId);
  } catch (error) {
    if (ownEpoch === epoch) report(error, ctx, { write: true, command: "prompt", ambiguous: true });
  } finally {
    // Only a metadata read started after the command settles can unlock fast
    // mode. Neither prompt acceptance nor setStatus text confirms the value.
    if (command === "fast") ctx.fastModeRefresh = {};
    ctx.record.settingsBusy = false; ctx.record.sending = false;
    if (ownEpoch === epoch && current?.record === ctx.record) { updateControls(); requestRefresh(current); }
  }
}
$("fast-mode").addEventListener("click", () => {
  const ctx = current;
  if (!ctx) return;
  const target = { ctx, nativeId: ctx.meta.nativeSessionId };
  return runSettingsCommand("fast", ctx.meta.fastMode?.enabled ? "off" : "on", target);
});
for (const id of ["default-model", "default-thinking", "default-auto"]) $(id).addEventListener("change", updateControls);
$("save-defaults").addEventListener("click", () => {
  if (validDefaultSettings(settingsTarget?.ctx)) {
    runSettingsCommand("agentbox-defaults", `save ${$("default-model").value} ${$("default-thinking").value} ${$("default-auto").value}`);
  }
});

$("save-subagent-cap").addEventListener("click", () => {
  const input = $("subagent-cap"), value = input.value;
  input.setCustomValidity(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? "" : "Enter a positive whole number.");
  if (input.reportValidity()) runSettingsCommand("agentbox-subagents", value);
});
$("subagent-cap").addEventListener("input", () => $("subagent-cap").setCustomValidity(""));
$("reset-subagent-cap").addEventListener("click", () => runSettingsCommand("agentbox-subagents", "reset"));
$("show-subagent-cap").addEventListener("click", () => runSettingsCommand("agentbox-subagents"));

function clearSubmittedDraft(ctx, version) {
  const draft = ctx.record.draft;
  if (draft.version !== version) return;
  draft.text = ""; draft.images = []; draft.version++;
  ctx.record.promptRecall?.history.resetNavigation();
  if (current?.record === ctx.record) restoreDraft();
}
function reconcileCompaction(ctx) {
  const pending = ctx.record.compactionRequest, outcome = ctx.meta.compactRpc;
  if (!pending) return;
  if (pending.nativeId !== ctx.meta.nativeSessionId) { delete ctx.record.compactionRequest; return; }
  if (pending.id !== outcome?.id || !["succeeded", "failed", "aborted"].includes(outcome.status)) return;
  delete ctx.record.compactionRequest;
  if (outcome.status === "succeeded") clearSubmittedDraft(ctx, pending.version);
  if (outcome.status === "failed" && typeof outcome.error === "string") {
    ctx.record.notice = { message: outcome.error, error: true };
    if (active(ctx)) showNotice(outcome.error, true);
  }
}
function requestId(type) {
  // getRandomValues works on the private HTTP installations we support too.
  return `${type}-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
function reconcilePrompt(ctx) {
  const pending = ctx.record.promptRequest, outcome = ctx.meta.promptRpc;
  if (!pending) return;
  if (pending.nativeId !== ctx.meta.nativeSessionId) { delete ctx.record.promptRequest; return; }
  if (pending.id !== outcome?.id || !["accepted", "failed"].includes(outcome.status)) return;
  delete ctx.record.promptRequest;
  if (outcome.status === "accepted") clearSubmittedDraft(ctx, pending.version);
  // Don't erase an unrelated warning that arrived while awaiting the reply.
  if (ctx.record.notice !== pending.notice) return;
  const message = outcome.status === "failed" ? outcome.error || "Pi rejected the prompt. Your draft was kept." : "";
  ctx.record.notice = message ? { message, error: true } : null;
  if (active(ctx)) showNotice(message, Boolean(message));
}
async function submitCompaction(ctx, command, version) {
  const ownEpoch = epoch, nativeId = ctx.meta.nativeSessionId;
  const id = requestId("compact");
  const sameConversation = () => ownEpoch === epoch && ctx.meta.nativeSessionId === nativeId
    && (current?.record !== ctx.record || current.meta.nativeSessionId === nativeId);
  delete ctx.record.compactionRequest;
  ctx.record.notice = null; showNotice("");
  ctx.record.sending = true; ctx.record.compactionSending = true; updateControls();
  try {
    await rpc(ctx, { ...command, id }, true, nativeId);
    if (sameConversation()) clearSubmittedDraft(ctx, version);
  } catch (error) {
    if (!sameConversation()) return;
    const target = current?.record === ctx.record ? current : null;
    if (!error.status || error.status >= 500) {
      ctx.record.compactionRequest = { id, nativeId, version };
      if (target) reconcileCompaction(target);
    } else if (target) report(error, target, { write: true, command: "compact" });
    else ctx.record.notice = { message: error.message, error: true };
  } finally {
    ctx.record.sending = false; ctx.record.compactionSending = false;
    if (sameConversation() && current?.record === ctx.record) { updateControls(); requestRefresh(current); }
  }
}

$("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const ctx = current;
  if (!ctx || $("composer").hidden || ctx.record.sending || ctx.record.readingImages || ctx.modelBusy || ctx.thinkingBusy) return;
  const draft = ctx.record.draft, text = draft.text.trim(), attachments = draft.images.slice(), version = draft.version, ownEpoch = epoch;
  const images = attachments.filter((file) => file.type !== "file");
  if (!text && !attachments.length) return;
  if (archiveCommand(text)) {
    if (attachments.length) { showNotice("Remove attachments before archiving. /archive never sends a model prompt.", true); return; }
    if (!token || deleteDenied) { showNotice("This profile cannot archive sessions.", true); return; }
    if (ctx.record.ending) return;
    draft.text = ""; draft.images = []; draft.version++;
    ctx.record.promptRecall?.history.resetNavigation();
    restoreDraft(); hideCommandSuggestions();
    requestArchive(ctx.meta);
    return;
  }
  const download = downloadCommand(text);
  if (download) {
    if (download.error) { showNotice(download.error, true); return; }
    if (attachments.length) { showNotice("Remove attachments before downloading. /download never sends a model prompt.", true); return; }
    if (!canDownloadFile(ctx)) { showNotice("Downloads require an online, writable session.", true); return; }
    if (ctx.record.downloading) return;
    hideCommandSuggestions();
    const saved = await downloadWorkspaceFile(ctx, download.path);
    if (saved && active(ctx) && ownEpoch === epoch && draft.version === version) {
      draft.text = ""; draft.images = []; draft.version++;
      ctx.record.promptRecall?.history.resetNavigation();
      if (current?.record === ctx.record) restoreDraft();
    }
    return;
  }
  const compact = compactCommand(text);
  if (compact) {
    if (attachments.length) { showNotice("Remove attachments before compacting the conversation.", true); return; }
    if (ctx.meta.compactAllowed !== true || !canWrite(ctx, "compact")) {
      showNotice("Manual compaction is unavailable for this session or access token. Nothing was sent.", true); return;
    }
    if (!canCompact(ctx)) { showNotice("Wait for Pi to finish its current work before compacting.", true); return; }
    await submitCompaction(ctx, compact, version);
    return;
  }
  if (!canWrite(ctx) || isCompacting(ctx) || ctx.meta.promptPending) return;
  const bang = bangCommand(text);
  if (bang) {
    if (!bang.command) { showNotice("Type a shell command after ! (or !! to hide output from the model).", true); return; }
    if (attachments.length) { showNotice("Shell commands cannot include attachments. Remove them or send without !.", true); return; }
    if (!canWrite(ctx, "bash")) { showNotice("This profile does not allow direct shell commands.", true); return; }
    ctx.record.sending = true;
    ctx.bash = { command: bang.command, output: "", running: true, excludeFromContext: bang.excludeFromContext, startedAt: Date.now() };
    updateControls(); scheduleRender();
    try {
      const command = { type: "bash", command: bang.command };
      if (bang.excludeFromContext) command.excludeFromContext = true;
      await rpc(ctx, command, true);
      if (ownEpoch !== epoch) return;
      if (draft.version === version) {
        draft.text = ""; draft.images = []; draft.version++;
        ctx.record.promptRecall?.history.resetNavigation();
      }
      ctx.record.notice = null;
      if (current?.record === ctx.record) { restoreDraft(); showNotice(""); requestRefresh(current); }
    } catch (error) {
      if (ownEpoch !== epoch) return;
      if (current?.record === ctx.record) report(error, current, { write: true, command: "bash", ambiguous: true });
      else ctx.record.notice = { message: `${error.message} Your draft was kept. The shell command may have started; inspect this session before resending.`, error: true };
    } finally {
      if (ownEpoch === epoch) {
        ctx.bash = null; ctx.record.sending = false;
        if (current?.record === ctx.record) { updateControls(); scheduleRender(); requestRefresh(current); }
      }
    }
    return;
  }
  if (/^\/auto(?:\s|$)/.test(text) && !ctx.meta.autoMode) {
    showNotice("This Pi session has not reported the new /auto command. Deploy the updated policy extension and start a new session. Nothing was sent to the model.", true); return;
  }
  if (images.length && ctx.state.model?.input && !ctx.state.model.input.includes("image")) { showNotice("The selected model does not accept images. Choose a vision-capable model or remove the attachments.", true); return; }
  const nativeId = ctx.state.sessionId || ctx.meta.nativeSessionId;
  const streamingBehavior = $("send-mode").value;
  // Capture known transcript entries before dispatch, so an early server echo
  // reconciles with the accepted prompt instead of creating a duplicate.
  const recall = promptHistory(ctx);
  let id;
  const sameConversation = () => ownEpoch === epoch && ctx.meta.nativeSessionId === nativeId
    && (current?.record !== ctx.record || current.meta.nativeSessionId === nativeId);
  ctx.record.sending = true; updateControls();
  try {
    await uploadAttachments(attachments, nativeId, (data) => api.request(path(ctx, "/uploads"), {
      body: { profile: ctx.meta.profile, data }, nativeSessionId: nativeId, signal: auth.signal,
    }), () => active(ctx) && ownEpoch === epoch && (ctx.state.sessionId || ctx.meta.nativeSessionId) === nativeId);
    const command = { type: "prompt", message: attachmentMessage(text, attachments), streamingBehavior };
    if (images.length) command.images = images.map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
    if (new TextEncoder().encode(JSON.stringify(command)).length > 7.5 * 1024 * 1024) throw new Error("This message is too large. Keep text and encoded attachments below 7.5 MiB.");
    id = requestId("prompt");
    delete ctx.record.promptRequest;
    await rpc(ctx, { ...command, id }, true, nativeId);
    if (!sameConversation()) return;
    recall.remember(text, command.message);
    clearSubmittedDraft(ctx, version);
    ctx.record.notice = null;
    if (current?.record === ctx.record) { showNotice(""); requestRefresh(current); }
  } catch (error) {
    if (!sameConversation()) return;
    const target = current?.record === ctx.record ? current : null;
    const awaitingAck = id && error.code === "pi_timeout" && target?.meta.promptRpc?.id === id && target.meta.promptRpc.status === "pending";
    if (awaitingAck) {
      ctx.record.notice = { message: "Pi is still processing the prompt. Your draft was kept. Nothing was retried.", error: false };
      showNotice(ctx.record.notice.message);
    } else if (target) report(error, target, { write: true, command: "prompt", ambiguous: true });
    else ctx.record.notice = { message: `${error.message} Your draft was kept. The message may have been accepted; inspect this session before resending.`, error: true };
    if (id && (!error.status || error.status >= 500)) {
      ctx.record.promptRequest = { id, nativeId, version, notice: ctx.record.notice };
      if (target) reconcilePrompt(target);
    }
  } finally { if (ownEpoch === epoch) { ctx.record.sending = false; if (current?.record === ctx.record) { updateControls(); requestRefresh(current); } } }
});
$("prompt").addEventListener("input", () => {
  setComposerCompact(false); dismissedCommands = null;
  if (current) {
    current.record.promptRecall?.history.resetNavigation();
    current.record.draft.text = $("prompt").value; current.record.draft.version++; updateControls();
  }
});
$("prompt").addEventListener("focus", () => { setComposerCompact(false); renderCommandSuggestions(); });
$("prompt").addEventListener("click", () => { setComposerCompact(false); renderCommandSuggestions(); });
$("prompt").addEventListener("blur", () => hideCommandSuggestions());
$("prompt").addEventListener("keydown", (event) => {
  if (commandKeydown(event) || recallPrompt(event)) return;
  if (event.key === "Escape" && bangCommand(($("prompt").value || "").trim()) && !event.isComposing) {
    event.preventDefault();
    if (!current || current.record.sending) return;
    current.record.promptRecall?.history.resetNavigation();
    current.record.draft.text = ""; current.record.draft.version++;
    restoreDraft(); return;
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault(); if (!$("send").disabled) $("composer").requestSubmit();
  }
});
$("stop").addEventListener("click", async () => {
  const ctx = current;
  if (ctx?.bash?.running) {
    if (!canWrite(ctx, "abort_bash") || ctx.stopping) return;
    ctx.stopping = true; updateControls();
    try {
      await rpc(ctx, { type: "abort_bash" }, true);
      if (active(ctx)) { showNotice("Shell command stop requested."); requestRefresh(ctx); }
    } catch (error) { report(error, ctx, { write: true, command: "abort_bash", ambiguous: true }); }
    finally { if (active(ctx)) { ctx.stopping = false; updateControls(); } }
    return;
  }
  if (!canWrite(ctx, "abort") || ctx.stopping) return;
  ctx.stopping = true; updateControls();
  try {
    await rpc(ctx, { type: "abort" }, true);
    if (active(ctx)) { showNotice("Stop requested. Any queued follow-ups remain in the agent queue."); requestRefresh(ctx); }
  } catch (error) { report(error, ctx, { write: true, command: "abort", ambiguous: true }); }
  finally { if (active(ctx)) { ctx.stopping = false; updateControls(); } }
});
$("model").addEventListener("change", async () => {
  const ctx = current;
  if (!canWrite(ctx, "set_model") || ctx.modelBusy || ctx.thinkingBusy || ctx.state.isStreaming || isCompacting(ctx)) return;
  const [provider, modelId] = JSON.parse($("model").value);
  ctx.modelBusy = true; ctx.stateRevision++; ctx.thinkingCatalog = null; updateControls();
  try { await rpc(ctx, { type: "set_model", provider, modelId }, true); if (active(ctx)) requestRefresh(ctx); }
  catch (error) { report(error, ctx, { write: true, command: "set_model", ambiguous: true }); }
  finally { if (active(ctx)) { ctx.modelBusy = false; renderModels(ctx); requestRefresh(ctx); } }
});
$("thinking-level").addEventListener("change", async () => {
  const ctx = current, level = $("thinking-level").value;
  if (!canWrite(ctx, "set_thinking_level") || ctx.modelBusy || ctx.thinkingBusy || ctx.state.isStreaming || isCompacting(ctx)
    || ctx.thinkingCatalog?.key !== thinkingModelKey(ctx.meta, ctx.state) || !ctx.thinkingCatalog.levels.includes(level)) return;
  ctx.thinkingBusy = true; ctx.stateRevision++; updateControls();
  try {
    await rpc(ctx, { type: "set_thinking_level", level }, true);
    if (active(ctx)) requestRefresh(ctx);
  } catch (error) { report(error, ctx, { write: true, command: "set_thinking_level", ambiguous: true }); }
  finally { if (active(ctx)) { ctx.thinkingBusy = false; updateControls(); requestRefresh(ctx); } }
});

$("auto-mode").addEventListener("click", async () => {
  const ctx = current, ownEpoch = epoch;
  if (!canWrite(ctx) || !ctx.meta.autoMode?.available || ctx.record.autoModeBusy) return;
  ctx.record.autoModeBusy = true; updateControls();
  try {
    const result = await api.request(path(ctx, "/auto"), {
      body: { enabled: !ctx.meta.autoMode.enabled },
      nativeSessionId: ctx.state.sessionId || ctx.meta.nativeSessionId,
      signal: auth.signal,
    });
    if (ownEpoch !== epoch) return;
    if (active(ctx)) { ctx.meta.autoMode = result.autoMode; updateControls(); }
  } catch (error) {
    if (ownEpoch === epoch) report(error, ctx, { write: true, command: "prompt", ambiguous: true });
  } finally {
    ctx.record.autoModeBusy = false;
    if (ownEpoch === epoch && current?.record === ctx.record) { updateControls(); requestRefresh(current); }
  }
});

function requestArchive(session, historical = false, purge = false) {
  const target = historical
    ? { id: session.id, meta: { ...session, nativeSessionId: session.id }, record: record(`history:${session.profile}:${session.id}`), historical: true }
    : current?.id === session.id ? current : { id: session.id, meta: session, record: record(session.id) };
  if (!token || (purge ? purgeDenied : deleteDenied) || target.record.ending) return;
  endTarget = { ...target, purge };
  drawer(false);
  $("end-description").textContent = displayTitle(session);
  $("end-title").textContent = purge ? "Permanently delete this archive?" : historical ? "Archive this session?" : "End and archive this session?";
  $("end-help").textContent = purge
    ? "The saved conversation and its folder assignment will be removed from the server. This cannot be undone. Workspace files and uploads are not deleted."
    : historical
    ? "Saved history is retained in Archived conversations. Archiving does not start a Pi process."
    : "This stops the Pi process and its tools, and archives the conversation. Saved history is retained in Archived conversations in the sidebar, including after restart. Reopen it there to read or continue. Unsent drafts are not saved.";
  $("confirm-end").textContent = purge ? "Delete permanently" : historical ? "Archive" : "End & archive";
  $("cancel-end").textContent = historical ? "Cancel" : "Keep session open";
  $("end-dialog").showModal(); $("cancel-end").focus();
}
function requestDeleteFolder(folder, profile) {
  const path = normalizeFolder(folder);
  const targetProfile = profile || $("profile-filter").value || newTargetProfile || (profiles.includes("default") ? "default" : profiles[0]);
  if (!token || readOnly || !path || !targetProfile || deletingFolders.has(`${targetProfile}:${path}`) || folderDeleteTarget) return;
  folderDeleteTarget = { folder: path, profile: targetProfile };
  drawer(false);
  $("delete-folder-description").textContent = `${targetProfile} / ${path}`;
  $("delete-folder-dialog").showModal(); $("cancel-delete-folder").focus();
  renderSessions();
}
function unpinFolderTree(folder, profile) {
  const next = pinnedFolders.filter((entry) => {
    if (!entry?.folder) return false;
    if (profile && entry.profile && entry.profile !== profile) return true;
    return !(entry.folder === folder || entry.folder.startsWith(`${folder}/`));
  });
  if (next.length === pinnedFolders.length) return false;
  pinnedFolders = next;
  savePinnedFolders(preferenceStorage, pinnedFolders);
  return true;
}
$("cancel-delete-folder").addEventListener("click", () => {
  $("delete-folder-dialog").close(); folderDeleteTarget = null; renderSessions();
});
$("delete-folder-dialog").addEventListener("cancel", () => { folderDeleteTarget = null; renderSessions(); });
$("delete-folder-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const target = folderDeleteTarget, ownEpoch = epoch;
  if (!target?.folder || !target.profile || !token || readOnly || deletingFolders.has(`${target.profile}:${target.folder}`)) return;
  const { folder, profile } = target;
  folderDeleteTarget = null; $("delete-folder-dialog").close();
  const deleteId = `${profile}:${folder}`;
  deletingFolders.add(deleteId); folderVersion++; renderSessions();
  try {
    const result = await api.request(folderPath(profile), { method: "DELETE", body: { folder }, signal: auth.signal });
    if (ownEpoch !== epoch) return;
    const ungrouped = (result.ungrouped || []).length;
    for (const item of result.ungrouped || []) {
      const key = sessionFolderKey({ profile, id: item.id }, true);
      sessionFolders.set(key, "");
      legacyFolders.delete(key);
    }
    saveSessionFolders(preferenceStorage, legacyFolders);
    unpinFolderTree(folder, profile);
    showNotice(ungrouped
      ? `Deleted folder ${folder} in ${profile}. ${ungrouped} session${ungrouped === 1 ? "" : "s"} moved to Ungrouped.`
      : `Deleted folder ${folder} in ${profile}.`);
  } catch (error) {
    if (ownEpoch === epoch) report(error, null, { write: true });
  } finally {
    if (ownEpoch === epoch) {
      deletingFolders.delete(deleteId); folderVersion++; renderSessions();
      clearTimeout(folderPoll); folderPoll = setTimeout(() => refreshFolders(), 15000);
    }
  }
});
$("end-session").addEventListener("click", () => { if (current) requestArchive(current.meta); });
$("cancel-end").addEventListener("click", () => { $("end-dialog").close(); endTarget = null; });
$("end-dialog").addEventListener("cancel", () => { endTarget = null; });
$("end-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const ctx = endTarget, ownEpoch = epoch;
  if (!ctx || !token || (ctx.purge ? purgeDenied : deleteDenied) || ctx.record.ending) return;
  endTarget = null; $("end-dialog").close(); ctx.record.ending = true;
  if (!ctx.historical && current?.id === ctx.id) { current.controller.abort(); clearTimeout(current.refreshTimer); }
  updateControls(); renderSessions();
  try {
    if (ctx.purge) {
      await api.request(`/v1/history/${encodeURIComponent(ctx.id)}/permanent?profile=${encodeURIComponent(ctx.meta.profile)}`,
        { method: "DELETE", nativeSessionId: ctx.id, signal: auth.signal });
      if (ownEpoch !== epoch) return;
      listVersion++;
      history = history.filter(s => s.profile !== ctx.meta.profile || s.id !== ctx.id);
      endedHistory.delete(`${ctx.meta.profile}:${ctx.id}`);
      for (const [key, entry] of records) {
        if (entry.messagesNativeId === ctx.id && current?.record !== entry) records.delete(key);
      }
      sessionFolders.delete(sessionFolderKey(ctx.meta, true));
      forgetRecent(ctx.id);
      showNotice("Archived conversation permanently deleted.");
      return;
    }
    try { await api.request(ctx.historical ? `/v1/history/${encodeURIComponent(ctx.id)}?profile=${encodeURIComponent(ctx.meta.profile)}` : path(ctx), { method: "DELETE", signal: auth.signal }); }
    catch (error) { if (error.code !== "session_not_found") throw error; }
    if (ownEpoch !== epoch) return;
    listVersion++; // Invalidate list/history requests started before DELETE.
    endedHistory.add(`${ctx.meta.profile}:${ctx.meta.nativeSessionId}`);
    forgetRecent(ctx.id, ctx.meta.id, ctx.meta.nativeSessionId);
    sessions = sessions.filter((session) => ctx.historical ? session.nativeSessionId !== ctx.meta.nativeSessionId : session.id !== ctx.id);
    if (current?.id === ctx.id) {
      selection++; current = null; $("approvals").replaceChildren();
      $("model").replaceChildren(element("option", "", "No model selected"));
      restoreDraft(); renderMessages(); setNetwork("online", "Connected");
    }
    renderSessions(); updateControls();
    showNotice(ctx.historical ? "Session archived. Saved history is retained." : "Session stopped and archived. Reopen it from Archived conversations in the sidebar.");
    await refreshSessions();
  } catch (error) {
    if (ownEpoch !== epoch) return;
    if (error.code === "insufficient_scope") {
      if (ctx.purge) purgeDenied = true; else deleteDenied = true;
    }
    ctx.record.ending = false;
    if (!ctx.historical && current?.id === ctx.id) activate(current.meta);
    report(new ApiError(`${error.message} The ${ctx.purge ? "deletion" : "end"} request was not retried. Refresh sessions to check its outcome.`, error.status, error.code));
  } finally { if (ownEpoch === epoch) { ctx.record.ending = false; updateControls(); renderSessions(); } }
});

$("attach").addEventListener("click", () => $("image-files").click());
$("image-files").addEventListener("change", () => {
  const files = [...$("image-files").files]; $("image-files").value = ""; attachImages(files);
});
$("prompt").addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.items || [])].filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
  if (!files.length) return;
  // Leave ordinary text paste alone, including text accompanying an image.
  if (!event.clipboardData.getData("text/plain")) event.preventDefault();
  attachImages(files);
});
function canAttachFiles() {
  const ctx = current;
  return Boolean(ctx && !readOnly && !ctx.record.ending && !ctx.record.sending && !ctx.record.readingImages && !$("composer").hidden);
}
initComposerFileDrop([conversation, composeArea], {
  canAccept: canAttachFiles,
  onDrop: (files) => {
    setComposerCompact(false);
    attachImages(files);
  },
});
async function attachImages(files) {
  const ctx = current, ownEpoch = epoch;
  if (!files.length || !ctx || readOnly || ctx.record.ending || ctx.record.sending) return;
  if (ctx.record.readingImages) { showNotice("Wait for the current attachments to finish loading before adding more."); return; }
  ctx.record.readingImages = true; updateControls();
  try {
    const images = await readAttachments(files, ctx.record.draft.images);
    if (ownEpoch !== epoch || !active(ctx)) return;
    ctx.record.draft.images.push(...images); ctx.record.draft.version++;
    if (current?.record === ctx.record) restoreDraft();
  } catch (error) { if (ownEpoch === epoch) report(error, ctx); }
  finally { ctx.record.readingImages = false; if (current?.record === ctx.record) updateControls(); }
}

let usesRememberedToken = false;
function checkRememberedLogin() {
  if (!usesRememberedToken || readRememberedToken(preferenceStorage) === token) return true;
  logout("The saved login changed in another tab. Log in again.", { clearRemembered: false });
  return false;
}
window.addEventListener("storage", (event) => {
  if (event.storageArea === preferenceStorage && (event.key === STORAGE_KEY || event.key === null)) checkRememberedLogin();
});
// Cached pages can miss storage events while suspended. Check before resuming reads.
window.addEventListener("pageshow", checkRememberedLogin);
function setLoginBusy(busy) {
  $("token").disabled = $("remember-token").disabled = $("login-submit").disabled = busy;
  $("cancel-login").hidden = !busy;
}
function logout(message = "", { clearRemembered = true, clearNavigation = true } = {}) {
  const previousToken = token;
  usesRememberedToken = false;
  closeMobileTabs();
  if (clearNavigation) { clearTabs(tabStorage); pendingTabs = null; }
  closeContextPane(); // Release with the old credential/identity before clearing auth.
  for (const id of parkedBrowserPanes.keys()) discardParkedBrowser(id);
  epoch++; selection++; listVersion++;
  token = ""; auth.abort(); auth = new AbortController();
  clearTimeout(sessionPoll); sessionPoll = null; endedHistory.clear();
  clearTimeout(folderPoll); folderPoll = null; folderVersion++;
  foldersLoading = false; sessionFolders.clear(); folderProfiles.clear(); movingFolders.clear(); deletingFolders.clear(); folderOpen.clear();
  resources.configure({});
  profileRoots.clear(); folderDeleteTarget = null;
  attention.clear(); document.title = baseTitle;
  dismissedCommands = null; commandKey = ""; hideCommandSuggestions();
  if (current) { current.controller.abort(); clearTimeout(current.refreshTimer); }
  current = null; openTabs = []; newTargetProfile = null; records.clear(); sessions = []; profiles = []; history = []; readOnly = false; createDenied = false; createBusy = false;
  historyCursors.clear(); deleteDenied = false; purgeDenied = false; endTarget = null; $("end-dialog").close();
  $("delete-folder-dialog").close(); $("delete-folder-description").textContent = "";
  conversationTarget = null; $("conversation-action-dialog").close(); $("copy-dialog").close();
  settingsTarget = null; browserIdleSettings.close(); $("settings-dialog").close(); $("settings-help").textContent = "";
  $("copy-text").value = ""; $("conversation-action-preview").textContent = "";
  $("create-session").disabled = false; $("end-description").textContent = "";
  $("token").value = ""; $("prompt").value = ""; $("image-files").value = ""; $("new-name").value = "";
  $("approvals").replaceChildren(); $("attachments").replaceChildren(); $("model").replaceChildren(element("option", "", "No model selected"));
  $("profile-filter").replaceChildren(element("option", "", "All profiles")); $("profile-filter").firstChild.value = "";
  $("new-folder").value = ""; $("new-folder-create").value = ""; $("new-folder-create-wrap").hidden = true; $("folder-name").value = ""; $("session-folder-options").replaceChildren(); $("new-dialog").close(); $("folder-dialog").close(); closeContextPane(); drawer(false); showNotice("");
  sessionDrag.cancel();
  // Never remove a replacement login saved by a different tab.
  if (clearRemembered && previousToken && !clearRememberedToken(preferenceStorage, previousToken)) {
    message = "Could not clear the saved login. Clear site data before leaving this device.";
  }
  $("remember-token").checked = false;
  renderMessages(); renderSessions(); updateControls(); setNetwork("", "Not connected");
  $("login-error").textContent = message; $("login-error").hidden = !message; setLoginBusy(false);
  if (!$("login-dialog").open) $("login-dialog").showModal();
  $("token").focus();
}
async function connectWithToken(nextToken, { remember = false, restoring = false } = {}) {
  const value = String(nextToken || "").trim();
  $("token").value = "";
  const rememberBox = $("remember-token");
  if (rememberBox) rememberBox.checked = remember;
  if (!isRememberableToken(value)) { logout("Enter a printable ASCII bearer token without whitespace."); return; }
  token = value;
  usesRememberedToken = restoring;
  const ownEpoch = ++epoch; setLoginBusy(true); $("login-error").hidden = true;
  try {
    let result, failures = 0;
    while (ownEpoch === epoch) {
      try {
        result = await api.request("/v1/sessions", { signal: auth.signal });
        break;
      } catch (error) {
        if (ownEpoch !== epoch) return;
        if (!isConnectionInterruption(error)) throw error;
        // VPN/private-network reachability is not a rejected credential.
        setNetwork("reconnecting", navigator.onLine ? "Reconnecting" : "Offline");
        $("login-error").textContent = "Cannot reach the runtime. Reconnect your secure network/VPN; retrying automatically.";
        $("login-error").hidden = false;
        await waitForReconnect(Math.min(15_000, 750 * 2 ** Math.min(failures++, 5)), auth.signal);
      }
    }
    if (ownEpoch !== epoch) return;
    sessions = result.sessions || [];
    const version = listVersion;
    await refreshProjects(() => ownEpoch === epoch && version === listVersion);
    if (ownEpoch !== epoch) return;
    // Automatic retries may finish after logout elsewhere. Only a fresh explicit
    // opt-in may persist credentials; never write back a restored credential.
    if (restoring) {
      if (!checkRememberedLogin()) return;
    } else if (remember) usesRememberedToken = saveRememberedToken(preferenceStorage, token);
    else clearRememberedToken(preferenceStorage, token);
    const restored = pendingTabs;
    pendingTabs = null;
    if (restored) {
      const replacements = restartedTabs(sessions);
      restored.selected = replacements.get(restored.selected) ?? restored.selected;
      openTabs = [...new Set(restored.ids.map(id => replacements.get(id) ?? id))]
        .filter(id => sessions.some(session => session.id === id));
    }
    $("login-dialog").close(); setNetwork("online", "Connected"); updateControls(); renderSessions();
    const selected = sessions.find((session) => session.id === restored?.selected && openTabs.includes(session.id))
      || sessions.find((session) => session.id === openTabs[0]);
    if (selected) activate(selected);
    if (remember && !usesRememberedToken) showNotice("Browser storage is unavailable. This login will only last in this tab.", true);
    refreshFolders(true); refreshSessions(); scheduleSessionPoll();
  } catch (error) { if (ownEpoch === epoch) logout(error.message, { clearRemembered: error.status === 401, clearNavigation: error.status === 401 }); }
  finally { if (ownEpoch === epoch) setLoginBusy(false); }
}
$("login-form").addEventListener("submit", (event) => {
  event.preventDefault(); if ($("login-submit").disabled) return;
  void connectWithToken($("token").value, { remember: Boolean($("remember-token")?.checked) });
});
$("login-dialog").addEventListener("cancel", (event) => event.preventDefault());
$("cancel-login").addEventListener("click", () => logout());
$("logout").addEventListener("click", () => logout());
$("new-session").addEventListener("click", () => openNew());
$("cancel-new").addEventListener("click", () => $("new-dialog").close());
$("new-folder").addEventListener("change", () => syncNewFolderCreateVisibility({ focus: true }));
$("new-form").addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const selected = $("new-folder").value;
    const raw = selected === CREATE_FOLDER_OPTION ? $("new-folder-create").value : selected;
    if (selected === CREATE_FOLDER_OPTION && !String(raw || "").trim()) throw new Error("Enter a folder name, or choose Ungrouped.");
    const folder = normalizeFolder(raw), name = $("new-name").value.trim();
    if (!newTargetProfile) throw new Error("Choose a project from the sidebar before creating a session.");
    if (folder) {
      pinnedFolders = [...pinnedFolders, { profile: newTargetProfile, folder }];
      savePinnedFolders(preferenceStorage, pinnedFolders);
    }
    createSession({ profile: newTargetProfile, ...resources.newFields(), ...(folder ? { folder } : {}), ...(name ? { name } : {}) }, newSessionStarter);
  } catch (error) { $("new-error").textContent = error.message; $("new-error").hidden = false; }
});
$("new-folder-button").addEventListener("click", () => openFolderDialog());
$("cancel-folder").addEventListener("click", () => $("folder-dialog").close());
$("folder-form").addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const folder = createPinnedFolder($("folder-name").value);
    $("folder-dialog").close();
    if (phoneLayout.matches) {
      drawer(true);
      const key = folderOpenKey("main", folder, newTargetProfile);
      const heading = $("sessions").querySelector(`summary[data-folder-key="${CSS.escape(key)}"]`);
      heading?.focus();
      heading?.scrollIntoView({ block: "nearest" });
    }
  } catch (error) { $("folder-error").textContent = error.message; $("folder-error").hidden = false; }
});
$("refresh-sessions").addEventListener("click", () => {
  if (current) invalidateTranscript(current.record);
  if (current) { current.commands = undefined; current.commandError = null; current.thinkingCatalog = null; current.modelsRequested = true; current.forceModelsRequested = true; cancelModels(current); }
  void refreshSessions({ refreshProjects: true });
  if (current?.online && current.ready) requestRefresh(current);
  else if (current) activate(current.meta, { reconnect: true });
});
$("profile-filter").addEventListener("change", () => { renderSessions(); refreshSessions(); });
$("dismiss-notice").addEventListener("click", () => { showNotice(""); if (current) current.record.notice = null; });
$("open-drawer").addEventListener("click", () => drawer(true));
$("close-drawer").addEventListener("click", () => drawer(false));
$("drawer-shade").addEventListener("click", () => drawer(false));
phoneLayout.addEventListener("change", () => {
  closeMobileTabs();
  drawer(false);
  if (!$("composer").classList.contains("shell-mode")) $("prompt").placeholder = messagePlaceholder();
});
compactHeader.addEventListener("change", () => {
  sessionActions(false);
  syncWorkspaceInert();
  if (compactHeader.matches && !contextPane.hidden && !contextPane.contains(document.activeElement)) $("close-context-pane").focus();
});
const actionsOpen = () => actionsToggle.getAttribute("aria-expanded") === "true";
actionsToggle.addEventListener("click", () => sessionActions(!actionsOpen()));
const isInSessionActions = (target) => actionsToggle.contains(target) || sessionTools.contains(target);
document.addEventListener("pointerdown", (event) => {
  if (actionsOpen() && !isInSessionActions(event.target)) sessionActions(false);
});
document.addEventListener("focusin", (event) => {
  if (actionsOpen() && !isInSessionActions(event.target)) sessionActions(false);
});
sessionTools.addEventListener("click", (event) => {
  if (actionsOpen() && event.target.closest(".text-button")) sessionActions(false, { restoreFocus: true });
}, { capture: true });
let lastConversationTop = conversation.scrollTop;
conversation.addEventListener("scroll", () => {
  const gap = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight;
  const scrollingUp = conversation.scrollTop < lastConversationTop;
  followBottom = gap < 100;
  // Leave enough distance for the enlarged viewport, even from expanded mode,
  // so collapsing cannot immediately trigger the near-bottom restore threshold.
  // Do not hide a toolbar control that currently has keyboard focus.
  if (gap > composeArea.offsetHeight + 100 && scrollingUp && !document.activeElement?.closest(".composer-toolbar")) setComposerCompact(true);
  else if (gap < 40) setComposerCompact(false);
  lastConversationTop = conversation.scrollTop;
  $("jump-latest").hidden = followBottom || !$("messages").childElementCount;
}, { passive: true });
$("jump-latest").addEventListener("click", () => { setComposerCompact(false); followBottom = true; conversation.scrollTop = conversation.scrollHeight; $("jump-latest").hidden = true; });
for (const button of document.querySelectorAll(".starter")) button.addEventListener("click", () => {
  if (!current) { openNew({ starter: button.dataset.prompt }); return; }
  current.record.promptRecall?.history.resetNavigation();
  current.record.draft.text = button.dataset.prompt; current.record.draft.version++; restoreDraft(); $("prompt").focus();
});
$("close-context-pane").addEventListener("click", dismissContextPane);
$("open-browser").addEventListener("click", openBrowserPane);
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || event.target.closest?.("dialog")) return;
  if (event.key === "Escape") {
    if (actionsOpen()) sessionActions(false, { restoreFocus: true });
    else if (sidebar.classList.contains("open")) drawer(false);
    else if (!contextPane.hidden) dismissContextPane();
    else return;
    event.preventDefault(); return;
  }
  if (event.key === "Tab" && sidebar.classList.contains("open")) {
    const controls = [...sidebar.querySelectorAll("button:not(:disabled), select:not(:disabled), summary")]
      .filter((control) => control.getClientRects().length && !control.closest("[hidden]"));
    const first = controls[0], last = controls[controls.length - 1];
    if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus(); }
  }
  if (event.key.toLowerCase() === "n" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.target.closest("input, textarea, select, [contenteditable], dialog")) {
    event.preventDefault(); // Don't insert the shortcut into the newly focused name field.
    openNew();
  }
});
let lastRecovery = 0;
function recoverConnection() {
  if (!token || $("login-dialog").open || document.hidden) return;
  // Mobile resume can deliver pageshow, visibilitychange and online together.
  if (current && active(current) && Date.now() - lastRecovery < 1000) return;
  lastRecovery = Date.now();
  if (current) activate(current.meta, { reconnect: true });
  refreshSessions(); refreshFolders(true); scheduleSessionPoll();
}
window.addEventListener("focus", () => { renderSessions(); if (current && (!current.online || !active(current))) recoverConnection(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) recoverConnection();
  renderSessions(); updateControls();
});
window.addEventListener("offline", () => {
  if (!token) return;
  if (current) { current.online = false; current.controller.abort(); updateControls(); }
  setNetwork("reconnecting", "Offline");
});
window.addEventListener("online", recoverConnection);
window.addEventListener("pagehide", () => {
  // A cached mobile page is suspended, not logged out. Keep credentials/drafts
  // in memory and navigation in sessionStorage; no credentials are written here.
  closeContextPane({ remember: true });
  for (const id of parkedBrowserPanes.keys()) discardParkedBrowser(id);
  if (current) { current.online = false; current.controller.abort(); clearTimeout(current.refreshTimer); }
  clearTimeout(sessionPoll); clearTimeout(folderPoll);
});
window.addEventListener("pageshow", (event) => { if (event.persisted) recoverConnection(); });
logout("", { clearRemembered: false, clearNavigation: false });
{
  const rememberedToken = readRememberedToken(preferenceStorage);
  if (rememberedToken) void connectWithToken(rememberedToken, { remember: true, restoring: true });
}

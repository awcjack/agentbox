# Agentbox Web Workspace

Self-contained frontend for the Pi RPC runtime (no npm install; Mermaid is vendored). Serve this directory at `/`
or a subdirectory such as `/web/`, with `/v1/*` routed to the runtime on the
**same origin**. `index.html`, `styles.css`, `icon.svg`, the application ES modules, and the
vendored Mermaid tiny bundle (`mermaid.tiny.js` with `mermaid-preview.mjs`) are
the deployed assets required. Serve `.mjs`/`.js` as JavaScript.
There is no package installation, build step, SSH client, or CDN dependency.

The static server must permit this page's scripts and styles. Do not apply the
API's `default-src 'none'` CSP to the HTML page. The HTML includes its own
restrictive CSP; the server should also send `frame-ancestors 'none'` and
`Cache-Control: no-store` for HTML. Keep the runtime's origin allowlist aligned
with the browser's actual origin. Use HTTPS or a trusted private VPN.

## Mobile connection recovery

Phone backgrounding and back/forward-cache suspension preserve in-memory login,
open tabs and unsent drafts. Returning to the foreground resynchronizes the selected
conversation and replaces stale event streams. Offline/online events disable writes
while disconnected and reconnect promptly when connectivity returns. VPN/private-network
outages can leave the browser reporting online: failed reads and stalled event streams
still reconnect with bounded backoff, without requiring a reload. Restore your secure
network/VPN if the connection remains unavailable. Prompts, approvals, session creation,
and other writes are never automatically resent; inspect the conversation before retrying
an ambiguous send. A full reload restores tab selection after login, but not unsent drafts.

Optional real-browser recovery regression: `node web/browser-smoke.mjs --recovery`
(with Playwright and Chromium configured as for the other browser smoke tests).

## Cached conversation synchronization

Opening a conversation for the first time fetches its completed messages. Returning
within the same page or reconnecting reuses that transcript and replays missed events;
normal message completions append locally instead of downloading the full history.
Metadata, agent state and current approvals are still fetched. Writes remain disabled
until replay and state reconciliation finish. A settled-run checkpoint limits replay
while retaining enough events to reconstruct live text, thinking and tool progress.

A full history read is still required after a page reload, an expired/gapped event
stream, a changed native conversation, compaction, shell-history changes, handled
extension commands, or ambiguous message identities. **Refresh** explicitly forces an
authoritative history read. Cached messages stay in page memory only and clear on
logout/reload; no transcript is added to browser storage. Pi still does not paginate
its first `get_messages` response.

Browser regression: `node web/browser-smoke.mjs --cache` verifies desktop/mobile
history-read counts, missed messages, live partial replay and full-snapshot fallbacks.

## Conversation compaction

Type **`/compact`** or pick it from the slash-command menu, then optionally add
instructions for the summary. The command requires an idle session, write access,
and a profile that allows Pi's native `compact` RPC. It does not send a chat
prompt, use prompt history, or upload attachments. Pi may call a model to create
the summary; the original session entries are preserved in JSON export.

The activity line reports whether compaction finished, failed, or was cancelled,
including automatic compaction. A manual command can outlast the HTTP timeout.
Pi Web waits for a matching result via session refresh without issuing the
command again. If the outcome cannot be confirmed, inspect the conversation
before trying again. A completed summary appears as **Compaction summary**.

If automatic compaction delays a prompt acknowledgment, Pi Web keeps your draft
and waits for Pi's response without resending. Late acceptance clears only the
unchanged draft in that conversation. An **INCOMPLETE** status means the last
response hit the output token limit, even if Pi removed it from model context.
Check the conversation and any tool results before continuing.

## Retry and interrupted-tool status

Provider retry events have a separate live status: **Retrying 1/3**, recovery,
cancellation, or final failure. **Retries exhausted** requires an observed final
attempt matching the retry budget and the same error Pi previously scheduled for
retry; missing evidence or a different final error stays a neutral retry failure.
These are display-only event observations: no requests are replayed or extra RPC
writes issued. Reconnecting clears retry status because snapshots do not include
retry history; absence of a status is not evidence of recovery.

Tool calls in errored/aborted assistant responses without execution evidence show
**Not started** (including task cards). Live execution and actual results retain
their own status, and ordinary pending calls still show **requested**.

Focused verification: from `rpc-runtime/`, run `node --test web/*.test.mjs`
with Node 22. Retry-state tests cover event handling and reconnect reset; tool
rendering tests cover interrupted parents, pending calls, and execution precedence.

## Features

Settings opens the full modal without sending a prompt or posting a defaults-status
notification. The Default model section shows the saved global model and thinking
level (not the current session's values). Model/default-auto saves, subagent controls,
sidebar preferences and model visibility remain available in the modal.

- Responsive chat workspace with profile filtering, named sessions, and
  persisted-history resume. When the conversation column is narrow, **Actions**
  groups the session controls, including Browser, Open file, Export JSON, and End & archive. At
  720px and below, the sidebar becomes a **Sessions** drawer and file and Browser
  previews fill the workspace. On tablets, previews fill the conversation column
  while leaving the sidebar available. Close the preview to return to the same draft.
  Above 1000px, previews sit beside the conversation. Resizing either side pane
  adjusts the header and composer to the remaining space. The charcoal sidebar lists
  browser **Recents** first, then **Projects** (one root per configured/discovered
  profile, with that profile's cwd), then a quieter **Archived** disclosure.
  Archiving removes a conversation from Recents (and from this browser's saved
  Recents preference) so it only appears under Archived. Title-only rows use a soft
  active accent bar, right-side progress spinners and blue unread dots. Status,
  profile, cwd and date stay in tooltips and accessible labels. Rename and archive
  controls appear on hover/focus and stay visible on touch devices.
- **Projects are profiles.** Each sidebar project root is a Pi RPC profile
  (`cwd` + `sessionDir`). Use a project's **+** (or a nested folder **+**) to start
  a session in that working directory. Session folders remain organizational labels
  *inside* a project; they do not change cwd. New Session shows the chosen project
  and optional folder, without a separate profile or server-directory picker.
  Pick an existing folder label, choose **Create new folder…** for a name such as
  `Work/Project`, or leave **Ungrouped**. A folder heading's **+** preselects that
  group without toggling collapse. Creation expands the chosen project and group.
  **Refresh** rescans available workspace projects, then reloads their directory
  roots before refreshing the sidebar and history. Newly discovered projects appear
  without reloading the page. The selected profile filter is kept if still available
  (otherwise it resets to All profiles); open conversations and drafts are preserved.
  Failed or scope-denied project reads retain the previous project list/directories
  and show a notice; existing sessions remain accessible to restricted tokens without
  `profiles:read`. Project discovery also runs at login, not on the lightweight
  1.5-second session-status poll.
- Each opened session has a tab. Switch tabs with the mouse or Left/Right,
  Home/End keys; drafts and approvals remain independent. Closing a tab leaves
  Pi running and its draft available when reopened from the sidebar. End & archive
  stops it. Tab IDs, order and selection survive refresh in per-tab sessionStorage;
  only sessions still accessible after login are restored, without starting processes.
  Logout clears saved tabs. Drafts and attachments stay in page memory and clear on
  reload/logout; they are never written to browser storage.
  Tabs reuse the sidebar activity colors: green spinner while loading/running,
  yellow when input or action is needed, blue for finished (unread), and muted
  idle/ended markers. Hover or focus a tab to read the status label.
  On phones, the header's tab-count button replaces the horizontal strip. It opens
  a scrollable bottom sheet with wrapping titles, activity labels, the current tab,
  and separate 44px close targets. Switching preserves drafts; closing keeps Pi
  running and leaves the sheet open to manage other tabs. Tap outside, Close, or
  Escape to dismiss. The sheet closes when returning to desktop layout.
  Optional browser regression: `node web/browser-smoke.mjs --tabs`.
- Drag the desktop sidebar's right edge to resize it. The focused separator also
  supports Left/Right arrows, Shift for larger steps, and Home/End for limits.
  The transcript and composer resize with it. Drag below 180px (or press Home)
  to collapse to a 64px conversation-bubble rail; drag right or press Right to
  expand. Bubbles have status-colored auras and title/status previews on hover
  or keyboard focus, displayed outside the scrolling rail.
- Create sessions in nested folders under a project (for example `Work/Agentbox`)
  using New session or a folder/project **+** action. Use **New folder** next to
  Refresh to add an empty group under the current project before any session
  exists; drag sessions into it or use its **+** afterward. Empty folder labels are
  a local display preference (`agentbox.pi.pinned-folders.v1`, preferably
  `[profile, folder]` tuples; legacy bare strings still load), not server state.
  Folder membership is saved on the server, keyed by profile and native conversation
  ID, so it follows resume/archive and runtime restarts across browsers and devices.
  Other devices refresh assignments every 15 seconds, or immediately with Refresh.
  Changes require `sessions:write` and persistent profile session storage. New
  sessions receive their assignment before the first prompt is written to Pi
  history. Existing browser-saved folders are imported at login when no server
  assignment exists; failed imports are retained locally for retry. Server
  assignments win. Live and resumeable history share one tree per project; sessions
  without an assignment appear under that project's **Ungrouped**. Click a project
  or folder heading (or press Enter/Space when focused) to collapse or expand it;
  this state survives sidebar refreshes. Closed folders still expose session bubbles
  when the sidebar itself is collapsed.
- Use a folder heading's **×** action to delete that label within its project.
  Confirming calls `DELETE /v1/session-folders?profile=...` with `{folder}`, which
  ungroups every matching assignment (exact or nested) in that project and moves
  those sessions to **Ungrouped**. Conversations are kept; only the folder label is
  removed. Browser-only empty pins under that path for the project are cleared from
  this device. Project roots and Ungrouped itself cannot be deleted.
- On desktop, drag a session onto a folder heading or its contents to move it.
  Same-project drops update the shared folder assignment. Dropping a **resumeable**
  (historical) row onto another project rewrites its persisted session `cwd`, moves
  the JSONL into that project's `sessionDir`, and applies the destination folder
  (`POST /v1/history/:id/move`). Live runtime rows cannot leave their project while
  Pi is running—end them first. Drop onto **Ungrouped** (or the project heading) to
  place a session in that project without a folder label; this target remains
  available even when empty. Closed folder headings accept drops, and the target
  highlights while dragging. Session rows show Archive instead of a Move to folder
  button.
- Use **✎ Rename session** on a running runtime row to persist its name through
  Pi's `set_session_name` RPC (write access required). Reopen historical or
  archived conversations first to rename them. Cancel leaves the name unchanged.
- Unread completed runs show **Finished (unread)** in blue, distinct from neutral
  **Idle** after viewing the conversation in a focused tab or restarting Agentbox.
  Running is green, reply-needed yellow, and action-needed peach.
- Bearer token/password input. By default it stays in tab memory and clears on
  logout or page exit. Optional **Remember on this device** stores the raw bearer
  token in this browser's local storage (`agentbox.pi.auth-token.v1`) until logout
  or a rejected token; reload restores the session. Credentials never enter
  cookies, sessionStorage, IndexedDB, or a service worker. Temporary connection/VPN
  failures retain the remembered token and retry login automatically; a rejected
  token (401) clears it. **Cancel and forget login** stops a pending connection.
  Logging out or replacing a remembered login signs out other tabs using that
  saved login, including tabs retrying a connection. This clears their unsent
  drafts. It does not revoke the token at the server. Recents store only session
  IDs and profile names, not titles or prompt text. Display preferences
  also use local storage; session folder assignments are server-side (legacy local
  assignments are removed after import).
- Model selection, Enter to send, Shift+Enter for a newline, IME-safe input,
  streaming steering/follow-up selection, queue counts, and stop-current-run.
- **Up/Down prompt history:** with the composer focused, press **Up** on the
  first line to recall older user messages and **Down** on the last line for
  newer messages. Down past the newest entry restores the original unsent text.
  The last 100 text-bearing user messages/accepted composer prompts are available
  per native conversation; other sessions, assistant replies, and image-only
  messages are excluded. Loaded transcript text seeds recall after a page reload;
  extra recall/navigation state stays in page memory and clears on logout/reload.
  Arrow keys only fill the composer; edit the text and press **Enter** to send it
  again. Typing starts a new navigation run using the edited text as its draft.
  Old images/files are not reattached, and current draft attachments are left
  untouched. Already-expanded file-reference text in loaded transcripts remains
  plain text; a new local send recalls its original composer text. Slash-command
  suggestions retain arrow-key priority. Modified arrows, IME composition,
  selected text, and arrows inside multiline messages retain native editing.
- A row's Archive button opens confirmation for that row without selecting it.
  Running sessions use the same end/archive flow as the header; saved history uses
  `DELETE /v1/history/:nativeId?profile=...` and never starts a Pi process.
- End & archive with confirmation uses `DELETE /v1/sessions/:id` to stop the
  process and persistently hide saved history without deleting it. Delete-scope denial disables this
  control independently of write access. Successful empty `204` responses work.
  Typing `/archive` in the composer (also listed in `/` suggestions) opens the same
  confirmation and never sends a model prompt; it is distinct from Pi's host-uploader
  skill `/skill:archive-conversation`.
- **Archived conversations** in the sidebar lists saved archives for the selected
  profiles, including after logout/restart, ordered by creation date (newest first).
  Rows show that creation date, which does not change when a conversation is renamed
  or resumed. Expand it and click a conversation to reopen it for reading or
  continuing, then End & archive again when done.
  Reopening uses runtime capacity and requires session-creation access; it is not
  an offline viewer. Truncated server history listings produce a visible warning.
- **Export JSON** downloads the entire selected conversation tree, not the rendered
  transcript or compacted model context. Includes all branches, pre-compaction
  entries, thinking, tool calls/results, metadata, and inline image data. Reopen
  archived conversations first. Export requires read access and an idle running
  session; it neither prompts the model nor changes the conversation. Runtime
  record-size limits still apply; failures are shown without downloading partial
  history. Referenced external files are not bundled. Exports can contain secrets.
- **Download file…** beside Export JSON prompts for a workspace file path, relative
  to the selected session's working directory or absolute within its workspace.
  If a relative file is absent, the server also checks immediate Git checkout
  directories for a unique match. For example, `apps/app-web/AGENTS.md` can resolve
  inside `use-brian/` when that checkout is beneath the selected workspace.
  Multiple matches or an over-limit checkout scan ask you to include the checkout
  directory or enter an absolute workspace path; absolute paths stay exact.
  Local file links in assistant responses open a **preview in the right pane**:
  click the original label (for example, **Audit** in a document table) or an inline
  code file path. There is no extra Preview button or automatic download. These
  controls keep their text, expose a preview label to assistive technology, and
  show the destination path on hover. **Download file** in the right pane's header
  saves the previewed file. Ordinary HTTP(S), mail and anchor links retain their
  normal behavior.
  Use the manual action for bare/unrecognized paths; code/angle-link paths can
  contain spaces. Paths are not checked for existence until clicked. Rendering
  never fetches or downloads files; local controls use the authenticated API
  transport, never bearer-bearing links. The server limits files to **16 MiB**,
  rejects symlinks and does not support private `/tmp` files. Besides workspace
  files, sandboxed sessions can preview their own temporary `/mnt/data` outputs.
  For `![Updated Email Outbox](sandbox:/mnt/data/email-outbox.png)`, click
  **Updated Email Outbox** to see the image. A missing file must be regenerated.
  No model prompt is sent and no workspace file is changed.
  Switching sessions/conversations or logging out before the response arrives
  discards the pending save. Errors appear in the workspace notice. Files are
  saved as binary attachments through temporary, revoked Blob URLs and may contain
  sensitive data. Browser download settings may ask where to save them.
- **Preview file…** accepts the same workspace paths and uses the same authenticated
  file-read endpoint and 16 MiB limit. It reuses the Browser/file preview right pane,
  not a separate window. On desktop the conversation remains interactive beside
  the preview; on phones and tablets the preview takes over the conversation
  until closed. Opening a file
  replaces Browser and releases any human-control lease. It displays UTF-8 text, safe
  Markdown,
  raster images, and PDFs (when supported by the browser's sandboxed viewer).
  Text previews stop at 1 MiB; HTML and SVG stay inert source text, never live pages.
  Unsupported binaries offer download guidance. The pane header's **Download file**
  saves the already-fetched bytes without another request. Closing the pane,
  switching pane/conversation/session, or logging out clears the preview and revokes
  its media Blob URLs; late reads cannot reopen a closed or replaced pane.
  No model call, managed-browser tab, or public artifact URL
  is involved. Previews may contain sensitive workspace data.
- **`/download <full-path>`** in the composer downloads one exact workspace file,
  without a model prompt or shell command. It is available in `/` suggestions even
  when Pi's command catalog does not register it. Use a full absolute path to
  distinguish files with the same relative name in different checkouts:

  ```text
  /download /workspace/brian/use-brian/apps/app-web/AGENTS.md
  /download /workspace/brian/other-checkout/apps/app-web/AGENTS.md
  /download "/workspace/brian/use-brian/docs/final report.pdf"
  ```

  Run each line separately. The entire argument names one file; spaces may be
  unquoted or surrounded by matching single/double quotes. Paths are literal:
  no shell expansion, globbing, tilde expansion, or URL decoding is performed.
  Relative paths show usage instead of invoking checkout search. Remove composer
  attachments first. Only a successful save clears an unchanged command draft;
  errors, session switches, and edits made during the request preserve the draft.
  The same authentication, workspace confinement, symlink and 16 MiB limits apply.
- Raster image and file attachments from file selection, clipboard paste, or
  drag-and-drop onto the conversation transcript or composer, up to 5 MiB
  combined before base64 encoding, with previews, removal, and a 7.5 MiB
  serialized-command guard for an 8 MiB backend. Drop targets highlight while
  files are dragged; session row drags are ignored.
- Single-line prompt box with an accessible expand/collapse button. Scrolling
  into older messages reduces the composer to a compact row; clicking or typing
  in the prompt, or returning to the latest messages, restores its previous size.
  Drafts are preserved, Send/Stop remain available, and agent requests stay visible.
  Prefix with `!` (or `!!` to hide output from the model) to run a shell command
  immediately, matching OpenCode and Pi TUI behavior. The composer switches into a
  green shell theme with a `>` prompt, Shell badge, and Run button. While it runs,
  the transcript shows an expanded Shell card with a pulsing `running · Ns` state
  and streamed output; Stop sends `abort_bash`. Finished commands collapse like
  other tools. Esc clears a bang draft.
- Safe Markdown subset: headings, paragraphs, lists, quotes, rules, emphasis,
  links, pipe tables (including column alignment), and fenced code with copy/select fallback. `md`/`markdown` fences offer a
  Preview/Source toggle using the same safe renderer (nested fences stay source).
  `mermaid` fences offer Preview/Source that lazy-loads vendored Mermaid tiny
  (`securityLevel: strict`, HTML label layout converted to centered SVG text) and
  shows the chart as a `data:image/svg+xml` image—no HTML interpretation and no
  diagram script execution. Successful previews include **Download SVG**, which
  saves the same sanitized SVG the image uses (scripts/handlers stripped,
  HTML labels converted to SVG text).
  Raw HTML is never interpreted.
  Remote Markdown images are not fetched; only validated inline raster data is
  displayed. Tool input/output/details and nonempty thinking are collapsible.
- After each user turn, write/edit/patch/delete/move tool calls are summarized in
  an **Edited N files** card with approximate `+`/`-` line counts from tool
  arguments (not a git diff). The first three paths are listed; the rest expand
  under **Show more files**. Failed changes are omitted. For bulk writes and
  edits, only completed files appear, even if the batch later failed.
  Click a path to open the **file preview** pane. Text previews show the latest
  matching write, edit replacement text, or read result, including individual
  files from bulk calls (safe Markdown or monospace text).
  For raster images (PNG, JPEG, GIF, WebP, BMP, AVIF) and PDFs, an online,
  writable session opens the current workspace file using the same authenticated
  preview and download as **Open file…**. Historical or read-only sessions keep
  the transcript view. Escape or × closes the pane.
- Confirm, select, input, and editor approvals, including cancellation and
  supervisor-driven expiry/resolution across browsers. Approval edits and message
  drafts survive session switches within the current tab, not reload/logout.
- Pending requests replace the chat composer without losing its draft. Choosing
  the workflow question's "Other (type an answer)" opens its text input directly;
  submitting that field answers the question, not the chat queue.
- Subagent task cards show ordered child status and output inside the parent
  conversation. Children keep isolated sessions; no session switch is needed.
- Subagent tools that require manual approval open an "Approve subagent" request
  in the parent's composer area, identifying the role, child ID, and operation.
  Allow once authorizes only that call. Denial, cancellation, timeout or a lost
  connection to the parent blocks it. Parallel children queue their approval dialogs.
- Successful prompts clear the accepted draft without showing a success bar.
- Each assistant reply shows its recorded model/provider, with a routed response
  model in the tooltip when available. Historical replies never inherit the
  currently selected model.
- Copy message/response copies raw text and Markdown, not thinking, tools or image
  payloads. Message and code copying try synchronous `execCommand("copy")` first
  for HTTP compatibility, then the modern Clipboard API. Manual selection is
  available if both automatic methods fail.
- **Fork** on an agent response creates a separate session with history through
  that response, including it, and an empty draft. The original session and its
  draft are unchanged. **Revert** on a user message branches from before that
  message and restores its text/images as an unsent draft after confirmation.
  Revert replaces the current session's process/native history
  while keeping its supervisor ID and original history available to resume.
  Neither action undoes files or external side effects. Both require an idle
  agent, persisted history, and capacity for an additional process during setup.
- Visible network/auth/scope errors, disabled unavailable controls, bounded
  reconnect backoff, and snapshot reconciliation without prompt retries.

## Browser Preview And Human Control (Phase 2 First Slice)

The header's **Browser** button explicitly opens a separate context-pane mode for
the selected live conversation's **main agent**, not delegated tabs. The tab bar
above the address shows that agent's pages and popups in the selected browser
identity. Choose **Take control** to switch by title, open a blank tab with **+**,
or close with **×** (keep one open). Tabs share login state; switching changes the
agent's selected page and clears old input drafts. Release control to resume the
agent or switch to an independent browser identity.
Opening a file preview replaces Browser and releases control. Inline transcript
images and transcript-based file previews are unchanged.

- Authenticated same-origin JSON status/JPEG reads use the existing transport and
  required `X-Pi-Session-Id`; bearer tokens never appear in image URLs. The image
  is a validated, bounded `data:image/jpeg` source (supported by the page CSP).
- Preview is single-flight, at most about 1 fps while viewing and 4 fps during takeover, with bounded
  2–8 second failure backoff. It never starts a browser that the agent has not
  opened. An open panel keeps watching for agent startup and close/reopen within
  the same native conversation, discarding old frames and control leases when
  the browser ID changes. Taking control again is always explicit.
  Server `permissions.view` and `permissions.control` are authoritative;
  ordinary chat write access does not imply takeover permission. Browser reads
  require `sessions:read` + `browser:read` and profile `get_state`; takeover also
  requires `sessions:write` + `browser:control` and profile `prompt`.
- **Take control** must be acknowledged before input. Leases expire after 30
  seconds and are explicitly renewed every 10 seconds. Ref Click/Fill, key,
  bounded scroll, HTTP(S) navigation, Back/Forward/Reload all require a frame
  younger than 5 seconds. Page input, acquisition and release discard the old actionable frame;
  renewing the unchanged lease preserves a still-fresh frame. No
  mutation is automatically retried. Ambiguous acquisition/release relies on
  expiry, not a retry. Human control pauses structured browser actions across
  the delegated family, not arbitrary shell programs.
- Close/Escape, selected-tab close (including the last tab), selection/reconnect,
  native replacement, connection loss, hidden page, logout and file-preview mode
  dispose the panel. Release is best effort using the **old** native/session/auth
  binding, including late acquire replies; server expiry is the fallback. Reopen
  Browser explicitly after returning to the page. Images, refs, drafts and leases
  stay only in mounted pane memory and never enter local storage or chat history.
- Page labels are text only. Direct preview clicks/typing/wheel input require a held
  lease and a fresh frame. Resolution presets/custom sizes change the browser's
  actual CSS viewport; dragging the preview corner or expanding it changes only
  its local display. There is no global keyboard forwarding,
  WebSockets, artifact/download routes, or persistent browser login controls.
- The agent's `browser` tool exposes the same coordinate/typing/wheel/viewport
  commands through separate agent screenshot bindings. It respects the human
  lease; acquiring control invalidates pre-takeover agent frames even after release.

`browser-panel.test.mjs` exercises the controller with injected transport/clock,
including stale completions, read-only permissions, single-flight polling, lease
renewal/expiry/disposal and no mutation retries. Its minimal DOM checks and app
source-seam assertions are not a substitute for real-browser/operator acceptance.
Backend bridge availability and sandbox-enabled rollout acceptance are separate.

## Contract And Reconciliation

Uses the existing runtime README/RPC contract and these supervisor additions:

- `GET /v1/history?profile=...&includeArchived=true` returns `{sessions:[{id,name,cwd,createdAt,modifiedAt,profile,archived}],truncated}`.
- `GET /v1/sessions/:id/export` returns a versioned JSON document with the complete
  `entries` tree, `leafId`, native identity, name, profile, cwd and export time.
- Session metadata includes `name`, nullable `nativeSessionId`, `latestEventId`,
  and the current `pendingUi` requests.
- Accepted UI answers publish a `supervisor` event named `extension_ui_resolved`
  with `id`, like `extension_ui_expired`.
- `get_messages` returns `data.messages`, `get_state` returns `data.model`,
  `data.isStreaming`, `data.sessionName`, etc., and `get_available_models`
  returns `data.models`.
- SSE `event: pi` contains the raw Pi event. Full `message_update.message`
  snapshots and Pi 0.84 delta-only `assistantMessageEvent` records are supported.
  Text, thinking, and tool calls are assembled by `contentIndex`; full snapshots
  replace rather than append to the partial.

Verified against the project's locked nixpkgs revision
`ffb3c9b700e759be2ef13237c9d8f953b32a1e46`, which packages Pi **0.84.2**:

- [RPC get_messages](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/modes/rpc/rpc-mode.ts)
  returns `session.messages`; the AgentSession getter returns `agent.state.messages`.
- [Agent processEvents](https://github.com/earendil-works/pi/blob/v0.84.2/packages/agent/src/agent.ts)
  keeps `message_start`/`message_update` in `streamingMessage` and pushes into
  `state.messages` only at `message_end`. Snapshots contain completed messages,
  so they correctly take precedence over replayed partials with the same key.
- [RPC wire transformation](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/modes/json-event.ts)
  strips cumulative partials from `message_update`, requiring delta assembly.

On selection/reconnect/reset, metadata is fetched **before** snapshot RPCs.
Without a valid cache, capture `latestEventId` before `get_messages` and subscribe
from that cursor. With a matching native identity and valid checkpoint, only read
state and subscribe from the cached cursor. Completed `message_end` events append
locally; exact overlapping messages are deduplicated by role/timestamp or tool-call
ID. Conflicting identities invalidate the cache rather than replacing an authoritative
snapshot. Settled runs advance the checkpoint; replay gaps and history rewrites
force a fresh snapshot. Committed snapshots take precedence over replayed partials
with the same role and timestamp. Live tool results are correlated by `toolCallId`. Pending dialogs
come from metadata, so historical requests cannot resurrect resolved approvals.
Concurrent metadata reads are guarded against newer UI resolution events.

Reads and subscriptions are cancelled on selection changes.
Repeated clicks on the selected session keep the current stream and in-flight
snapshot intact. Refresh reconciles a healthy session without replacing its
stream; unavailable connections and browser network recovery explicitly reconnect.
Selecting a different session changes the browser subscription, not the running
Pi process.

**Settings → Browser idle timeout** controls the server-wide managed browser
preference for newly started Pi RPC processes. Use the managed default, enter a
custom duration (10–3600 seconds), or disable idle expiry. This is saved on the
server, not in browser storage, and does not change running processes or Pi RPC
session cleanup. A token with `browser:read` can view it; saving also requires
`browser:settings` (wildcard tokens have both).

Settings also includes **Session subagent concurrency**: set a positive integer cap,
reset to the managed default, or show current status/managed ceiling in session
notifications. Changes apply to the current session branch, persist with it, and
require an idle session. Pi enforces the managed ceiling. Controls are disabled
unless `/agentbox-subagents` is registered; no draft or attachments are sent.
These actions share the defaults command's write lock and native-session guard.

Settings includes browser-local display preferences (no credentials are stored):
- **Models shown in selector:** search and uncheck models to hide them by provider
  and model ID. The current model remains visible; **Show all models** clears the
  hidden list. New models are visible by default. This does not change model access,
  Pi defaults, or other browsers.
- **Hide Profile section:** hides the sidebar filter and resets it to All profiles
  (every project remains visible under Projects). New session still binds to a
  project via the sidebar **+** / current selection and the session-folder picker.
Preferences persist across page reloads when local storage is available; if storage
is blocked, the UI reports that changes apply only to the current page.

Model discovery runs after the initial/reconnect snapshot and on explicit Refresh,
without another SSE connection. Pi refreshes its official provider catalogs using
its cache policy; explicit Refresh also bypasses catalog freshness with
`get_available_models.refresh:true`. A ten-second bound retains the cached fallback,
and `PI_OFFLINE` disables catalog network access. Routine transcript snapshots do
not poll models.
Transient network/timeouts and HTTP 408/429/500/502/503/504 failures get at most two
retries (250 ms, then 1 s); auth/command denials are not retried. Successful catalogs,
including empty or incomplete lists, are accepted without retries. Selection changes,
native conversation replacement and newer refreshes cancel obsolete catalog reads
and retry delays. Deploy the current Agentbox image to include its Pi startup
provider-registration patch; browser refresh alone cannot fix an older Pi build.

Writes retain their original session identity, and only clear an unchanged draft
after acceptance.
An ambiguous network failure preserves the draft and warns that acceptance is
unknown. The application never retries writes, prompts, or creation requests.
Browsers/proxies can transparently retry a connection failure before response
headers arrive; strict at-most-once delivery requires server-side idempotency.

Conversation actions obtain entry IDs and the current leaf from
`GET /v1/sessions/:id/conversation` and refuse ambiguous message matches. The
mutation endpoint validates both native identity and leaf. Browser RPC/UI writes
also include `X-Pi-Session-Id` so an old tab cannot write into a replaced branch.
Replacement events reconnect other tabs through metadata polling without
replaying abandoned transcript events or discarding their unsent drafts.

## Verification

Run from `rpc-runtime/`:

```sh
node --test web/*.test.mjs
node --check web/app.mjs
node --check web/transport.mjs
node --check web/markdown.mjs
node --check web/mermaid-preview.mjs
node --check web/file-changes.mjs
node --check web/context-pane.mjs
```

### Optional Real-Browser Smoke

`browser-smoke.mjs` is deliberately outside the default `*.test.mjs` suite. It
serves the real frontend and a fake HTTP/SSE API on loopback; no LLM or real token
is used. Install Playwright outside the repository, for example:

```sh
ls /tmp/opencode-work/opencode
npm install --prefix /tmp/opencode-work/opencode --no-save --no-audit --no-fund playwright
/tmp/opencode-work/opencode/node_modules/.bin/playwright install chromium
PLAYWRIGHT_MODULE=/tmp/opencode-work/opencode/node_modules/playwright/index.mjs \
SMOKE_OUTPUT_DIR=/tmp/opencode-work/opencode node web/browser-smoke.mjs
```

Pass `--responsive` to run the layout smoke and write `pi-responsive-*.png`
for phones (320×640 and 390×844), landscape (667×375), tablet (768×1024), and
desktop (1440×1000). It also checks split panes at 1024×600 and 1536×864.
It exercises the session drawer, folder creation after rotation to 640×320,
unsent starter drafts, session actions, long Markdown,
file downloads, the Browser panel, landscape approval, and draft preservation
while resizing. Use `node web/browser-smoke.mjs --serve` for manual verification
without Playwright; open `http://127.0.0.1:4173` (or set `PORT`) and use the
fixture-only token `smoke-token`. Neither mode connects to a real Pi session.

Pass `--recovery` to check offline recovery, cancelled login retries, cross-tab
logout during a remembered login, and removal of legacy Recents titles.
Set `FOLDERS_TABS_ONLY=1` for session folders, heading creation, sidebar archive,
pinning, permanent deletion, tabs and catalog refresh on desktop/mobile.
Set `SETTINGS_ONLY=1` for the desktop/mobile Settings regression path (including
project MCP visibility, browser idle timeout, subagent cap/status/reset,
validation, notifications, draft preservation, idle and
native-replacement guards, and unsupported-command handling).

The output directory must already exist. Chromium needs its usual OS libraries
and fonts; on Nix-based hosts provide a browser environment (`LD_LIBRARY_PATH`
and `FONTCONFIG_FILE`) or set `CHROMIUM_EXECUTABLE` to a compatible installed
Chromium. The app itself has no Playwright dependency.

The smoke runs desktop (1440x1000) and mobile (390x844, plus a 360px overflow
check): wrong/right login, new session, model change, pasted image, Enter vs
Shift+Enter, streaming deltas, follow-up queue, tools/thinking, all approval
methods, cancellation/expiry, cross-browser resolution, SSE reset and EOF
reconnect, ambiguous post-header network failure without application retries,
stop, session-end cancellation/DELETE, history resume, a late write during a
session switch, no horizontal overflow, memory-only auth by default, optional
remember-me restore across reload, and logout clearing stored credentials. It fails
on JS/CSP errors and saves `pi-workspace-desktop.png` and
`pi-workspace-mobile.png`, plus a failure screenshot when applicable.

### Gray strip below the workspace in LibreWolf

If the sidebar and composer both end above a gray strip, resize the window
vertically. If the strip changes size but the page height changes only in steps,
the browser may be letterboxing the page. Pi fills the viewport the browser
provides; the 95% UI scale applies to the contents, not the viewport. Resize
until the strip disappears to keep the privacy protection. To check the setting,
look for `privacy.resistFingerprinting.letterboxing` in `about:config`. Turning
it off exposes more precise window dimensions to sites.

## Limits

- Requires native ES modules, fetch/ReadableStream, AbortController, and HTML
  dialogs. HTTP on Tailscale works without `crypto.randomUUID` or secure-context
  clipboard APIs. Copy buttons use the legacy click-triggered copy method on
  these origins; browsers that block both copy methods fall back to selection.
- Oversized snapshot responses (HTTP 413) stop automatic reconnect attempts;
  the session can still be ended. Transcript pagination is not provided by Pi's
  `get_messages` command. Read snapshots are not duplicated in SSE replay.
- Markdown is deliberately a small safe subset, not full CommonMark: no
  nested-list parsing, syntax highlighting, or raw HTML. Mermaid preview uses a
  vendored tiny build (see `MERMAID.VENDOR.txt`); no external fonts/CDNs.
- The runtime does not expose token capabilities up front. Read-only and command
  restrictions are learned from explicit scope/allowlist errors, then controls
  are disabled. Profiles/history can be unavailable to a restricted token.
- Stop uses `abort`; existing queued follow-ups are not discarded and may run.
  Approval deadlines are enforced by the supervisor; the frontend does not
  invent a new deadline when restoring a request with only a relative timeout.
- Exited children cannot answer snapshot RPCs. Cached messages and bounded
  stderr remain inspectable in this tab; resume persisted history to reload the
  conversation in a running child. End & archive releases the supervised process
  and moves the persisted conversation into Archived conversations across restarts.
  Drafts are not saved into that history.
- When first joining a delta-only stream mid-message, text before the captured
  cursor is unavailable from `get_messages`. New deltas are displayed immediately;
  the final `message_end` supplies the complete message. Ambiguous message identity
  falls back to an authoritative snapshot.
- Message history is fully rendered, not virtualized. Extremely large
  conversations or tool outputs can be expensive to display.
- This directory does not configure static hosting or modify the backend.

### Session Auto permissions

The toolbar's Auto toggle saves an explicit on/off choice with the native
conversation through the policy extension. Restarting Pi and resuming it from
**PICK UP WHERE YOU LEFT OFF** restores that choice; the UI displays the restored
`autoMode` metadata rather than persisting permission in browser storage.
Fork and revert retain the source's current Auto choice; unrelated sessions and
workflow children do not inherit it. Managed policy must still permit Auto, and
managed denials remain enforced. Conversations with no saved choice resume off.
This is separate from Settings' global defaults for future fresh sessions.
`/auto review` is also retained and displayed as Review, not automatic approval.

### Session usage

**Usage** in the composer shows combined tokens and estimated USD cost for the
main session and its subagents. Open it for input, output, cache reads and
writes, and a separate breakdown by model. These are cumulative counts, not
context window occupancy or a bill. Check your provider for actual charges.
The figures refresh when you open a session, when the agent settles, and when
you open the breakdown or choose **Refresh**. Incomplete totals can omit usage.

### Context window

**Ctx** beside Thinking shows estimated context use and the current limit for
supported OpenAI and Codex models. While idle, open it to see exact counts and
choose **Default**, **400,000**, **500,000**, **Maximum**, or **Custom** (enter
whole tokens, e.g. `456789`). Duplicate choices are omitted. The maximum for
GPT-6.3 Astra is 1,050,000 on the API and 872,000 on either Codex account.
Larger requests can cost more or use more allowance. If the conversation won't
fit, run `/compact` before reducing the limit. Usage can be unknown immediately
after compaction, until the next response.

The choice is saved per conversation, provider, and model, not in browser storage
or global defaults. Reopening restores it; fork/revert carry the active budget.
The change doesn't switch models, clear Fast, rewrite history or rotate the prompt
cache key. Actual cache reuse still depends on the provider and matching input.
Older Pi processes without window support don't show this control. Run
`node web/browser-smoke.mjs --window` for the desktop/mobile control checks.

### OpenAI fast mode

The active-session toolbar beside Auto offers an opt-in **OpenAI fast mode** toggle
with an extra-cost warning, not a global Settings preference. Switching sessions
shows the selected session’s confirmed mode; enabling A does not enable B.
It starts off in fresh sessions. Reopen, fork, and revert retain the session's
choice; changing the selected model turns Fast off. It is not a browser or
future-session default. Managed subagents inherit the parent's live mode at spawn,
including resumed jobs; existing children are not changed retroactively. A child
using an unsupported provider does not send the premium tier. The control sends `/fast on` or `/fast off` through the native-conversation-bound
prompt RPC without sending the draft or attachments. You can toggle while the
agent streams. The next provider request (possibly in the same turn after a tool
call) uses the new choice; an in-flight request is not interrupted or repriced.
It requires a writable session and confirmed available `session.fastMode` metadata (which establishes
extension support without opening Settings or loading the command catalog).
Unknown or unsupported sessions cannot enable it. Prompt acceptance never optimistically
enables fast mode: the UI waits for refreshed metadata, including refreshes triggered
by `agentbox-fast` status events.

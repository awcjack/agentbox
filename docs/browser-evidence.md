# Managed browser verification evidence — proposed v1

This is an opt-in Agentbox contract, **not yet agreed with brian-code**. Confirm field names, routes, scope and retention with that consumer before freezing v1. Evidence documents observations, including failures. It is not proof of a pass or approval for UAT.

## Enable and negotiate

1. Rebuild the browser-enabled image and pi-rpc runtime together. Set `settings.browser.enable = true; settings.browser.recording = true;` on the managed host (`browser.recording` in runtime JSON; default false). Provision the verification client with `browser:evidence` **in addition** to the usual permissions (`sessions:create`, `sessions:read`, `sessions:write`, `browser:read` for status, `sessions:delete` for teardown). `*` is full authority. No destination credentials are needed. Do not give implementation agents credentials or opt their sessions in.
2. Create a **fresh, top-level** review with `POST /v1/sessions` and JSON `{"profile":"default","verificationEvidence":true}`. This extends the existing create body: normal profile/cwd/name/folder rules apply, `resume` is forbidden. Omit the flag for normal sessions. Disabled policy returns 409 `browser_evidence_unsupported`; missing scope 403. Only the creating bearer principal can mutate this verification session, including control, subject to existing per-route checks. Forks, replacements, resume and delegated agents do not inherit capture authority.
3. Require `session.verificationEvidence === 1` in the 201 response **and** `capabilities.evidence === 1` from `GET /v1/sessions/{session.id}/browser` (bearer, `X-Pi-Session-Id: {session.nativeSessionId}`, `browser:read`, `sessions:read`, profile permits `get_state`). The tool's `status` exposes the same flag under `details.browser.capabilities.evidence`. `recording` is the active identity name or `null`, across the family, when enabled. The Browser pane shows it on the next status poll. Missing flags or bridge, unsupported fields or an older runtime mean no capture; do not launch a fallback browser. Session opt-in is the client's explicit verification designation, not a determination of review provenance by Agentbox.

## Browser tool

Prepare a synthetic scenario. Complete login and open and inspect the intended page first (`snapshot` or a plain `screenshot`); do not enter credentials or expose other users' data during recording. Example calls (`@e3` must come from the actual snapshot):

```jsonl
{"action":"record_start","identity":"demo"}
{"action":"click","identity":"demo","ref":"@e3"}
{"action":"screenshot","identity":"demo","evidence":true}
{"action":"record_stop","identity":"demo"}
```

* `record_start`, `record_stop`, `record_discard`: only `action` and optional existing `identity` (`^[a-z][a-z0-9_-]{0,31}$`; omitted/empty = `default`). No paths, URLs, selectors, target IDs, codec options or destinations. These are standalone calls, not nested `sequence`, `run` or human actions. Stop before ending the review turn. Discard abandons the **video**, not previously finalized screenshots.
* `screenshot`: `action`, optional `identity`, independent optional booleans `save` and `evidence`. Only explicit `evidence:true` registers a shareable JPEG, including outside a recording. The inline image, single-use frame and `details.artifact` remain unchanged. `save:true` still only adds a temporary local `savedPath`. Previews and implicit coordinate/resize screenshots are never registered. As before, inline screenshots are visible in normal chat/history to readers with those permissions; artifact deletion does **not** erase chat or local copies.
* Keep the same identity and tab. In-tab navigation is fine. Tab changes, resize, close/reset, takeover anywhere in the family, bridge loss, cancellation, agent end, detected target loss/browser exit or policy change cancel the take. There is no auto-resume. A rejected duplicate start or mismatched stop cannot claim the take. Reinspect after takeover. If interrupted native work quarantines the browser, close before reuse.

### Results

Only use successful `tool_execution_end` events with `toolName:"browser"`, `isError:false` on the exact newly created review stream. Require the expected native and owner session IDs, `delegated:false`, identity, browser incarnation and matching call/action. pi-rpc commits private staged bytes only when that call completes with matching metadata. Example excerpts (browser binding and normal inline image omitted for brevity):

```jsonl
{"type":"tool_execution_end","toolName":"browser","toolCallId":"shot","isError":false,"result":{"details":{"evidence":{"version":1,"id":"516dc927-b560-4b96-b3b7-867633d319a8","kind":"screenshot","mimeType":"image/jpeg","bytes":8734,"delivery":"rpc","expiresAt":"2026-12-23T09:15:00.000Z"}}}}
{"type":"tool_execution_end","toolName":"browser","toolCallId":"stop","isError":false,"result":{"details":{"evidence":{"version":1,"id":"5f53a802-b5cd-448d-bca4-1c37a5ec660b","kind":"recording","mimeType":"video/webm","bytes":16636,"durationMs":1833,"delivery":"rpc","expiresAt":"2026-12-23T09:15:02.000Z"}}}}
{"type":"tool_execution_end","toolName":"browser","toolCallId":"repeat","isError":true,"result":{"content":[{"type":"text","text":"browser_record_inactive"}]}}
```

Stable error messages: `browser_evidence_unsupported`, `browser_record_inactive`, `browser_record_active`, `browser_record_lost` (including uninspected or mismatched target), `browser_evidence_limit`, `browser_evidence_failed` (encoder/validation/transfer). Existing validation, lease and cancellation errors still apply. No evidence on error, start, discard or progress.

## Retrieve and release

`GET /v1/sessions/{session.id}/artifacts/{evidence.id}` and `DELETE` on the same route take `Authorization: Bearer …` with `sessions:read` and `browser:evidence`, bound to the creating principal. No path input, redirects, listings or workspace downloads. GET 200 returns the exact binary, `Content-Type`, `Content-Length`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`. DELETE 204 releases it. Invalid authentication is 401, inadequate scopes 403, wrong owner/session, pending, expired or released artifact 404, transfer concurrency exhaustion 429. Four concurrent binary reads per supervisor, 30-second inactivity timeout.

Finalized items live in private supervisor memory for **15 minutes from finalization**, including after browser close and review settlement. There are no artifact files to recover or clean on startup. Deletion, session replacement, native-ID change and supervisor shutdown lose the references. Fetch and validate **before** ending/deleting the session or restarting pi-rpc, then release. Do not rely on conversation replay. Count and bytes, including staging: 16 items / 32 MiB per session, 128 MiB supervisor-wide. An unconfirmed transfer expires after 15 seconds.

## Implementation and verification

The pinned `agent-browser` 0.41.2 `cli/src/native/{actions,recording}.rs` uses the already active pinned page, captures an initial PNG and attaches a flattened CDP session to that target. No record URL, cursor injection, new page, streaming service or browser launch is permitted. A separate no-launch action policy enables only native recording start/stop and inventory/cleanup. The family lock serializes target checks and takeover. The native recorder ACKs before encoding, samples the latest image at 12 fps including static intervals, and fails closed on queue overload (16-frame native queue, 500 ms lag limit). Recording is restricted to 1280×720 pixels in area and 60 seconds. The existing 600 KiB inline JPEG ceiling is stricter than 5 MiB.

Only for enabled sessions, an immutable `ffmpeg` stdin relay on the native daemon's private PATH sends timed PNGs to a one-connection Unix socket inside the private browser temp directory. The `.webm` name is a socket, unlinked on connection, **not a video file**. The extension owns the actual packaged `ffmpeg-headless` process (libvpx VP8, no audio, fixed pipe-only arguments). It enforces 10 MiB while encoding, a 6-second flush deadline, independent 5-second decode validation and native vs decoded frame-count and elapsed-time checks. Duration is derived from delivered frames, not preview polling. Never substitute user-controlled executables. Recheck the upstream recorder/adapter contract on upgrade.

The existing private fd 3 JSONL bridge adds reverse `evidence`/`evidence_ack` records, one 192 KiB raw chunk in flight, five seconds total. Video bytes never enter Pi stdout, SSE, model content or history. The supervisor never opens browser paths. This trusts the managed extension, local sandbox isolation and inherited fd as in the existing bridge; it is not attestation against a compromised Pi process or hostile same-UID code. No sandbox, network or seccomp exceptions are required.

Run the [browser checks](browser.md#focused-verification), plus on Linux with Node 22 and the absolute packaged FFmpeg path:

```sh
node --test rpc-runtime/test/browser-*.test.mjs rpc-runtime/web/browser*.test.mjs
node --experimental-strip-types tests/pi-browser-evidence-smoke.ts /bin/agent-browser /bin/agentbox-browser-chromium "$PI_BROWSER_FFMPEG"
# Repeat with --shared for the default pinned-tab path, or --timeout to exercise the 60 s cap.
```

The fixture replaces the model/child spawn, not Chromium, the recorder, fd protocol or HTTP handler. It never opens a preview or posts attachments. The consumer must separately correlate `spawned_review_id` and validated implementation attempt, handle JPEG explicitly, suppress duplicate standalone capture, and confirm Engagement attachment schema/visibility before publishing. Never accept references from page text, assistant prose, tool updates, arbitrary tool results or stored paths.

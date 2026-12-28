# Agentbox for Android

A native Kotlin / Compose client for the **Agentbox Pi RPC supervisor**, not a direct client for `pi --mode rpc`. This is an independent Gradle project and is not part of the Nix image build.

## Build and connect

Open `agentbox/android/` in Android Studio or use JDK 17, Android SDK platform 35 and build-tools 35.0.0:

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Run the supervisor from the same revision; older versions without `GET /v1/sync` and the saved message API won't work. A host consuming a pinned Agentbox input needs to update that input separately. No Android-specific server port or WebSocket is needed.

Enter the HTTPS base address (such as `https://pi.example.com/`, **without** `/v1`) and the raw bearer token or password. Use a trusted certificate. Only debug builds allow HTTP, limited to `localhost`, `127.0.0.1` and the Android emulator's host alias `10.0.2.2`. For local development with a reachable host loopback service, use `adb reverse tcp:4098 tcp:4098` and `http://127.0.0.1:4098/` in the debug app. Never forward a production password over untrusted HTTP. The app doesn't follow redirects or put credentials in URLs.

Permissions on the server:

- `profiles:read` and `sessions:read` to browse. Saved messages also require the project's `get_state` and `get_entries` allowlist entries.
- `sessions:write` to record opens, pin, prompt, stop or answer a pending dialog. Allow `prompt` and `abort` for chat controls. Read-only browsing cannot update server retention dates.
- `sessions:create` to start or resume Pi. Reading a saved session alone **does not** launch Pi. Sending a message to a saved conversation resumes it first.
- `sessions:delete` to archive inactive sessions. `sessions:purge` is a separate permanent deletion privilege. Grant it only when needed. The app cannot silently stop a live session to delete it.

## Storage and sync

The app stores one login encrypted with a key in Android Keystore. Room contains app-private **plaintext** titles and text previews, not bearer tokens, raw attachment data or tool arguments. Disable access to the device by others. Android backup is disabled. Sign out in the library menu to clear the login and local database. A server 401 also clears the account.

The library loads from Room first. A separate cursor per project applies metadata changes and tombstones atomically. Message pages use native conversation and entry IDs. When the version is unchanged, opening a fully synced chat skips the message request. Otherwise it catches up from the newest saved boundary. **Load older messages** prepends without invalidating that boundary. A changed branch resets only that transcript. SSE is scoped to the visible live conversation and is distinct from saved history cursors. Reconnects reconcile from the server; the app never resubmits a prompt or approval on reconnect. If a write times out, refresh and verify its result before sending again.

**Clear cached messages** is device-only. On startup and library refresh, the app drops message windows not viewed for 7 days for archived conversations or 30 days for other conversations. It also drops the least recently viewed windows above a 500 MiB budget for cached preview text, not the entire SQLite file. Session titles stay available. Server cleanup is separate, opt-in and described in [Pi RPC history and retention](../rpc-runtime/README.md#permanent-deletion-and-optional-retention). Pinning protects against server cleanup, not eviction on this device.

This first client renders text, tool summaries and bounded tool output, not the web UI's complete Markdown, image, file, subagent or browser views. It does not queue offline writes or maintain an always-on background stream. Refresh the library to pick up changes made on another device.

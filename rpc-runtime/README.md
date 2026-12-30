# Pi RPC runtime

Authenticated HTTP/SSE supervision for Pi RPC processes. It uses Node built-ins
only, creates exactly one `pi --mode rpc` child per API session, and does not
provide a WebSocket endpoint.

## Browser UI

The running supervisor serves the bundled static `web/` chat UI at `/`.
UI and API share the existing `piRpcApi` listener; no separate service,
build-time frontend dependency, or UI enable option is needed. `agentbox pi-ui`
shows that root URL, while `agentbox pi-rpc` checks readiness. The existing
`agentbox pi-web` command is still the separate ttyd terminal UI.

For manual startup instead of starting the server at container boot, configure:

```nix
services.agentbox.settings.piRpcApi = {
  enable = true;
  autoStart = false;
  # Keep the existing auth, profiles, port and allowedOrigins settings.
};
```

Then use `agentbox service start pi-rpc`, `agentbox service status pi-rpc`, and
`agentbox service stop pi-rpc`. The container stays available while on-demand
services are stopped. Visiting the URL does not start the server. `pi-ui` and
`pi-rpc` show a start hint if it is stopped. `autoStart` defaults to true for
existing users and does not affect authentication or profile configuration.
This is separate from `services.agentbox.autoStart`, which controls container
startup at host boot, and from `agentbox pi`, the on-demand interactive CLI.

Open the root URL without SSH, enter the raw bearer token/password, and select
a session folder (or Ungrouped). By default the password stays in page memory only;
optional Remember on this device stores it in localStorage until logout. It never
enters sessionStorage or URLs. Browser API requests
use the Authorization header, including the fetch-based SSE connection. Configure
the exact browser origin (scheme, host, and port) in `allowedOrigins`, including
same-origin use. Protect remote HTTP access with a trusted VPN or terminate TLS
at a trusted reverse proxy; bearer authentication alone does not encrypt traffic.

Type `/` in the composer to discover the selected Pi process's extension,
skill, and prompt-template commands. Arrow keys navigate; Tab, Enter, or clicking
inserts a suggestion without executing it. Escape dismisses the menu. Suggestions
load lazily through `get_commands` (which the profile and read scope must allow),
are cached per selection, and can be reloaded with Refresh. TUI-only built-ins
are not advertised. `/auto on`, `/auto off`, and `/auto status` are suggested only
when the process actually registers `auto`.

To reuse a user message, focus the composer and press **Up** on its first line
for older messages or **Down** on its last line for newer ones. Down past the
newest entry restores the unsent draft. Recall is text-only, scoped to the
selected native conversation, and limited to 100 entries seeded from its loaded
messages plus newly accepted composer prompts. Existing draft attachments are
unchanged; previous attachments are not restored. Nothing is sent until you
press **Enter**. Slash-command suggestions take precedence, and normal multiline
editing, selections, modified arrows, and IME input are preserved. Recall state
stays in page memory; no prompt history is added to browser storage.

Prefix a message with `!` to run a shell command immediately through Pi's RPC
`bash` command (OpenCode / Pi TUI parity). The composer enters a green shell theme
(`>` prompt, Shell badge, Run) while drafting; the transcript shows a Shell tool
card with a live `running · Ns` indicator and streamed output while the command is
active; finished cards collapse like other tools. Output is included in the next
model context. Use `!!` to run a command while excluding its output from context.
Attachments are not allowed with shell prefixes. Stop sends `abort_bash` while a
shell command is running.

### Persistent defaults

Open **Settings** in the session sidebar (the sessions drawer on mobile) with an
idle, writable session selected. The dialog uses the policy extension's existing
`/agentbox-defaults` command; it never writes settings files itself:

- Opening Settings initializes **Model**, **Thinking**, and **Auto** from saved
  metadata without sending any command. Unknown/unset values require an explicit
  selection; older metadata without auto never silently selects Off.
- **Save defaults** sends one atomic
  `/agentbox-defaults save <provider>/<id> <thinking> <on|off>` command after all
  three inputs are valid. Model/provider case and slash-containing IDs are kept.
  Thinking offers `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`,
  independently of the live model's supported levels.
- Refreshes preserve all selections while Settings is open; reopening loads saved
  metadata again. Saving does not change the live session's model, thinking, or auto.
- Auto approves asks; denials still apply. Saving On requires the extension's
  broad-authorization confirmation after the dialog closes. Cancelling or declining
  saves none of the three values. RPC acceptance alone is not proof of saving.
- Legacy per-setting and status CLI commands remain available in the extension,
  but the dialog uses only the combined save.

These defaults are global across projects sharing the Pi agent directory, not
project-specific. They apply to future fresh sessions, not changes to the
selected session's live model, thinking level, or auto mode. Resuming a session
does not apply fresh-session defaults. Fresh sessions apply saved thinking after
selecting the model, clamped to its capabilities. An explicit CLI/profile model
or `--thinking` choice takes precedence. Managed policy can still make auto unavailable.

Settings preserves the unsent draft and attachments and sends only a command via
`POST /v1/sessions/:id/rpc`, with the displayed native-session precondition.
It requires `get_commands`, `prompt`, `sessions:read`, and `sessions:write`, plus
extension UI replies for confirmation. Unsupported/undiscoverable commands fail
closed instead of becoming model prompts. Controls are locked while saving;
streaming, queued work, pending UI, conversation replacement, and offline/read-only
sessions prevent starting settings operations. Failed writes are never retried.
Refresh retries command discovery; upgrading the extension requires a new process.

### Default persistence in sandboxed sessions

Sandbox config copies remain private and disposable. Explicit default saves go
through a defaults-only supervisor bridge (fd 6) to Pi's shared global settings,
using Pi's settings lock. New sessions read that same store. Authentication and
arbitrary settings are never exposed through this bridge or mounted writable.

A bridge write requires a matching user-issued defaults command; auto-on also
requires its broad-authorization confirmation. Bridge failures report a save
failure, never silently save to the disposable copy. Restart the pi-rpc service
after upgrading to enable the bridge for newly launched sessions.

### Session thinking level

The thinking-level selector beside the model shows Pi's current reasoning effort.
Available choices come from `get_available_thinking_levels` for the selected
model, including `xhigh`/`max` only where supported. A model with only `off` shows
that value without an editable choice. Discovery failures leave the current
level visible but disable changes; Refresh retries discovery. Changes use
`set_thinking_level`, require `sessions:write`, carry the displayed native-session
identity, and are confirmed by `get_state`; failed writes are never retried.
The selector is disabled while streaming, compacting, changing models, or without
write access. Custom command allowlists must include `get_available_thinking_levels`
and `set_thinking_level`; both runtime and Nix defaults include them.

If metadata does not report auto-mode support, the header shows **Auto: unknown**,
not a misleading off state. The browser refuses to send `/auto` to the model in
that case. Deploy the updated runtime and policy extension and start a new Pi
session; merely refreshing the page does not upgrade an existing child process.

Profiles define administrator-owned workspace roots and history directories. In the
browser UI they appear as **Projects**: each project root is one profile
(`cwd` + `sessionDir`). Choosing a project's **+** (or New Session after selecting
that project) starts Pi in that profile's cwd. Nested sidebar folders are only
organizational labels inside a project; they do not change the working directory.
The New Session dialog shows the selected project and an optional session-folder
label. Each project/folder heading has a **+** that preselects that target without
toggling collapse. API clients may still request an explicit cwd within a profile
root; both the path and its canonical target are checked so symlinks cannot escape
that root. The UI uses native Pi sessions and credentials; it does not convert
OpenCode conversations or import OpenCode authentication. Each additional profile
needs a distinct, non-overlapping persistent session directory. Pi provider
credentials in environment variables must be explicitly mapped into the profile,
separate from the browser's RPC password.

Optional `autoDiscoverProfiles` scans one absolute root at supervisor startup and
on authenticated `GET /v1/profiles` requests, synthesizing a profile for each
immediate child directory (`cwd=<root>/<name>`,
`sessionDir=<sessionDirPrefix>/--<name>--`). In the browser, click **Refresh** (or
reload the page) after creating `/workspace/<project>` to show it as a Project
without restarting Pi RPC or Agentbox. Existing sessions and drafts are preserved;
the lightweight session-status poll does not rescan projects. Explicit `profiles`
entries always win on name conflicts. Discovery skips invalid profile names,
excluded names, `excludePrefixes` (default `tmp-`), non-directories, and symlink
targets outside the root. Live discovery only adds profiles: previously registered
projects remain available until supervisor restart even if their directory is
removed, preserving session/history ownership. These retained projects count
toward `maxProfiles`.

Discovery fails closed when the root is missing, the profile limit is exceeded,
or directory/security validation fails. At startup this prevents launch; a failed
live scan returns `503 profile_discovery_failed` without changing the existing
project list or orphan-history assignments. Restore the workspace or resolve the
limit/validation problem, then retry **Refresh**. The discovery policy and
credentials are fixed at startup; this is not configuration hot reload.
Keep the explicit default `sessionDir` as a sibling path such as
`.../sessions/--workspace--`, not the shared prefix directory itself, or overlap
checks reject startup. Pi still loads each project's `AGENTS.md` / `CLAUDE.md`
from that profile's cwd. Filesystem isolation is controlled separately below.

### Per-project MCP tool visibility

Click **MCP** beside a Project heading to hide all tools from one of its managed
MCP servers, or enter exact, case-sensitive server tool names (one per line,
without the `mcp__<server>__` prefix). To restore tools, uncheck **Hide all tools**
or remove the individual names and save. **Clear all selections** followed by
**Save visibility** removes the Project's preference entirely.

Pi RPC saves the preference on the server (under `~/.pi/agentbox-rpc-project-mcp/`)
and applies it when it next launches a Pi process for that Project, including
resume, fork, and revert. Delegated `task` children inherit their launching Pi
process's filter. Already-running sessions, other Projects, and standalone Pi
are unchanged. This affects tool registration, not connections or permissions:
enabled servers are still connected and queried for their tool lists, and the
preference cannot expose tools blocked by managed policy. It is not a network
or credential isolation boundary.

### Session resource presets (NixOS)

Opt in on **system Docker** with the systemd cgroup driver, cgroup v2 CPU and
memory controllers, private PID namespaces, a recent runc with `exec` fallback
to the init leaf, and RPC filesystem sandboxing. Not for rootless Docker,
user-namespace remapping, privileged containers, Podman or macOS. Example:

```nix
services.agentbox.settings.piRpcApi = {
  enable = true;
  sandbox.enable = true;
  resourcePresets.rust = {
    memoryHigh = 8 * 1024 * 1024 * 1024; # bytes, throttle/reclaim
    memoryMax = 12 * 1024 * 1024 * 1024; # bytes, required
    cpuLimit = 2; # whole cores of bandwidth
    cargoJobs = 2;
    cargoDebug = 0;
  };
  # Optional for an explicit or discovered profile:
  # resourceDefaults.my-project = "rust";
};
```

Select **rust** in **New session**, or open **Resources** on a running session
for current and peak cgroup memory, OOM kill count and live CPU/memory changes.
Peak is unavailable on older kernels. Lowering the hard limit can kill running
processes, including Pi. `memory.high` encourages reclaim; it cannot make an
oversized build fit. **Shared** removes per-session limits, not Docker's limits.
This is not a reservation: multiple groups together can still exhaust the
container. Swap policy remains inherited. Work handed to an independent service
(e.g. an external daemon) is not a descendant and isn't charged here.

At **launch**, the example sets `CARGO_BUILD_JOBS=2`, `CARGO_PROFILE_DEV_DEBUG=0`
and `CARGO_PROFILE_TEST_DEBUG=0` for Pi and its children. No `.cargo/config.toml`
changes. These are defaults, not enforcement: e.g. `cargo build -j 8` overrides
the job count but not the kernel limits. Changing a live preset does not rewrite
running processes' environments. Use `cargo build -j 2` in an existing shell
or resume the conversation to pick up launch settings.

`GET /v1/profiles` advertises `resourcePresets` and `resourceDefaults` when enabled.
`POST /v1/sessions` accepts `resourcePreset` (name or `null` for Shared). Omission
preserves the choice for the saved native ID, otherwise uses the project default
or Shared. Fork/revert inherit the current preset in a new group. An unknown
saved name requires an explicit replacement on resume (`sessions:write`).
`GET /v1/sessions/:id/resources` requires `sessions:read`; `PUT` requires
`sessions:write` and exactly `{"resourcePreset":"rust"}` or a null value. Send
`X-Pi-Session-Id` with the native UUID to guard against conversation replacement.

The NixOS module owns `--cgroup-parent=system-agentbox.slice`; do not specify a
second parent. A socket-activated host helper checks peer credentials, Docker
scope, PID namespace, launcher parentage and the managed preset. It moves
existing processes into a `main` leaf on first use so the Docker scope can
have child controllers. A launcher waits on a private pipe until its `pi-<uuid>`
leaf is configured and placement confirmed. This precedes Bubblewrap, Pi and
all local Bash, detached builds and workflow children. The broker socket is
outside Bubblewrap; neither a writable cgroup mount nor Docker access is needed
inside Agentbox. Empty groups are removed on exit or the next launch.
With presets enabled **all** launches, including Shared, require placement;
broker failure never falls back to unconstrained execution. With no presets
there is no broker, extra mount or launch gate.

After a container recreation, check the host journal for `agentbox-pi-resources@*`
if placement fails. On a test host, start a Shared and a rust session, check
`/proc/self/cgroup` in each Bash and its children, and compare their distinct
leaves under `/sys/fs/cgroup/system.slice/system-agentbox.slice/docker-*.scope/`
on the host. Confirm `memory.high`, `memory.max`, `cpu.max` and that switching
one preset changes only that leaf. Verify `docker exec` still works. No OOM
stress test is necessary on a production host.

### Per-profile filesystem sandbox

Agentbox's NixOS and nix-darwin container modules enable
`settings.piRpcApi.sandbox.enable` by default. Each RPC Pi process starts through
Linux Bubblewrap, with a fresh mount/PID/user namespace, dropped capabilities,
private `/tmp`, `/run`, and agent home, and a minimal `/dev`. The selected
profile's canonical `cwd`, a single native JSONL file, a per-conversation task
directory and private output at `/mnt/data` are bound read-write. The supervisor
prepares the native file before launch, even for an empty conversation. It never
mounts the profile's whole `sessionDir`. Each sandbox sees the file at its normal
path and the task directory at `sessionDir/.tasks`; on the host, back up the
hidden `sessionDir/.families/<native-id>/` directories with the parent histories.
Required system and managed runtime files are read-only. File tools, extensions,
language servers, shell commands and delegated children inherit the same boundary.

Different main sessions in one project have independent histories, not separate
working trees. They can still affect one another through project files (including
`AGENTS.md`), Git, shared defaults, explicit mounts and external services. The
supervisor and authorized API clients retain profile-wide history access. This
does not isolate standalone CLI processes. Selecting a subfolder narrows the
project mount to that folder. Symlinked cwd/session paths are rejected rather
than silently granting their targets. Profile roots must be distinct from their
session storage and cannot be broad/reserved roots such as `/` or `/workspace`.
Use canonical project-specific profiles; an ancestor project mount necessarily
includes its descendants, so do not treat nested profile roots as isolated peers.

Set `PI_RPC_DISK_CACHES=1` in the **supervisor** environment to back each
sandbox's `/tmp` and build caches with fresh directories under the outer
container's `/var/tmp`. Use disk-backed storage there. The runtime rejects
tmpfs and ramfs. Gradle, Cargo, rustup, Maven, npm, Bun, Kotlin, Konan,
pnpm, XDG caches and the user-local Nix store under `~/.local/share/nix`
are private to one process. The rest of the home
directory, including Pi's copied settings and credentials, stays on tmpfs.
Child exit removes the temporary tree asynchronously. These caches do not
persist across resumes, and disk use is limited by available container space.

Additional trusted grants are configured with
`settings.piRpcApi.sandbox.readOnlyPaths` / `readWritePaths`. These expose the
same paths to **every** profile and explicitly widen the boundary. Paths must
exist and be canonical; broad, reserved, and overlapping mounts are rejected.
Installed home-directory skills are not exposed automatically; explicitly grant
read-only access to `/home/agent/.pi/agent/skills` if needed. Extra sockets, SSH
keys, browser displays, and cloud credential files are not implicitly exposed.
The managed `/home/agent/.gitconfig` is exposed as a single read-only file, so
Git retains the configured author name/email without exposing the rest of the
home directory. Missing Git configuration is allowed. Global configuration writes
are blocked; use repository-local `git config` for project overrides. Included
configuration files, signing keys, and credential-helper data outside the allowed
mounts remain unavailable unless separately granted. External MCP services retain
their own permissions; this sandbox cannot restrict a remote tool's filesystem or
database access.

Authentication, settings, and models are seeded from the agent's existing files
into **private writable copies**. For existing OAuth logins, packaged Pi and
delegated tasks use the supervisor's current login. After `/login` for the
affected account in Pi Agent, retry in the same conversation. A first login
not present in the startup copy requires a new process. The supervisor uses
Pi's shared login-file lock to persist rotations. The socket (historically
`PI_RPC_CODEX_AUTH_SOCKET`) accepts a provider ID only. The supervisor derives
the allowed providers from the packaged SDK's built-in OAuth providers, plus
`codex-work` and `cursor`. It returns access and expiry and, for GitHub Copilot,
the enterprise domain needed for API routing. It never returns refresh tokens,
executes project extensions, runs API-key commands or accepts file writes.

API keys, environment credentials and other extension providers are not
synchronized. Changes to private copies disappear on exit. The startup copies
remain readable by the process. Networking is inherited, not filtered: this is
not a credential-confidentiality or network-exfiltration boundary.

Bubblewrap requires Linux user namespaces and compatible outer-container seccomp,
AppArmor, and kernel settings. Docker's default policy and Agentbox's narrow
`browser` preset do not permit this launcher's namespace/mount setup. For an
unprivileged x86_64/aarch64 Docker container, explicitly configure:

```nix
services.agentbox.settings = {
  enableDocker = false;
  hardening.seccompProfile = "browser-rpc";
  piRpcApi.sandbox.enable = true;
  # Additional explicit relaxation if Docker's system-path masks deny procfs:
  # hardening.allowNestedProcMount = true;
  # hardening.noNewPrivileges = true; # required for the relaxation; disables sudo
};
```

If namespace creation succeeds but Bubblewrap reports `Can't mount proc on
/newroot/proc: Operation not permitted`, Docker's default system-path masks may
be preventing the kernel from mounting a fresh procfs inside the nested user/PID
namespace. AppArmor/LSM rules can independently cause the same error. After
reviewing the container-wide tradeoff, enable both commented hardening options
above and recreate the container. `allowNestedProcMount` emits
`--security-opt systempaths=unconfined`: this removes **all** Docker default masked
and read-only system-path protections, including under `/proc` and `/sys`, not
just a single proc mount restriction. It defaults off and requires `browser-rpc`,
`noNewPrivileges = true` and enabled RPC filesystem sandboxing. This does not
disable AppArmor or seccomp; a remaining LSM denial requires separate review.
Do not bind the outer `/proc` into RPC sessions: that would expose sibling
processes and potentially their filesystem roots, undermining profile isolation.

This opt-in retains Chromium's sandbox and RPC filesystem isolation but exposes
additional namespace and mount syscalls **container-wide**; see the
[policy contract](../security/seccomp/README.md#rpc-bubblewrap-preset).
Recreate the container after changing the policy; restarting Pi or pi-rpc is not
enough. Consumers pinned to an older Agentbox input must update that pin to a
revision containing this preset before selecting it. A local sibling checkout
does not update the pinned input. Host AppArmor/LSM restrictions can still block
user namespaces or mounts and require a separately reviewed host policy.

Unsupported environments fail closed: Pi is never
launched directly as a fallback. Do not solve namespace failures with privileged
containers or broadly disabling security policy. Validate the isolation integration
test in the actual deployment environment before relying on the boundary.
Disabling `sandbox.enable` explicitly restores the previous shared-filesystem
behavior. Independently launched interactive Pi sessions are not covered.

### Opt-in ephemeral Nix builds

RPC children cannot use the outer container's Nix daemon. To allow Nix builds
inside the filesystem sandbox, opt in explicitly:

```nix
services.agentbox.settings = {
  enableNix = true;
  piRpcApi.sandbox = {
    enable = true;
    nixBuilds = true;
  };
};
```

`nixBuilds` defaults to `false` and requires both `sandbox.enable` and an image
built with `enableNix`. On Darwin, rebuild the image on Linux with Nix enabled.
Each RPC child gets an ephemeral private writable `/nix/store` and private Nix
database. Image package paths are mounted individually read-only; neither the
outer daemon nor its socket is exposed. The private store and installed packages
are lost when the child exits, and are not shared with other RPC children.

Nix's inner build sandbox is disabled; the existing Bubblewrap filesystem
boundary still applies to builds and their descendants. Builds can consume
substantial memory, disk space, and network bandwidth, and repeated sessions may
repeat downloads and builds. This option adds **no resource or network
isolation**: networking remains inherited, and there are no per-child resource
limits. Builds have the same project files and explicitly granted credentials
as the RPC child; they are not isolated from that child's work. `/nix` uses
private temporary storage, so large builds can exhaust container memory.
Exceptionally large image closures can exceed Bubblewrap's 9,000-argument limit
(each projected store path uses three entries); launch fails closed with a
smaller-image diagnostic rather than dropping isolation.
This is not a replacement for host/container resource or network controls.
Consumers pinned to an older Agentbox revision must update their input before
using this option; changing a sibling checkout does not update that pin.

Before enabling on a host, rebuild the image and run the image integration test
**outside an existing RPC sandbox**, from this checkout inside the new container:

```sh
node --test rpc-runtime/test/nix-builds.test.mjs
```

The image integration test must pass, not skip. It exercises closure registration,
private store writes and an offline build sourcing a new `stdenv.sh`, without a
daemon socket. Without a built image seed, only the planner tests run; those are
not proof that builds work on the deployment host. No extra namespace/seccomp
permissions are requested by this feature.

### Messaging across sandboxed sessions

Sandboxed RPC sessions use a supervisor-owned `pi-post` broker, automatically.
The supervisor persists metadata and queues in its `~/.pi/agent/post` (or
`PI_POST_DIR`). Each Pi receives only its authenticated duplex channel on fd 5;
fd 3 remains browser-only, fd 4 remains Bubblewrap argument transport, and fd 6
carries only explicit default-setting operations. The
bootstrap closes all other inherited descriptors. The registry, mailbox tree,
sibling projects, and sibling histories are never mounted into the sandbox.

The supervisor fixes the principal from the launch/resume identity, not from
child stdout or request-supplied roots, PIDs, sender fields, or paths. Presence
tracks live channels. It validates archive markers outside the sandbox before
discovery, resolution, enqueue, and delivery checks; unknown/unreadable archive
state fails closed. Message bodies remain explicitly untrusted peer context.
Queues survive supervisor restarts and are scoped to the recipient; polling and
acknowledgment retain at-least-once delivery behavior.

A private per-sandbox relay lets delegated descendants register under their
supervisor-authorized main session and lets the CLI act as its owning session.
Workflow children inherit the relay socket, never the supervisor fd. Relay sends
are limited to same-main targets: shell/child code cannot use it to bypass the
main tool's cross-main human approval. A main session's `send_message` tool can
reach another main after the existing policy approval. Central byte, backlog,
frame, peer, and root-wide rate limits apply to tools and relay clients alike.
The broker does not offer arbitrary file access, raw history reads, automatic
unarchiving, or remote session startup.

Restart the supervisor and reopen both sessions after rollout so they register
in the shared broker. An old sandbox's private registration cannot be recovered
after its tmpfs disappears. Broker/relay errors never fall back to the isolated
home-directory registry. Unsandboxed/interactive Pi retains local `pi-post`
behavior; legacy records with a validated history location can remain discoverable
as offline records, but only broker-attached sessions have broker live leases.

### Opt-in SSH-agent forwarding

Forwarding is disabled by default and must be granted per profile. First arrange
for a **dedicated** SSH agent's Unix socket to be reachable inside the outer
Agentbox container. Then configure:

```nix
services.agentbox.settings.piRpcApi = {
  sandbox = {
    sshAgentSocket = "/run/dedicated-ssh-agent.sock";
    sshKnownHostsPath = "/home/agent/.ssh/known_hosts";
  };
  profiles.my-project.sshAgentForwarding = true;
  # Optional grant to every discovered project (explicit profiles keep their setting):
  # autoDiscoverProfiles.sshAgentForwarding = true;
};
```

For a dedicated host-side agent, an explicit outer-container volume can supply
its socket; adapt the source path and permissions to the host:

```nix
services.agentbox.extraVolumes = [
  "/run/user/1000/agentbox-ssh-agent.sock:/run/dedicated-ssh-agent.sock:ro"
];
```

The forwarded socket must already exist, be canonical, and be accessible to the
container's agent UID. No agent is started and no keys are loaded automatically;
interactive-shell SSH agents do not automatically supply a stable socket to the
RPC service. Platform-specific host-agent forwarding (including Docker Desktop)
is separate from this per-profile grant.

Opted-in sandboxes receive only the socket at `/run/pi-ssh-agent.sock`, with
`SSH_AUTH_SOCK` set accordingly, plus a read-only `known_hosts` file at its normal
agent-home location. Populate that file using trusted host keys via Agentbox's
`settings.sshKnownHosts`, or configure another canonical trust file. Missing,
non-socket, or symlinked agent paths and missing/invalid trust files fail closed.
Neither source may be inside any profile workspace/session tree; the socket also
cannot live in shared runtime mounts. Private key files and parent directories
are not exposed. Opted-out profiles have `SSH_AUTH_SOCK` unset, regardless of
profile environment mappings. Forwarding requires the filesystem sandbox.

**A read-only socket mount does not make the SSH-agent protocol read-only.**
Clients can authenticate/sign with all loaded identities and can list, add, or
remove identities. A malicious project can use the agent to access other
repositories/servers or disrupt other projects sharing it. Use a dedicated,
least-privilege agent, not an unrestricted personal agent. Host verification is
not disabled, and no SSH configuration or private keys are copied. If the agent
replaces its socket, restart affected RPC sessions (and recreate an outer file
bind mount if necessary); existing mounts pin the old socket inode.

For standalone runtime JSON, opt in with `piRpcApi.sandbox.enable = true`;
`executable` selects an absolute immutable Bubblewrap path, defaulting to the
packaged `PI_RPC_SANDBOX_EXECUTABLE`. The package also supplies immutable bootstrap
shell/coreutils paths. Standalone JSON without `sandbox` retains legacy behavior.

When a previously discovered project's working directory is missing at startup,
its `--name--` history folder is attached to the **default** profile as an extra
session directory. Those conversations stay listed under default (never hidden)
until the project directory returns and discovery recreates the project profile.
Resuming such a session falls back to the default workspace root when the saved
cwd is missing. Before starting Pi, the runtime atomically updates the saved
session header cwd to that root, preserving the session ID, file location and
conversation entries. This fallback is persistent: once resumed, the session
stays under default even if the old project directory returns. Inaccessible or
out-of-workspace existing directories are rejected rather than rebased. If
`sessionDirPrefix` itself does not exist yet (fresh install or empty volume),
orphan scanning is a no-op rather than a startup failure.

Image prompts include base64 overhead in the JSON body. For example, set
`limits.maxBodyBytes` to `8388608` and `limits.maxRecordBytes` to `16777216` for
larger image-bearing requests and Pi records. These are finite limits, not an
unlimited upload endpoint; large transcripts and event replay remain bounded.

## Configuration

`main.mjs` reads `PI_AGENTBOX_RUNTIME_CONFIG`, defaulting to
`/etc/agentbox/pi-runtime.json`, and consumes its `piRpcApi` object:

```json
{
  "piRpcApi": {
    "host": "127.0.0.1",
    "port": 4098,
    "executable": "/bin/pi",
    "allowedOrigins": ["https://agent.example.com"],
    "auth": {
      "tokens": [
        {
          "sha256Env": "PI_RPC_TOKEN_SHA256",
          "scopes": ["profiles:read", "sessions:create", "sessions:read", "sessions:write", "sessions:delete"]
        }
      ]
    },
    "allowedCommands": ["prompt", "abort", "get_state", "get_messages", "get_session_stats"],
    "profiles": {
      "default": {
        "cwd": "/workspace",
        "sessionDir": "/home/agent/.pi/agent/sessions/--workspace--",
        "args": ["--approve"],
        "envReferences": { "PROVIDER_TOKEN": "PI_PROFILE_PROVIDER_TOKEN" }
      }
    },
    "autoDiscoverProfiles": {
      "enable": true,
      "root": "/workspace",
      "sessionDirPrefix": "/home/agent/.pi/agent/sessions",
      "excludePrefixes": ["tmp-"],
      "maxProfiles": 64,
      "envReferences": { "PROVIDER_TOKEN": "PI_PROFILE_PROVIDER_TOKEN" }
    },
    "limits": {
      "maxSessions": 16,
      "idleTimeoutMs": 1800000
    }
  }
}
```

Generate a digest without putting the token or digest in the Nix-generated
runtime config, then place the assignment in the secret environment file:

```bash
printf 'PI_RPC_TOKEN_SHA256=%s\n' "$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)"
```

Alternatively, replace `sha256Env` with `"tokenEnv": "OPENCODE_PASSWORD"` to
reuse a raw bearer token already present in the secret environment file. It is
hashed at supervisor startup. Each runtime token entry must specify exactly one
of `tokenEnv`, `sha256Env`, or `sha256`; they are mutually exclusive. The managed
Nix modules emit `tokenEnv` only when non-null and otherwise emit `sha256Env`,
whose default remains `PI_RPC_TOKEN_SHA256`. Never put raw secrets in Nix options.
Raw tokens must be non-empty printable ASCII without whitespace. A password with
spaces cannot be reused as this API's bearer token; use a separate random token.

`tokenEnv`, `sha256Env`, and profile `envReferences` are resolved from the process
environment at startup and fail closed when missing. The lower-level runtime API
continues to accept an inline `sha256` digest and literal profile `env` for
non-Nix embedders, but managed Agentbox configuration never emits either.

The child does not inherit the supervisor environment. It receives a fixed
baseline (`HOME`, user/XDG paths, locale, terminal, executable path, temporary
directory, and system CA paths) plus only its profile's explicit `env` and
`envReferences`. An RPC token or token-hash variable cannot be referenced by a
profile.
The configured executable must be absolute and must resolve at startup to a
path under `/nix/store`; the resolved path, not the mutable symlink, is used for
all children. Unknown keys at every RPC configuration level are startup errors.

Profile `allowedCommands` may narrow the global command set. Session
switch/fork/clone/new-session, HTML export, and raw `extension_ui_response` are
always forbidden. User shell (`bash`) is allowed by default so the web UI can
run OpenCode-style `!command` / `!!command` without prompting the model.
Profile arguments also cannot set supervisor-owned mode,
name, session, session ID, session directory, continue, resume, or fork flags.
Extension dialogs must use the checked UI endpoint.

Resume accepts only a complete UUIDv4 or UUIDv7, never a path or partial
identifier, and requires the selected profile to have a `sessionDir`. The
supervisor resolves an exact, unique regular file with matching header ID and
working directory within the profile root, rejects session-file symlinks, then
passes that server-owned path to Pi. Resume restores the header's cwd after
checking that its folder still exists within the approved root.
New sessions receive a supervisor-owned `--session-id` immediately; concurrent
resumes of the same native ID are rejected across all profiles, including
directory aliases or copied files retaining that ID. This does not lock out an
independent CLI process: stop that process before resuming its conversation.
Configured profile directories must be normalized and non-overlapping.

History scans direct files only, with up to 10,000 directory entries and the
latest 1,000 candidate files; the response includes `truncated` when capped.
Only bounded header/tail windows are read, so very old display names may fall
back to the first prompt or an untitled label. For normal CLI continuity in
`/workspace`, use `/home/agent/.pi/agent/sessions/--workspace--`, not its parent
directory. Browser-created subfolder sessions share the profile's configured
sessionDir and retain their own cwd in the session header; CLI sessions in other
per-cwd directories are not automatically imported.

## API

The static UI shell/assets and the two health routes are public; session data
and all `/v1` routes require `Authorization: Bearer <token>` and the listed scope.
An Origin header is optional for non-browser callers except browser control
POSTs; when present, it must exactly match `allowedOrigins`.

### Start a supervised session from the command line

`agentbox pi-rpc` checks readiness; `agentbox pi` opens the separate interactive
TUI without RPC's per-profile Bubblewrap sandbox. To start the same kind of
session as the chat UI, call the running supervisor with `sessions:create`.
Isolation is configured on the server (`piRpcApi.sandbox.enable`), not by the
request. For example, in Bash on a host that can reach the loopback listener:

```bash
read -rsp 'RPC bearer token: ' rpc_token; echo
printf 'Authorization: Bearer %s\n' "$rpc_token" |
  curl -fsS -H @- --json '{"profile":"default"}' http://127.0.0.1:4098/v1/sessions
unset rpc_token
```

Replace `default` with your configured project profile. The response includes
`session.id` and `session.nativeSessionId`. Open the running session in the chat
UI or send commands to `POST /v1/sessions/:id/rpc`. This starts a child, not an
interactive terminal, and does not submit a prompt. To resume saved history,
include `"resume":"<native UUID>"` in the JSON body.

### Read-only subagent conversations

Expand a task card and choose **Open child conversation** to inspect the child's
saved prompts, thinking, tool calls/results, images and responses, rather than
only its capped task output. The viewer updates every two seconds while open.
**Back to main session** (or Escape) returns to the still-mounted parent with its
draft and conversation position preserved. Viewing never starts, resumes or sends
messages to a child; parent work continues in the background.

`GET /v1/sessions/:id/subagents/:taskId` requires `sessions:read`, profile
`get_state`/`get_entries` permissions, and `X-Pi-Session-Id` bound to the current
running, unlocked parent. Only task IDs authorized by structured results or
current-branch task progress are readable. Responses contain the parent
`nativeSessionId`, child `taskId`, `leafId`, and `messages` entries with
`entryId`, `parentId`, and the original Pi `message`.

History must be a unique, bounded regular JSONL file in the parent's task
directory, with matching task ID and cwd. Symlinks, caller paths and unrelated
histories are rejected. Incomplete trailing records are ignored while children
append messages. On first sandboxed resume of a legacy flat history the supervisor
copies eligible current-branch tasks into private storage. Like Pi, it skips
blank or malformed records after the validated session header. If the current
branch has a missing ancestor, no legacy tasks are imported. Fork and revert copy
eligible tasks from the retained prefix, not writable links to the source.
Missing, oversized or invalid historical tasks may be unavailable. Unsandboxed
Pi retains the flat layout. The viewer does not start writable child sessions.

### Session usage

`GET /v1/sessions/:id/usage` requires `sessions:read`, `X-Pi-Session-Id` set to
the running parent's native UUID, and allowed `get_state`, `get_entries` and
`get_session_stats` commands. It returns `nativeSessionId`, `main`, `children`
(by task ID), `models`, `total` and `incomplete`. Each row counts `input`,
`output`, `cacheRead`, `cacheWrite`, their sum `totalTokens`, and estimated USD
`cost`. No prompts or conversation paths are returned. The read-only Pi tool
`get_usage` takes no parameters and uses the same accounting for recorded tasks.

Like Pi statistics, totals include all entries in a counted transcript, including
compacted messages, tool usage and recorded summaries. Only tasks referenced by
the current branch are included, once per ID even when resumed. RPC can also
include matching live task progress. A fork includes its copied history, so do
not add fork totals together for billing. Refresh to see newly persisted usage.
Missing or truncated records can leave the total incomplete; child reads use the
per-history record size limit and a 128 MiB combined scan budget. Oversized parent
snapshots fall back to main-only Pi stats. These figures do not measure remaining
context or subscription quota; consult provider billing for actual charges.

### Managed browser preview and control

With a browser-enabled image/configuration, the **Browser** pane previews the
selected live conversation's browser identity. The **Browser identity** selector
lists temporary identities opened by the main agent (not delegated agents), with
independent cookies/storage for multiple accounts on the same domain. The agent
creates one with `browser {action:"open",identity:"work",url:"https://example.com"}`;
use that identity on subsequent calls. Omitted or empty identity means `default`.
Release control before switching; switching clears frames, references and drafts.
Identities are not saved login profiles or RPC project profiles.

Within an identity, frames list the main agent's tabs as `tabs:[{tabId,title,active}]`
(up to 32, including site-opened popups with verified ownership). Tab changes use
ordinary frame-bound `input` requests under human control: `{action:"tab_new"}`
opens a blank tab; `{action:"tab_switch",tabId:"t2"}` and `{action:"tab_close",tabId:"t2"}`
select or close a listed tab. Keep one open. Tabs share the identity's login;
delegated agents' tabs are not selectable.

It uses the existing HTTP listener and a private inherited fd to Pi, not public CDP or WebSockets. Preview never starts a
browser. Routes require `X-Pi-Session-Id`, the current running/unlocked session,
and profile `get_state` permission:

- `GET /v1/sessions/:id/browser` — status; `sessions:read` + `browser:read`.
- `GET /v1/sessions/:id/browser/frame` — bounded JPEG/ref frame; same scopes.
- `POST /v1/sessions/:id/browser/control` — acquire/renew/release/fresh-frame input;
  additionally `sessions:write` + `browser:control`, profile `prompt`, and Origin.

Both GET routes accept optional `?identity=work`; control POSTs accept optional
`identity:"work"` at the top level alongside `operation` (never inside `request`).
Names match `[a-z][a-z0-9_-]{0,31}`; missing or empty means `default`
(`?identity=` or `identity:""`). These routes never create identities, and replies
always use the canonical name `default` rather than an empty string. Replies
include `identity`; status also returns `identities:[{name,ready}]` (at most eight, including default). Browser incarnation,
frame and lease bindings must match that identity as well as the native session.

With control held, click the preview and type or paste directly, including editing
keys and Cmd/Ctrl+A. Coordinate clicks use `{action:"pointer",x,y}` within the
acknowledged frame; focused text uses `{action:"type",text}`. Both retain the same
lease and consumed-frame checks as reference input. The agent's `browser` tool
also exposes `pointer`, `type`, `wheel`, and `resize`, using separate single-use
agent screenshot IDs (60-second lifetime); human preview IDs/leases cannot be
used by that tool. Human takeover blocks it and invalidates its earlier frames
across the delegated family. The frontend buffers only unsent input in memory, bounds its size, and
discards it after five seconds waiting for freshness or when control is lost.
Wheel input uses `{action:"wheel",x,y,deltaX,deltaY}` with integer deltas bounded
to ±2000; `{action:"resize",width,height}` changes the remote CSS viewport within
320–2560 by 240–1600. Frame responses carry the actual width and height. Presets
and custom sizes are available in Browser viewport; local frame resizing and
expansion are independent display controls. Viewing polls at 1 fps; takeover
polls at up to 4 fps. Renewal preserves fresh frames under the unchanged lease.
Frames also project the current page `url` (HTTP(S) or `about:blank`, with embedded
credentials removed). The URL bar supports Enter/Go, Back, Forward and Reload
under the same control permissions and frame guards, and remains visible when expanded.

Wildcard tokens retain full authority. Tokens are operator-wide capabilities,
not per-user ownership. All responses are no-store; frames and leases never enter
Pi stdout, history or SSE replay. Takeover leases expire after 30 seconds, bind to
the principal/native session/browser incarnation and pause structured browser
operations across the delegated family. No mutation retries. A failed/expired
browser requires explicit agent recovery; a permanently closed private bridge
returns `browser_bridge_closed` and requires restarting the conversation process.

**Settings → Browser idle timeout** sets one server-wide preference for newly
started Pi RPC processes. Select **Use managed default**, **Custom duration**
(10–3600 seconds), or **Disabled**. You can open Settings without a running session.
The managed default is `services.agentbox.settings.browser.idleTimeoutMs`
(`browser.idleTimeoutMs` in the runtime JSON), which defaults to 30 minutes.
The preference persists in the supervisor's `~/.pi/agentbox-rpc-browser.json`,
not in the managed config. It does not alter running processes, standalone Pi, or
`piRpcApi.limits.idleTimeoutMs`. When the supervisor stops an idle disconnected
Pi session, its browsers are also closed.

See [the browser guide](../docs/browser.md) and
[wire/arbitration contract](../docs/browser-phase2-contract.md) for limits,
security boundaries and remaining live acceptance requirements.

### Route reference

| Method and path | Scope | Result |
|---|---|---|
| `GET /` | public | Bundled native Pi chat UI shell |
| `GET /health/live` | public | Process liveness |
| `GET /health/ready` | public | Readiness; returns 503 during shutdown |
| `GET /v1/profiles` | `profiles:read` | Profile names; rescans enabled workspace discovery and adds new projects atomically |
| `GET /v1/project-mcp?profile=default` | `sessions:read` | Managed server IDs and saved tool visibility as `{servers,hidden}` |
| `PUT /v1/project-mcp?profile=default` | `sessions:write` | Replace that profile's visibility preference with `{hidden:[{server,tools}]}`. `tools:null` hides all tools from the server; a nonempty array hides exact server tool names. `{hidden:[]}` clears the preference. |
| `GET /v1/browser/settings` | `browser:read` | Server-wide browser settings as `{idleTimeoutMs, managedIdleTimeoutMs, canWrite}`; 404 if browser support is disabled |
| `PUT /v1/browser/settings` | `browser:read` and `browser:settings` | Save exactly `{idleTimeoutMs}`: `null` follows the managed default, `0` disables daemon expiry, `10000`–`3600000` sets a duration in milliseconds. Returns the updated settings. |
| `GET /v1/folders` | `profiles:read` | Approved workspace roots as `{roots:[{profile,path}]}` |
| `GET /v1/folders?path=...` | `profiles:read` | Folder path, root, parent, child directories and truncation flag |
| `DELETE /v1/history/:nativeId?profile=default` | `sessions:delete` | Archive saved history without starting Pi; rejects an active session |
| `POST /v1/history/:nativeId/move` | `sessions:write` | Move saved history to another profile with `{profile,targetProfile,folder?}`; rewrites session `cwd`, relocates the JSONL, and assigns the destination folder |
| `GET /v1/history?profile=default` | `sessions:read` | Native Pi history from the approved profile's session directory |
| `GET /v1/sync?profile=default&cursor=…` | `sessions:read` | Saved session metadata changes and deletions, including archived sessions |
| `GET /v1/history/:nativeId/messages?profile=default` | `sessions:read` | Page saved messages without launching Pi; requires allowed `get_state` and `get_entries` |
| `POST /v1/history/:nativeId/open?profile=default` | `sessions:write` | Record a user opening a conversation; no body |
| `POST /v1/history/:nativeId/pin?profile=default` | `sessions:write` | Set cleanup protection with `{"pinned":true}` or `{"pinned":false}` |
| `DELETE /v1/history/:nativeId/permanent?profile=default` | `sessions:purge` | Permanently remove inactive, unpinned archived history; requires matching `X-Pi-Session-Id` |
| `GET /v1/session-folders?profile=default` | `sessions:read` | Shared folder assignments as `{folders:[{id,folder}]}` |
| `PUT /v1/session-folders?profile=default` | `sessions:write` | Assign a native session with `{id,folder}`; empty folder ungroups |
| `DELETE /v1/session-folders?profile=default` | `sessions:write` | Delete a folder label with `{folder}`; ungroups exact and nested matches |
| `POST /v1/sessions` | `sessions:create` | Create or resume a supervised child |
| `GET /v1/sessions` | `sessions:read` | List in-memory sessions |
| `GET /v1/sessions/:id` | `sessions:read` | Session state and bounded stderr tail |
| `GET /v1/sessions/:id/usage` | `sessions:read` | [Token and cost estimates](#session-usage) including authorized workflow children |
| `GET /v1/sessions/:id/export` | `sessions:read` | Complete conversation tree as versioned JSON; requires an idle running child and allowed `get_state`/`get_entries` commands |
| `DELETE /v1/sessions/:id` | `sessions:delete` | Terminate the child and persistently archive its history |
| `POST /v1/sessions/:id/rpc` | `sessions:read` for the read commands listed below; otherwise `sessions:write` | Forward an allowed RPC command and await its response |
| `POST /v1/sessions/:id/ui` | `sessions:write` | Answer one pending extension dialog |
| `POST /v1/sessions/:id/auto` | `sessions:write` | Set session auto mode using exactly `{"enabled":true}` or `{"enabled":false}` |
| `GET /v1/sessions/:id/events` | `sessions:read` | SSE stream with bounded replay |
| `POST /v1/sessions/:id/downloads` | `sessions:read` **and** `sessions:write` | Download one regular workspace file, at most 16 MiB; requires allowed `prompt` and a matching `X-Pi-Session-Id` |

The read-command set is `get_available_models`,
`get_available_thinking_levels`, `get_commands`, `get_entries`,
`get_fork_messages`, `get_last_assistant_text`, `get_messages`,
`get_session_stats`, `get_state`, and `get_tree`. A write-only token cannot use
these commands as a way to read session data.

The browser creates with `{"profile":"default","folder":"Work/Project","name":"Project"}`.
`folder` is an optional conversation-group label, not a filesystem path. It uses
the same normalization and bounds as sidebar assignments, requires `sessions:write`
as well as `sessions:create`, and is saved in the profile's persistent session
storage before the child starts. GET `/v1/session-folders` includes active sessions
before Pi persists their first prompt, so other browsers see the group immediately.
Omit `folder` for Ungrouped; resuming cannot overwrite an existing assignment.
The API also accepts `{"cwd":"/workspace/project","name":"Project"}` for an explicit
working directory. The server selects the most specific matching profile; an
optional `profile` can constrain that choice. `{"profile":"default"}` remains
supported and starts at its configured cwd. Omitted profile/cwd uses the default profile, or the first
configured profile if none is named default. Names are optional. Resume uses
`{"profile":"default","resume":"<full UUID>"}` and cannot override the saved cwd.
The optional server-directory API scans at most 10,000 entries and returns at
most 1,000 directories; `truncated:true` means clients should request the desired
path directly. Exited sessions remain available for inspection until idle cleanup but do not consume the active-session quota. Idle cleanup (30 minutes
by default) only stops disconnected sessions without outstanding commands, active
agent work, compaction, or pending UI dialogs. Quiet tools such as a long `sleep`
and unanswered approvals are not idle. Once work settles or a dialog closes, its
last activity starts a fresh idle window. Explicit end and runtime shutdown still
stop these sessions. “PICK UP WHERE YOU LEFT OFF” lists saved conversations with
no running/stopping process; it is not a waiting-for-tool or approval status.
RPC requests are Pi command objects. UI requests
are `{"id":"...","confirmed":true}`, `{"id":"...","value":"..."}`, or
`{"id":"...","cancelled":true}`. Select values must match an offered option.

Session metadata includes `name`, `cwd`, `nativeSessionId`, `latestEventId`, and an
optional initial `folder` label. It also includes
pending UI requests. `autoMode` is `null` until the policy extension announces
support, then `{available, enabled}` (with `review: true` when in Review mode).
Auto restores the conversation's saved choice on restart/resume, including from
“PICK UP WHERE YOU LEFT OFF”; without a saved choice, resumed conversations start
off. Managed `auto.enable` must still permit it. Fresh sessions alone consult an
explicitly saved global default; when enabled, that choice is saved to the native
session. The web toggle requires write
scope and allowed `prompt`, binds the request to the displayed native session,
and sends the policy extension's `/auto on` or `/auto off` command. It waits for
confirmed state, never optimistically enables auto, and never retries failed
writes. State changes synchronize through the existing SSE/metadata flow.
Explicit supervisor fork/revert retains the source's current Auto choice in the
new native conversation. Workflow children do not inherit saved Auto authorization.
The browser never copies Auto state between sessions or persists it globally.

For supported OpenAI models, `get_state` includes `contextLimits` (`minTokens`,
`maxTokens`, `defaultTokens`, and nullable `usedTokens`); `model.contextWindow`
is the effective budget. The `set_context_window` write command takes `provider`,
`modelId`, and `tokens` (whole tokens or `null` for the default). The supervisor
reports `contextWindowAllowed` for the profile. Like model selection, the write
requires `sessions:write` and the current native session ID. Pi validates the
model, range, usage and idle state before saving a per-session custom entry.
In persistent profiles, changing the window makes the session resumable even
before the first prompt. Pi reapplies the choice for that provider and model on
resume and after provider registration. Resetting to Default follows the model
catalog again. Other sessions keep their own settings.

`fastMode` is likewise `null` until the managed `pi-openai-fast` extension reports
`{available, enabled}` through `agentbox-fast` status. The active-session toolbar’s OpenAI fast mode control (beside Auto, not global Settings)
affects only the selected session; switching sessions reflects their own confirmed mode. It sends `/fast on|off` through native-session-bound prompt RPC and waits for refreshed
metadata. Fresh sessions start off. Reopening a saved conversation or using
supervisor fork/revert retains its choice. Selecting a different model turns Fast
back off. Managed subagents inherit the parent's live mode at spawn (including
resumed jobs); already-running children are unchanged. It requires idle writable
state. Only OpenAI/Codex providers are supported; premium pricing/credits
may apply. This option is distinct from reasoning effort and auto permissions.

`activity` distinguishes `starting`, `running`,
`waiting_reply` (text input/editor), `waiting_action` (confirmation/selection),
and `idle`; stopped processes retain their process status. Idle is reported only
after `agent_settled`, not a low-level `agent_end` that may still retry or continue.
The browser polls the lightweight session list every 1.5 seconds to update all
sidebar rows, without opening an SSE stream or reading transcripts for each one.
End & archive terminates the child and persistently hides its history, including
across browser and runtime restarts. The web composer also accepts `/archive` as a
frontend-only shortcut that opens the same confirmation and never prompts the
model (distinct from Pi's `/skill:archive-conversation` host-uploader skill).
Native JSONL files are never deleted or rewritten: private
`.archived-<native-uuid>` marker files live in the profile's session directory.
Markers are written only after the child exits. An archive failure returns
`archive_failed` and retains the stopped runtime slot for an explicit DELETE
retry. Ephemeral profiles have no history to archive.

Session folder assignments are stored in the profile's `sessionDir/.session-folders/`
as private, atomically replaced per-conversation sidecars, isolated by profile
name and working directory. Native Pi JSONL files are not changed. Include this
hidden directory in backups and keep `sessionDir` on persistent storage for
container replacements. Folder names are labels, not filesystem paths; slash
separates up to 12 nested levels (80 characters per level). Writes validate native
session ownership, and profiles without accessible persistent storage return 409.
Assignments are shared by authorized clients of the runtime, not private per token.
Updates to different sessions cannot overwrite one another; for the same session,
the last successful write wins. The browser refreshes assignments every 15 seconds
and on manual Refresh. Legacy browser assignments are imported on login using
`{id,folder,importOnly:true}`: atomic create-if-absent returns the stored winner
without overwriting another device's assignment. Ungrouping persists an empty
folder tombstone (also returned by GET), preventing an older browser from
resurrecting removed assignments. DELETE `{folder:"Work/Project"}` ungroups every
assignment equal to that label or nested under it (for example `Work/Project/UI`),
including live sessions that have not yet written a native JSONL header, and
returns `{folder,ungrouped:[{id,folder:""},...]}`. Empty folder is rejected;
deleting a label with no matches still succeeds with an empty `ungrouped` list.

`GET /v1/history?profile=default&includeArchived=true` includes archived history
with an `archived` boolean on each history entry. History includes `createdAt`
from the native session header timestamp (falling back to `modifiedAt` for missing
or invalid timestamps). The web sidebar groups archives under **Archived
conversations**, newest creation date first, respecting the profile filter. Archived
entries are excluded from browser Recents. Click an entry
to reopen it for reading or continuing (starting a new process), then use
**End & archive** again when done. Its archive marker remains while reopened;
running conversations appear in the runtime list instead of the archive list.
To restore normal history visibility, an administrator can remove that UUID's
marker from the configured session directory. Listings remain bounded to 1,000
sessions and the UI warns when the server reports truncation.
Previously ended conversations are not retroactively archived unless an administrator opts into retention.

### Synchronizing saved history (web and mobile)

Use the native UUID, not a running process ID. History reads do not start Pi.
The server keeps titles, file versions, deletion records, last-open times and pins
in `~/.pi/agentbox-rpc-history/history.sqlite` (Node 22 built-in SQLite). Keep
this private directory persistent and outside project mounts. Titles may come
from the first prompt. JSONL remains the source of transcript content; the
catalog can be regenerated, but removing this database also loses cleanup
protection and last-open times. Back it up with the history.

1. Fetch `GET /v1/sync?profile=default`. The result is
   `{profile,cursor,reset,sessions,deleted}`. The first response or an unknown,
   invalid or expired cursor has `reset:true`: replace this profile's saved
   rows. Otherwise upsert `sessions` by native `id` and remove IDs in `deleted`.
   Save the opaque cursor **in the same transaction** as the changes and pass
   it as `&cursor=…` next time. Never share checkpoints between accounts,
   servers or profiles. The cursor survives supervisor restarts. Each summary
   includes `version`, `archivedAt`, `lastOpenedAt` and `pinned`. An unchanged
   poll returns empty arrays. The supervisor checks directory metadata but
   avoids rereading unchanged transcript bodies. A truncated or ambiguous scan
   returns `503 sync_unavailable`; keep the last checkpoint. The existing
   10,000-directory-entry and 1,000-file listing limits still apply.
2. For a selected session, request `GET /v1/history/:nativeId/messages?profile=default&limit=50`.
   The response is `{nativeSessionId,version,messages,before,after,hasOlder,hasNewer}`.
   Messages are chronological `{entryId,parentId,message}` records on the saved
   Pi v3 branch (not the compacted model context). Initially get the newest
   page. Append `&before=…` for older messages or `&after=…` for new ones, never
   both. Keep the oldest `before` and newest `after` separately; deduplicate by
   `entryId`. On `409 history_reset`, discard this transcript's cursors and
   refetch its latest page. This detects changed prefixes and compaction, not
   just file length. Pages are limited to 1–100 messages and the configured
   `maxRecordBytes` input budget. Files over 64 MiB, over 10,000 entries, records
   over 32 MiB or a message too large to page return 413. An unfinished trailing
   line is ignored. Use live SSE, not these cursors, for streaming responses.
3. Send `POST …/open` only on user selection, not polling, background sync or
   prefetch. A validated resume also records an open. The web UI uses metadata
   deltas and records selections, but still starts Pi when reopening history.
   Running processes and folder labels still use `/v1/sessions` and
   `/v1/session-folders` respectively. Bind a mobile cache to the authenticated
   account and erase it on logout; local eviction must not call server deletion.

### Permanent deletion and optional retention

Use the star on a saved row to protect it from cleanup. On an archived row,
**Delete permanently** requires confirmation. The existing `sessions:delete`
scope and archive routes **still only archive**. Permanent deletion requires
`sessions:purge` (also granted by `*`) and the exact native ID in the header.
It removes the saved JSONL, archive marker, folder assignment and indexed
metadata, leaving a sync tombstone. It is not a recursive file cleanup: workspace
files, `/mnt/data`, uploads, separate subagent histories, forks, backups and
external archives are not removed. Do not automatically retry a failed DELETE;
sync to check its outcome first.

```nix
services.agentbox.settings.piRpcApi.retention = {
  enable = true;                 # default false
  archiveAfterDays = 60;         # 0 disables automatic archive
  deleteArchivedAfterDays = 0;   # default 0; set e.g. 90 ONLY to opt into deletion
  cleanupIntervalHours = 24;     # also the delay until the first sweep
};
```

Cleanup uses the latest of the file modification, explicit open and (for
archives) archive marker times. Existing archives with no recorded opens are
eligible based on their file and marker dates, including on the first sweep.
Newly archived files are not purged in the same pass. Pinned, supervised and
in-transition sessions are excluded. Cleanup requires Linux procfs and a
unique, regular, single-link Pi v3 history; deletion also requires an empty
regular archive marker. Use retention only for directories managed by one
supervisor: it cannot observe an independent CLI reader or another server's
active processes. This policy is separate from idle process shutdown.

`POST /v1/history/:nativeId/move` relocates a saved conversation between Projects
(profiles). Body is `{profile,targetProfile,folder?}` with `sessions:write`.
The runtime rewrites the session header `cwd` to the destination profile cwd,
publishes the JSONL into that profile's `sessionDir` (keeping the original
filename), moves any archive marker, assigns the destination folder label, and
clears the source folder assignment. Active/resuming sessions are rejected with
`session_active`; end them first. Same-profile moves and missing/ambiguous
sources are rejected. Retries are idempotent once the destination owns the file.

The web **Export JSON** button downloads `GET /v1/sessions/:id/export` as
`conversation-<native-uuid>.json`. The version-1 `agentbox-conversation` document
contains `exportedAt`, `nativeSessionId`, `leafId`, `name`, `profile`, `cwd`, and
all native `entries`, including inactive branches and entries preceding compaction.
It uses the same locked, authoritative snapshot checks as conversation actions,
without writing files or prompting Pi. Reopen archives before exporting. Read
scope is sufficient; busy sessions and oversized RPC records fail explicitly.
Inline attachments are preserved; external referenced files are not bundled.
Exported messages and tool output may contain sensitive data. This is an export
format, not an import endpoint or a raw native session JSONL file.

The tab title shows unread session counts, e.g. `1! 2 | Pi Agent | Agentbox`
means one session needs input/approval and two have finished. Entering a session
acknowledges its current requests/completion; subsequent requests and completions
can notify again. The selected session is acknowledged while the tab is visible
and focused, including when returning to the tab. Counters are page-memory only
and clear on logout. Fresh idle sessions do not count as finished. Metadata's
`settledEventId` retains the most recent `agent_settled` event ID even after replay
ring eviction, so a run completed between sidebar polls is not missed.

Collapsed tool rows include shortened commands, paths, or queries. Consecutive
thinking/tool-only assistant messages from the same model share one header and
compact, wrapping rows; opening a row reveals the full original input/output.
User turns, prose, errors and model changes remain separate.

New-session creation no longer immediately rescans history while Pi is loading
that same directory. The connection label distinguishes agent startup and
conversation synchronization from opening the event stream. Each session still
starts a fresh Pi process: extension/MCP initialization can take time before
snapshot RPCs return, so this does not promise instant cold starts. Accepted answers publish `extension_ui_resolved` supervisor
events so other browser tabs remove the same request.

SSE records use monotonically increasing IDs.
Each authenticated subscription immediately sends a `: connected` SSE comment,
even when there is nothing to replay. This supplies body bytes without waiting
for Pi activity or the periodic heartbeat and does not advance the event cursor.

Reconnect with `Last-Event-ID` or
`?after=<id>`. If the requested cursor predates the bounded ring (including zero)
or is ahead of the latest event, the first SSE message is a `reset` event containing
`oldestEventId`.
Read-command responses travel over HTTP only, not the SSE replay ring. On first
load, capture `latestEventId` before snapshot reads, then subscribe from that cursor.
The web UI caches completed messages and a safe replay checkpoint in page memory:
session switches/reconnects read metadata/state and replay missed events instead
of downloading all messages again. Exact overlapping completions are deduplicated;
conflicting message identities, replay gaps, native replacement, compaction and
other history rewrites trigger full snapshots. Manual Refresh also forces one.
Transcript caches never enter browser storage and clear on logout/reload. Normal
socket backpressure is buffered; persistently slow clients are disconnected
once their buffer exceeds `maxEventBytes + maxRecordBytes`.

Pi does not paginate `get_messages`. An oversized correlated read response in
Pi 0.84's metadata-first JSON format is drained and returns HTTP 413
`snapshot_too_large` without terminating the agent. The UI stops retrying and
still allows ending the session. Start a new conversation or deliberately raise
the record limit for large histories. Other oversized/malformed protocol
records still fail closed. This is bounded failure handling, not unlimited
transcript support. Timed-out reads retain bounded correlation until Pi replies;
further reads may return 429 while those replies are outstanding. Late oversized
snapshots are also drained rather than killing the child.

## Forwarded child approvals

Managed workflow children forward human-required policy approvals through private
stdio pipes to the parent extension, which opens the existing select UI. This
includes effective explicit `ask` rules even with auto enabled, default asks
when auto is disabled, and immediate human fallbacks whenever an enabled auto
classifier denies or cannot evaluate a call. All use the same existing transport and public decision schema. The
child still evaluates immutable guards and managed rules; forwarding does not
override denies, change auto-permission behavior, or grant blanket access.
Requests use per-child IDs, bounded frames and deadlines that include queue time.
Children without a working parent approval channel fail closed.

A classifier denial, timeout, missing credentials, an image-only latest request,
or other inability to classify immediately asks a human about that same call.
Historical screenshots no longer automatically defeat later clear textual intent;
omitted attachments are disclosed and cannot establish authorization. The latest
user request and recent follow-ups guide classification, including explicitly
requested normal commit/push operations. Installed skill Markdown reads default
to no prompt, but explicit ask/deny rules and sensitive-path guards still win.
There is no silent-denial threshold. Denied, cancelled, timed-out, or unavailable
human approval still blocks; no classifier failure grants permission. Explicit
Auto/review choices belong to the native session and restore on resume; they do
not authorize another session, fork, or workflow child.
Disabling it cancels an in-flight classification without accepting a late allow.
Existing pending approvals still require a human answer. No approval overrides
rule denials. See the main README's Pi auto permissions section for classifier
history evidence and trust limits.

The workflow extension tags forwarded select titles with a `Pi child approval `
JSON identity line containing `version`, parent `toolCallId`, `taskId`, `role`,
and `requestId`. The runtime renders a readable role/task/operation request.
Workflow progress reports `details.jobs[].approvalClosed` when a request settles,
allowing the runtime to expire the matching pending card immediately. Parent tool
completion also expires remaining associated cards. Identity metadata only
controls display and cleanup; it never authorizes tool execution. These pipes
separate control traffic from model output, not from arbitrary same-UID code.

## Compaction

Manual compaction uses `POST /v1/sessions/:id/rpc` with `type: "compact"`,
optional `customInstructions`, and `sessions:write` plus the usual profile and
native-session checks. It is not a `prompt`. To avoid aborting active work the
runtime rejects a known active run, queue, dialog, or unresolved write. While the
manual command is outstanding, read RPCs and `abort` remain available subject to
the profile's allowlist.

A `504 pi_timeout` is not cancellation or failure. The runtime keeps one
outstanding `compact` correlation per session, resolves it from Pi's own reply,
and never resends it. `GET /v1/sessions/:id` exposes profile `compactAllowed`,
`compacting`, and `lastCompaction` (`succeeded`, `failed`, `aborted`, or `null`).
For web-format request IDs (`compact-` followed by 32 lowercase hex digits), it
also exposes the latest manual `compactRpc` ID and status so the web UI can
reconcile after a timeout or reconnect without relying on event replay. This is
live-process metadata, not persistent history or a general write ledger.

Pi can also compact before acknowledging `prompt`. Only one prompt may await
acknowledgment per session; this does not block a follow-up after acceptance.
Session detail reports `promptPending` and, for `prompt-` plus 32 lowercase hex
digits, the latest `promptRpc` (`pending`, `accepted`, `failed` or `unknown`).
A late matching reply settles that guard, never other uncertain writes. Neither
compaction success nor idle implies acceptance. `truncated` identifies a latest
assistant length stop even if Pi omits the attempt from its model context.

## Conversation actions

`GET /v1/sessions/:id/conversation` requires `sessions:read` and returns
`{nativeSessionId, leafId, messages: [{entryId, parentId, message}]}` along the
active branch. It includes messages before compaction, unlike the current model
context returned by `get_messages`.

`POST /v1/sessions/:id/conversation` accepts exactly:

```json
{
  "action": "fork",
  "entryId": "assistant-entry-id",
  "expectedNativeSessionId": "native-session-uuid",
  "expectedLeafId": "current-leaf-id"
}
```

`action` is `fork` or `revert`; the expected leaf may be `null`. Fork targets an
assistant (coding agent reply) message on the current branch; revert targets a
user message on that branch. Both actions require read/write scopes,
allowed `get_state`, `get_entries` and `prompt` commands, fully persisted Pi v3
history in the profile-owned directory, and an idle agent with no queue or pending
dialogs. Fork also requires `sessions:create`. Both need one spare `maxSessions`
slot to verify the replacement before changing anything. Approved workspace
subdirectories and orphan-project history directories are accepted, as with
resume; children are published in the profile's primary session directory.
A `history_unavailable` error distinguishes an unresolved source, unsupported
format, a file exceeding `maxRecordBytes`, and persisted entries that differ from
Pi's in-memory snapshot. The size limit applies to the entire source JSONL file,
not just the selected branch; an administrator can raise it for larger histories.

The response is `{session, draft: {text, images}}`. Fork copies history through
the selected assistant message (inclusive), returns an empty draft
`{text: "", images: []}`, and creates a separate supervisor/native session while
leaving the source running. Revert copies history before the selected user
message, restores its text/images as an unsent draft, and switches the existing
supervisor slot to a new native history while retaining the original file for
resume. Neither action undoes filesystem changes or tool side effects.
The current model, thinking level, Auto/Review, OpenAI Fast, auto-compaction and
queue delivery modes are restored and verified on the new child. Preparation
failures can leave an unused child history file; the original file is never rewritten.

Browser RPC/UI writes include `X-Pi-Session-Id` to bind mutations to the displayed
native conversation. Stale writes return 409 `conversation_stale` without being
forwarded. The header remains optional for existing API clients. Raw `fork` stays
forbidden; this endpoint is the controlled history boundary.

On revert, `supervisor` events `conversation_replacing` and
`conversation_source_exited` precede closing the old stream. Clients must poll
metadata while `conversationReplacing` is true, then refresh and reconnect even
though the old child exited. Success emits `conversation_changed`; failure clears
the flag and emits `conversation_replace_failed`. Event cursors remain monotonic,
but abandoned transcript events are removed from replay. Do not automatically
retry failed POSTs: an interrupted response can leave the outcome unknown.

Run the optional offline contract check against the pinned Pi version with
`PI_CONVERSATION_TEST_EXECUTABLE=/absolute/path/to/pi node --test test/conversation-pi.test.mjs`.

## Supervision and trust boundary

`pi-rpc-runtime-supervise` uses exponential restart backoff, stops after five
consecutive processes fail to remain up for 60 seconds, and keeps only the last
1 MiB of its log by default. Session stderr and event replay are independently
bounded by API limits.

### Reopening live sessions

`services.agentbox.settings.piRpcApi.restoreSessions` defaults to `true` in the
Nix modules. For standalone runtime JSON, opt in with `piRpcApi.restoreSessions: true`.
This does not change `autoStart`: an on-demand supervisor restores sessions
when you start it. Set the option to `false` to clear the checkpoint on startup
and leave history available for manual resume.

The supervisor checkpoints the live set in its private `~/.pi/agentbox-rpc-history/history.sqlite`
as sessions start and stop, not just at shutdown. Keep this directory and the
profile session directories persistent. Older supervisors have no checkpoint.
Only saved conversations with a matching profile and unique native UUID reopen.
Ended, idle-reaped, archived, verification-evidence and unavailable sessions are
skipped. The current `maxSessions`, sandbox policy and profile restrictions
apply, and at least one configured token must still allow `sessions:create`.
Readiness waits for recovery, including up to ten seconds for a boot-time SSH
agent socket if needed. Checkpoint failures are logged and do not block manual use.

A reopened process has a **new RPC ID**. `GET /v1/sessions` reports the old ID
as `restoredFrom` so the web UI can reconnect its tabs. The conversation keeps
its native UUID. No interrupted prompts, tool calls, approvals or browser state
are replayed. Previously queued broker messages are staged for the next turn.
Inspect history and any external side effects before continuing a stopped task.

### Cold starts and resumes

New sessions and resumes of stopped sessions start a fresh Pi process. The image
precompiles managed extensions with Pi's loader; each sandbox gets a private copy
of that cache, never another project's executable cache. Online sandboxes can also
start with the supervisor's last public OpenAI/Codex catalog snapshot. The first
launch triggers a background fetch without waiting for it. Pi handles revalidation
and TTL. Only unauthenticated public metadata is shared, not the host's model
store or any child writes. The snapshot is lost on supervisor restart. Offline
profiles neither initiate this fetch nor receive the snapshot.

Pi uses bundled, configured and cached models first. A missing selection may still
require a network lookup before startup so resuming does not silently switch
accounts. Explicit model **Refresh** remains available after launch.

### Persistent lifecycle diagnostics

The runtime entrypoint also writes sanitized JSONL to
`/home/agent/.agentbox-logs/pi-rpc-diagnostics.jsonl` (under the runtime user's
home on native installations). Set `PI_RPC_DIAGNOSTIC_LOG_FILE` to an absolute
path to override it. This is separate from raw supervisor output and does not
require a browser connection. It appends across restarts and rotates to `.1`,
retaining at most **1 MiB per file / 2 MiB total**, with files mode `0600` and
new parent directories mode `0700`. Keep this directory on persistent storage
if diagnostics must survive container replacement. Do not share the same file
between concurrent runtime processes.

`session_first_output.startupMs` measures time from supervisor child setup to
Pi's first protocol record, including sandbox and extension initialization. It
does not measure browser rendering or guarantee that transcript sync is complete.

Records contain timestamps, runtime/native session IDs, lifecycle event names,
retry attempt/budget/delay, success/abort flags, process exit code/signal, and
fixed stop reasons (`explicit_end`, `idle_cleanup`, `runtime_shutdown`,
`conversation_replaced`, `startup_failed`). Provider errors are classified to
fixed categories; `WebSocket closed 1012` retains only `errorKind: "websocket"`
and `websocketCode: 1012`. **No raw error text, prompts, message content, tool
arguments/results, stderr, headers, credentials, model/provider names, or
workspace paths are copied into this journal.** This covers the runtime's
supervised primary Pi processes, not every internal workflow-child event.

For a stopped task, inspect `assistant_error`, `auto_retry_start`,
`auto_retry_end`, `agent_end` (not full completion), `agent_settled`,
`protocol_error`, `stop_requested`, and `child_exit` for the affected session ID.
Explicit `abort`, `abort_retry`, and `set_auto_retry` requests are also recorded;
a request record is not proof that Pi applied it. The journal never retries or
replays commands. To collect the retained window on the remote instance:

```sh
# Run as the runtime user, inside the Agentbox container when applicable.
tail -n 200 /home/agent/.agentbox-logs/pi-rpc-diagnostics.jsonl.1 \
  /home/agent/.agentbox-logs/pi-rpc-diagnostics.jsonl
```

The `.1` file exists only after rotation. Collect both files, preferably before
restarting or replacing the container. These diagnostics are best-effort, not an
audit trail: the queue is capped at 256 records and drops new records under
pressure; filesystem failures disable this journal with a fixed stderr warning
without stopping work. Shutdown drains accepted records. Rotation, a process
kill, or a full queue can leave an incomplete window; absence of an event is not
proof that it never happened. Existing SSE replay and raw per-session stderr
remain independently bounded and ephemeral. Older failures cannot be recovered
retroactively by installing this change.

Pi children run in detached process groups on Unix so
shutdown and protocol failures terminate descendants as well as the direct
child.

Bearer authentication is a network-client control, not an isolation boundary
against code running as the same UID. A same-UID process can inspect or signal
the supervisor and its Pi children, access profile credentials and session
files, and connect over container loopback. Container root or a compromised
container is equally trusted. Use separate containers/UIDs for mutually
untrusted tenants, protect the Docker daemon and host, and put non-loopback
access behind a trusted TLS reverse proxy or VPN.

### Browser regression smoke test

Run `npm test` for the runtime/unit suite. The optional real-browser fixture uses
Playwright without adding a production dependency:

```sh
PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs node web/browser-smoke.mjs
```

`SETTINGS_ONLY=1` runs just the Settings desktop/mobile regression scenarios.
`FOLDERS_TABS_ONLY=1` covers session-folder selection, creation from collapsed
folder headings, row archive/cancel for running and saved conversations, session
tabs, independent drafts, and explicit catalog refresh.
For a portable Nix check, run `nix build path:.#checks.aarch64-darwin.pi-rpc-workspace`
from the Agentbox root, substituting the desired system. The full
`pi-rpc-runtime-test` also exercises Linux procfs history storage.
`CHROMIUM_EXECUTABLE` can select a system Chromium. The desktop/mobile smoke test
covers Settings commands, native write headers, draft preservation, unchanged
live model/auto, confirmation/decline, concurrent-write locks, missing command
support, and keyboard dismissal, alongside the existing chat flows.

### Workspace file downloads

`POST /v1/sessions/:id/downloads` accepts exactly `{"path":"output/report.pdf"}`.
The web composer's local `/download /absolute/workspace/path` command calls this
endpoint without a model prompt or shell command. It requires a full path so
same-named files in separate checkouts can be selected explicitly; for example,
`/download /workspace/brian/use-brian/apps/app-web/AGENTS.md`. Use matching quotes
around paths with spaces if desired. This is a frontend command, not an upstream
Pi RPC command or a tool available to the model.
The web **Open file…** action and assistant local-file link labels use this
same endpoint and authorization, not a public URL or managed browser session.
They open the existing Browser/file right pane without a modal; its header's
**Download file** action saves the fetched bytes without another read. Opening a
file replaces Browser and releases human control. Closing or replacing the pane
also invalidates pending preview reads so late replies cannot reopen it.
UTF-8 text and Markdown previews are capped at 1 MiB; raster images use
local Blob URLs, PDFs use a sandboxed browser viewer when supported, and HTML/SVG
are shown only as inert source. Unsupported files remain downloadable. Closing or
changing session/conversation revokes preview media URLs; logout clears previews.
Switching between sessions remembers each right pane's open/closed state, file
path or Browser view, pane width, scroll position, and Browser expansion/display
size for the current page lifetime. Returning restores that session's view after
it reconnects; workspace files are re-read with its current authorization.
Browser control is released on departure and is never reacquired automatically.
Frames, leases and input drafts are not restored. Explicitly closing a pane,
replacing its native conversation, or logging out clears its saved view.
The backend always returns octet-stream; it never serves workspace HTML inline.
The bearer token must grant **both** `sessions:read` and `sessions:write`
(filesystem access is more sensitive than reading a transcript), and the session
profile must allow `prompt`. The `X-Pi-Session-Id` header is mandatory and must
match the native conversation UUID, not merely the supervisor API session ID.
Normal Origin policy applies. The session must be running and its conversation
unlocked; identity and lifecycle are rechecked after awaiting the body and file.

A successful response is JSON:

```json
{"data":"<base64>","filename":"report.pdf","mimeType":"application/octet-stream","nativeSessionId":"<native UUID>"}
```

With filesystem sandboxing, Pi can also write files for the user under
`/mnt/data`. For example, after writing `/mnt/data/email-outbox.png`, the agent
can return `![Updated Email Outbox](sandbox:/mnt/data/email-outbox.png)`.
Click the label to preview the image, then **Download file** to save it. The UI
strips `sandbox:` and sends the absolute path to the authenticated endpoint;
rendering a message never fetches a file. The mount is reserved: do not configure
project, session or extra mounts overlapping `/mnt/data`. Its backing directory
is private temporary storage scoped like uploads, reused only on resume of the
same conversation and subject to temporary file cleanup. It is not the host's
`/mnt/data`. Missing files must be regenerated. Only exact paths are supported
in this mount, with the same size, file type and symlink checks as workspace files.

Other paths may be absolute or relative to **the session's `profile.cwd`**, but
their normalized target must be a file strictly inside that workspace. Exact workspace
paths take precedence. If a **relative** path is missing, the runtime also tries
that path inside immediate, non-hidden checkout directories with a `.git`
directory or regular worktree marker file. For example, with cwd
`/workspace/brian`, `apps/app-web/AGENTS.md` can resolve to
`/workspace/brian/use-brian/apps/app-web/AGENTS.md`. The lookup is shallow and
bounded to 256 workspace directory entries; it does not run Git, read marker
contents, follow gitdir pointers, or recursively search by filename.

A fallback must find exactly one matching checkout during the scan. Multiple
matches fail with `download_ambiguous` (409); an incomplete scan fails with
`download_search_limit` (409). Include the checkout directory (`use-brian/apps/...`)
or use an absolute workspace path to disambiguate or bypass the fallback.
Absolute paths are always exact. Like the file read itself, checkout enumeration
is not a transactional filesystem snapshot; concurrent workspace changes can
alter which candidates are observed. Parent traversal outside the workspace,
arbitrary host paths, and private sandbox `/tmp` paths are not supported. This endpoint does not enter a child process's mount namespace or read
its `/proc/<pid>/root`. To download sandbox-generated output, write it into
`/mnt/data` or the shared workspace first. Uploads are not downloadable
through this endpoint either.

All symlinks are denied, including internal symlinks and symlink components in
the configured workspace path. Linux directory traversal uses `O_NOFOLLOW`
directory handles and `/proc/self/fd` to pin each directory before opening its
child; swapping an intermediate path for a symlink cannot redirect a later open.
The same pinned workspace root is retained through exact and checkout lookups;
symlinked checkouts and symlinked `.git` markers are not fallback candidates.
Only regular files with exactly one hard link are accepted, excluding directories,
FIFOs, devices, and hardlinked files. Non-Linux systems (or environments without
usable procfs) fail closed rather than falling back to a racy realpath/open pair.

The decoded limit is **16 MiB per file**, including growth during the read.
Reads are bounded and buffered: no partial file data is returned on errors.
Detected size/metadata changes fail with `download_changed` (409); oversize files
fail with `download_too_large` (413), forbidden paths/types with
`download_forbidden` (403), missing files with `download_not_found` (404), and
unsupported secure access with `download_unavailable` (503). OS error details and
host paths are not included in error messages. This is not a transactional
snapshot of an actively written file; finish writing before downloading.
Request JSON is limited to the smaller of `maxBodyBytes` and 16 KiB. There is no
per-user ownership model or filename-based secret filter: authorized writers can
read regular single-link files anywhere within the selected workspace, so keep
credentials and other private host data outside workspace roots.

Focused backend tests (Node 22, from `rpc-runtime/`):
`node --test test/downloads.test.mjs`.

### Browser file attachments

The composer accepts arbitrary files (5 MiB combined per draft). PNG, JPEG,
WebP and GIF retain previews and native Pi image sending; a vision-capable model
is still required. Other files, including text, PDF, audio, video and archives,
are uploaded when Send is pressed. The prompt contains their original display
names and generated absolute filesystem paths, not native binary model blocks.
The agent needs appropriate filesystem tools/parsers to use those files; model
support for these formats is not implied. Treat file contents as untrusted.

`POST /v1/sessions/:id/uploads` is part of this authenticated HTTP wrapper, not Pi
RPC. It requires `sessions:write`, an allowed `prompt` command in the session's
profile, and a mandatory matching `X-Pi-Session-Id` native UUID. JSON body:
`{"profile":"default","data":"<canonical base64>"}`. No client filename or path
is accepted. Response: `{path, size, nativeSessionId}`. Origin policy applies as
for other writes. Stopped, changing, mismatched-profile and stale sessions are
rejected, including a second identity check after asynchronous storage.

Limits: 5 MiB decoded per file, the smaller of `maxBodyBytes` and 7 MiB for JSON,
and 50 MiB / 100 files per runtime session (including concurrent reservations).
Smaller configured body limits also constrain uploads. Each file has a fresh
server-generated private `pi-upload-*` directory (0700), with an exclusively
created `file` (0600). No upload download, list, overwrite, or delete API is
exposed. Tokens retain the wrapper's existing scope model, not per-user session
ownership.

With the filesystem sandbox enabled, Pi has a private `/tmp`. At launch the
supervisor binds a private `pi-uploads-<scope>` directory from its OS temporary
directory read-only at the same absolute path inside Pi. Only that directory is
shared, so subsequent uploads are visible without exposing the rest of the
supervisor's `/tmp`. The scope includes the profile, session directory and native
conversation ID. Resuming the same conversation reuses its directory; forks,
reverts and moves to another profile do not inherit the mount. Reattach files
in those conversations or if a prompt references an old, unmounted `/tmp` path.
Without sandboxing, uploads go directly under the runtime's OS temporary
directory and other processes running as the same Unix user can access them.

Removing an unsent file prevents its upload. Failed sends keep the draft and
reuse completed uploads in that native conversation; switching conversations
while uploading prevents automatic sending. Failed partial storage is removed.
Successful uploads (including abandoned drafts or ambiguous network failures)
are retained so sent references and resumed history remain usable until the OS
or administrator removes them. They are not deleted on session end or runtime
shutdown. Temporary storage may be ephemeral; archive important files elsewhere.
Administrators should budget for `pi-uploads-*` and `pi-upload-*` storage and
avoid removing mounted directories while sessions are running. Quotas are per
runtime session, not durable global/user disk quotas, and reset on replacement
or runtime restart. Only trusted authenticated writers should have access.

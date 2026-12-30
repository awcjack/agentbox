# Agentbox Docker Image - Built with Nix
# Minimal image for AI coding agents
#
# Build: nix build .#agentboxImage
# Load:  docker load < result
# Run:   docker run -it agentbox:latest
{
  lib,
  stdenv,
  dockerTools,
  buildEnv,
  writeShellScriptBin,
  writeTextFile,
  runCommand,
  callPackage,
  # Core utilities
  coreutils,
  bashInteractive,
  gnugrep,
  gnused,
  gawk,
  findutils,
  diffutils,
  gnutar,
  gzip,
  less,
  which,
  file,
  ncurses,
  # FHS compat for pre-compiled binaries (e.g., the claude-code native binary)
  glibc,
  # System utilities
  shadow,
  util-linux,
  procps,
  iproute2,
  cacert,
  tzdata,
  glibcLocales,
  sudo,
  linux-pam,
  nix,
  closureInfo,
  # Development tools
  git,
  tmux,
  ttyd,
  htop,
  tree,
  ripgrep,
  fd,
  fzf,
  jq,
  yq-go,
  curl,
  wget,
  unzip,
  gnumake,
  pkg-config,
  gcc,
  zlib,
  # Shared libraries for Playwright-downloaded Chromium / headless_shell (and
  # similar FHS browser binaries). Must come from this image's nixpkgs so the
  # glibc ABI matches; a newer nixpkgs (e.g. unstable) can require GLIBC_2.43+
  # and break chrome inside the container.
  glib,
  nss,
  nspr,
  dbus,
  at-spi2-atk,
  atk,
  cups,
  expat,
  libxkbcommon,
  pango,
  cairo,
  alsa-lib,
  libdrm,
  libgbm,
  libx11,
  libxcomposite,
  libxdamage,
  libxext,
  libxfixes,
  libxrandr,
  libxcb,
  systemd,
  # Languages & runtimes
  go,
  nodejs_22,
  ffmpeg-headless,
  bun,
  python312,
  uv,
  # AI coding CLIs bundled with Nix. Claude Code is NOT a Nix package; the
  # entrypoint installs it at runtime via Anthropic's native
  # installer (CLAUDE_CODE_VERSION) so its self-updater keeps it current.
  codex,
  opencode,
  pi-coding-agent,
  pi-post,
  pi-cursor,
  pi-agentsmd,
  pi-agentbox-mcp-runtime,
  agentbox-pi-goal-runtime ? callPackage ./goal-runtime { },
  agentbox-pi-rpc-runtime,
  # Language servers (LSPs)
  gopls,
  nil, # Nix LSP
  # Formatters & linters. On the image's 26.05 base, pkgs.nixfmt IS the
  # RFC-style formatter (nixfmt-rfc-style is now just an alias for it).
  nixfmt,
  # SSH & networking
  openssh,
  # GitHub CLI
  gh,
  # Gitleaks
  gitleaks,
  # Cloud CLIs (see packages list below). The whole image is built from a 26.05
  # base (pkgs/default.nix → imagePkgs), recent enough that google-cloud-sdk's
  # gke-gcloud-auth-plugin component archive still resolves; gcloud is wrapped
  # with that plugin for GKE kubectl auth.
  awscli2,
  kubectl,
  kubernetes-helm,
  google-cloud-sdk,
  # Docker CLI only (no daemon). Talks to a restricted socket proxy over
  # DOCKER_HOST=tcp://… when services.agentbox.settings.dockerProxy.enable is
  # set — used for read-only access (e.g. `docker logs`), never the raw socket.
  docker-client,
  # LSPs / formatters. Formerly under nodePackages.*, which was removed in
  # nixpkgs 26.05 — these now live at the top level.
  typescript,
  typescript-language-server,
  yaml-language-server,
  prettier,
  vscode-langservers-extracted,
  # Pre-configured neovim (from pkgs/agentbox-neovim)
  # Falls back to plain neovim if not provided
  neovim,
  agentbox-neovim ? null,
  # Generic escape hatch for baking extra packages (e.g. additional agents)
  # into the image via `.override { extraPackages = [ … ]; }`. Each is appended
  # to the package set; configure and launch them through the modules' extension
  # surface (services.agentbox.extraEnvironment / extraVolumes / extraActivation).
  extraPackages ? [ ],
  # Slash-command source copied into the image when provided.
  claude-skills-src ? null,
  # When true, bake cloud CLIs (awscli2, kubectl, kubernetes-helm, gcloud +
  # gke-gcloud-auth-plugin, docker-client) into the image. Off by default so
  # the base image stays lean. Enable via the NixOS module option
  # `services.agentbox.settings.enableCloudTools = true` (which builds the image
  # with `.override { withCloudTools = true; }`) or directly with
  # `agentboxImage.override { withCloudTools = true; }`.
  withCloudTools ? false,
  # When true (default), bake the `nix` CLI into the image and register the
  # store DB (via dockerTools.buildLayeredImageWithNixDb) so nix actually works
  # inside the container. Paired with a `nix-daemon` started at boot (gated by
  # ENABLE_NIX), this lets the agent install throwaway packages with
  # `nix profile install nixpkgs#<pkg>` / `nix shell nixpkgs#<pkg>` — they live
  # in the container's writable layer and vanish when it is recreated. There is
  # no apt/dpkg in this image, so nix is the in-container package manager.
  # Disable via `services.agentbox.settings.enableNix = false` (NixOS builds the
  # image with `.override { withNix = false; }`) to keep the image lean.
  withNix ? true,
  # Optional on-demand X11 desktop, browser, and automation tools.
  withDesktop ? false,
  # Managed headless Pi browser tools, independent of the X11 desktop.
  withBrowser ? false,
  agent-browser ? callPackage ./agent-browser.nix { },
  agentbox-browser ? callPackage ./browser.nix { },
}:

let
  # ---------------------------------------------------------------------------
  # Agent integrations — OpenCode plugins and the equivalent Pi extension.
  # Correct hooks: tool.execute.before / tool.execute.after (not tool.complete).
  # Dead plugins that used the non-existent tool.complete event have been
  # removed: build-validator, dangerous-command-blocker, pre-commit-lint,
  # secret-scanner, static-check. Remaining: test-runner and gitleaks-precommit.
  # ---------------------------------------------------------------------------

  # Shared test-runner script invoked by both the OpenCode plugin and the
  # Claude Code PostToolUse hook. Detects the language of the changed file,
  # runs the appropriate test suite, and filters out infrastructure failures
  # (e.g. a database/service the tests expect not being reachable) so only real
  # regressions surface back to the agent.
  #
  # Contract:
  #   argv[1] = absolute path of the changed file
  #   stdout  = human-readable log (kept short)
  #   stderr  = if exit==2, a structured failure block to feed the agent
  #   exit    = 0 on pass / no-tests / infra-only, 2 on real test failure
  sharedTestRunnerScript = writeTextFile {
    name = "shared-test-runner.ts";
    text = ''
      // Shared test-runner — invoked as `bun shared-test-runner.ts <file_path>`
      // by both the OpenCode `tool.execute.after` plugin and the Claude Code
      // PostToolUse hook. No shebang: always run via bun.
      import { execSync } from "child_process"
      import { existsSync } from "fs"
      import { dirname, extname, join } from "path"

      const TIMEOUT_SEC = 90
      const SOURCE_EXTS = new Set([
        ".go", ".rs", ".ts", ".tsx", ".js", ".jsx",
        ".py", ".java", ".kt", ".swift", ".ex", ".exs",
      ])
      const SKIP_SEGMENTS = [
        "/vendor/", "/node_modules/", "/.git/", "/dist/",
        "/build/", "/target/", "/.venv/", "/venv/",
      ]

      // Infrastructure-related failure patterns. If every failing line in the
      // test output matches one of these, the run is treated as an infra
      // skip rather than a code regression. Keep this list tight — anything
      // overly broad will hide real bugs. Extend it for the services your own
      // test suites depend on.
      const INFRA_PATTERNS: RegExp[] = [
        /connection\s+refused.*:5432\b/i,                 // postgres
        /dial\s+tcp\s+\S*:5432/i,
        /pq:\s+(could\s+not\s+connect|the\s+database\s+system\s+is)/i,
        /connection\s+refused.*:6379\b/i,                 // redis
        /redis(.|\n)*?(connection\s+(refused|reset)|i\/o\s+timeout)/i,
        /no\s+such\s+host/i,
        /network\s+is\s+unreachable/i,
        /socket:\s+connection\s+refused/i,
        /docker:\s+Cannot\s+connect\s+to\s+the\s+Docker\s+daemon/i,
        /127\.0\.0\.1:(5432|6379)/i,
      ]

      const file = process.argv[2]
      if (!file) {
        console.error("usage: shared-test-runner.ts <file_path>")
        process.exit(0)
      }

      function isSourceFile(p: string): boolean {
        if (SKIP_SEGMENTS.some(seg => p.includes(seg))) return false
        return SOURCE_EXTS.has(extname(p))
      }

      function findUp(start: string, marker: string): string | null {
        let dir = existsSync(start) ? start : dirname(start)
        while (true) {
          if (existsSync(join(dir, marker))) return dir
          const parent = dirname(dir)
          if (parent === dir) return null
          dir = parent
        }
      }

      function hasCommand(cmd: string): boolean {
        try {
          execSync(`command -v ''${cmd}`, { stdio: ["pipe", "pipe", "pipe"] })
          return true
        } catch { return false }
      }

      type RunResult = { code: number; output: string }
      function run(cmd: string, cwd: string): RunResult {
        try {
          const stdout = execSync(
            `timeout --kill-after=5 ''${TIMEOUT_SEC} ''${cmd}`,
            { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
          )
          return { code: 0, output: stdout }
        } catch (e: any) {
          const out = (e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "")
          return { code: e.status ?? 1, output: out || (e.message ?? "") }
        }
      }

      // Splits test output into individual failure blocks (one per failing
      // test) and returns true only if every block is dominated by an
      // infrastructure pattern. A single non-infra failure means the run is
      // a real regression.
      //
      // Recognised block delimiters:
      //   - go test:  "--- FAIL: TestName"  ... until next "--- " / "FAIL\t"
      //   - ginkgo:   "[FAIL] ..."          ... until next "•" / "Ran "
      //   - jest:     "● ..."               ... until next "●" / "Tests:"
      //   - rust:     "thread '...' panicked ..." ... until next "thread '"
      function splitFailureBlocks(output: string): string[] {
        const lines = output.split("\n")
        const blocks: string[] = []
        let cur: string[] | null = null

        const startRe = /^(---\s+FAIL:\s+\S+|\[FAIL(ED)?\]|●\s+\S|thread\s+'.*'\s+panicked)/
        const endRe = /^(---\s+(PASS|SKIP):|FAIL\s+\S+\s+[\d\.]+s|ok\s+\S+\s+[\d\.]+s|Tests:\s+|Ran\s+\d+\s+of\s+\d+|test\s+result:)/

        for (const line of lines) {
          if (startRe.test(line)) {
            if (cur) blocks.push(cur.join("\n"))
            cur = [line]
            continue
          }
          if (endRe.test(line)) {
            if (cur) { blocks.push(cur.join("\n")); cur = null }
            continue
          }
          if (cur) cur.push(line)
        }
        if (cur) blocks.push(cur.join("\n"))
        return blocks
      }

      function isInfraOnly(output: string): boolean {
        if (!INFRA_PATTERNS.some(p => p.test(output))) return false
        const blocks = splitFailureBlocks(output)
        if (blocks.length === 0) {
          // No structured failure blocks (e.g. compile-time error before any
          // test ran). Treat as infra-only iff the whole output matches infra.
          return INFRA_PATTERNS.some(p => p.test(output))
        }
        return blocks.every(b => INFRA_PATTERNS.some(p => p.test(b)))
      }

      type Outcome = {
        language: string
        ran: boolean
        passed: boolean
        infraOnly: boolean
        output: string
      }

      function testGo(file: string): Outcome | null {
        const pkgDir = dirname(file)
        const modRoot = findUp(pkgDir, "go.mod")
        if (!modRoot) return null
        if (!hasCommand("go")) return null
        // Test only the package containing the changed file.
        const r = run(`go test -short -count=1 -timeout 60s .`, pkgDir)
        return {
          language: "Go",
          ran: true,
          passed: r.code === 0,
          infraOnly: r.code !== 0 && isInfraOnly(r.output),
          output: r.output,
        }
      }

      function testRust(file: string): Outcome | null {
        const root = findUp(dirname(file), "Cargo.toml")
        if (!root || !hasCommand("cargo")) return null
        const r = run(`cargo test --quiet --no-fail-fast`, root)
        return {
          language: "Rust",
          ran: true,
          passed: r.code === 0,
          infraOnly: r.code !== 0 && isInfraOnly(r.output),
          output: r.output,
        }
      }

      function testTypeScript(file: string): Outcome | null {
        const root = findUp(dirname(file), "package.json")
        if (!root) return null
        const pkg = JSON.parse(
          execSync(`cat ''${join(root, "package.json")}`, { encoding: "utf-8" }),
        )
        if (!pkg?.scripts?.test) return null
        const hasJest = existsSync(join(root, "node_modules/.bin/jest"))
        const cmd = hasJest
          ? `npx jest --testPathPattern=''${file.replace(/\//g, "\\/")} --passWithNoTests`
          : `npm test --silent`
        const r = run(cmd, root)
        return {
          language: "TypeScript",
          ran: true,
          passed: r.code === 0,
          infraOnly: r.code !== 0 && isInfraOnly(r.output),
          output: r.output,
        }
      }

      function main(): void {
        if (!isSourceFile(file)) process.exit(0)

        const tests = [
          () => testGo(file),
          () => testRust(file),
          () => testTypeScript(file),
        ]

        const outcomes: Outcome[] = []
        for (const t of tests) {
          const o = t()
          if (o) outcomes.push(o)
        }

        if (outcomes.length === 0) {
          console.log(`[test-runner] no test runner detected for ''${file}`)
          process.exit(0)
        }

        const realFailures = outcomes.filter(o => !o.passed && !o.infraOnly)
        const infraSkips = outcomes.filter(o => !o.passed && o.infraOnly)

        if (realFailures.length === 0) {
          for (const s of infraSkips) {
            console.log(`[test-runner] ''${s.language}: infra-only failure, skipped`)
          }
          for (const o of outcomes.filter(x => x.passed)) {
            console.log(`[test-runner] ''${o.language}: ✓`)
          }
          process.exit(0)
        }

        // Real failure — emit a structured block on stderr so the agent sees it.
        const detail = realFailures
          .map(f => `--- ''${f.language} ---\n''${f.output.trim()}`)
          .join("\n\n")
          .slice(0, 8000)

        const infraNote = infraSkips.length
          ? `\n\nNote: ''${infraSkips.map(s => s.language).join(", ")} reported infrastructure errors (a required service was not reachable). Those were filtered out — fix only the failures above.`
          : ""

        process.stderr.write(
          `<test_failure>\n` +
          `Tests failed after editing: ''${file}\n\n` +
          `''${detail}''${infraNote}\n` +
          `</test_failure>\n`,
        )
        process.exit(2)
      }

      main()
    '';
  };

  # Claude Code PostToolUse hook script. Reads the hook JSON event from
  # stdin, extracts the touched file path, and delegates to dd-test-runner.
  # The runner's stderr is propagated; exit 2 is what surfaces back into
  # Claude's reasoning loop per the PostToolUse hook contract.
  claudeCodeTestRunnerHook = writeTextFile {
    name = "claude-test-runner.sh";
    executable = true;
    text = ''
      #!/usr/bin/env bash
      set -u
      payload="$(cat)"
      file="$(printf '%s' "$payload" | jq -r '
        .tool_input.file_path
        // .tool_input.notebook_path
        // (.tool_input.edits[0].file_path // empty)
        // empty
      ')"
      if [ -z "$file" ]; then
        exit 0
      fi
      bun /home/agent/.local/bin/shared-test-runner.ts "$file"
    '';
  };

  # Claude Code Stop hook: run tests for source files changed since the last commit.
  # Fires at the end of each full agent turn (background_tasks guard prevents
  # false runs when the turn merely paused waiting on background work).
  claudeCodeStopTestRunnerHook = writeTextFile {
    name = "stop-test-runner.sh";
    executable = true;
    text = ''
      #!/usr/bin/env bash
      # Stop hook: run tests for source files changed since the last commit.
      set -u
      hook_input="$(cat)"

      # Skip when the agent is still waiting on background work.
      _bg=0
      if command -v jq >/dev/null 2>&1; then
          _bg=$(printf '%s' "$hook_input" | jq '(.background_tasks // []) | length' 2>/dev/null)
      fi
      [ -n "$_bg" ] || _bg=0
      case "$_bg" in *[!0-9]*) _bg=0 ;; esac
      [ "$_bg" -gt 0 ] && exit 0

      # Locate bun (hook env may not have the full PATH from .bashrc).
      BUN_BIN=""
      for _bp in "$HOME/.bun/bin/bun" "/home/agent/.bun/bin/bun"; do
          [ -x "$_bp" ] && BUN_BIN="$_bp" && break
      done
      [ -z "$BUN_BIN" ] && command -v bun >/dev/null 2>&1 && BUN_BIN="$(command -v bun)"
      [ -z "$BUN_BIN" ] && exit 0

      # Find the git repo root from the hook payload cwd or fall back to PWD.
      cwd="$(printf '%s' "$hook_input" | jq -r '.cwd // empty' 2>/dev/null)"
      [ -z "$cwd" ] && cwd="$PWD"
      cd "$cwd" 2>/dev/null || exit 0
      git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0
      repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0

      # Collect unique changed files (staged + unstaged) relative to HEAD.
      changed="$(git diff --name-only HEAD 2>/dev/null)"
      [ -z "$changed" ] && exit 0

      while IFS= read -r rel; do
          [ -z "$rel" ] && continue
          "$BUN_BIN" /home/agent/.local/bin/shared-test-runner.ts "''${repo_root}/''${rel}" 2>&1 || true
      done < <(printf '%s\n' "$changed" | sort -u)
      exit 0
    '';
  };

  # Shared gitleaks pre-commit script. Runs `gitleaks protect --staged` in
  # the target repo. Exits 2 with a structured <gitleaks_failure> block on
  # stderr when secrets are detected so Claude / OpenCode surface the
  # finding into the agent's reasoning loop. Skips silently when gitleaks
  # is unavailable or the cwd is not a git work-tree.
  #
  # Contract:
  #   argv[1] = optional repo cwd (defaults to PWD)
  #   stdout  = short status line
  #   stderr  = on exit 2, a <gitleaks_failure>...</gitleaks_failure> block
  #   exit    = 0 on clean / skipped, 2 on leak detected
  ddGitleaksScript = writeTextFile {
    name = "dd-gitleaks-precommit.sh";
    executable = true;
    text = ''
      #!/usr/bin/env bash
      # Shared gitleaks pre-commit guard — invoked from the Claude Code
      # PreToolUse hook and the OpenCode tool.execute.before plugin.
      set -u

      cwd="''${1:-$PWD}"
      cd "$cwd" 2>/dev/null || exit 0

      # Skip if not a git work-tree
      if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        exit 0
      fi

      # Skip if gitleaks is missing — better to warn than to wedge the agent.
      if ! command -v gitleaks >/dev/null 2>&1; then
        echo "[gitleaks] tool missing on PATH, skipping pre-commit scan" >&2
        exit 0
      fi

      # Run gitleaks against staged content. --redact masks the secret value
      # in the report; --no-banner trims noise. Honors any .gitleaksignore /
      # .gitleaks.toml present in the repo automatically.
      tmpout="$(mktemp)"
      trap 'rm -f "$tmpout"' EXIT
      gitleaks protect --staged --redact --no-banner --verbose >"$tmpout" 2>&1
      rc=$?

      if [ "$rc" -eq 0 ]; then
        exit 0
      fi

      # gitleaks exit 1 = leaks found; anything else (>1) = tool error — let
      # the commit proceed rather than blocking on a tool malfunction.
      if [ "$rc" -ne 1 ]; then
        echo "[gitleaks] scan errored (rc=$rc), allowing commit" >&2
        cat "$tmpout" >&2
        exit 0
      fi

      report="$(head -c 8000 "$tmpout")"
      printf '<gitleaks_failure>\n%s\n%s\n%s\n</gitleaks_failure>\n' \
        "Gitleaks detected staged secrets in $cwd. The commit was blocked." \
        "Remove the secret, rotate the credential, and re-stage before retrying." \
        "$report" >&2
      exit 2
    '';
  };

  # Claude Code PreToolUse hook for gitleaks. Reads the hook JSON event,
  # confirms the bash command is a `git commit`, then delegates to the
  # shared dd-gitleaks-precommit script in the resolved cwd.
  claudeCodeGitleaksHook = writeTextFile {
    name = "claude-gitleaks-precommit.sh";
    executable = true;
    text = ''
      #!/usr/bin/env bash
      set -u
      payload="$(cat)"

      # Match only `git commit ...` invocations (incl. pipelines / && chains)
      cmd="$(printf '%s' "$payload" | jq -r '.tool_input.command // empty')"
      if [ -z "$cmd" ]; then
        exit 0
      fi
      if ! printf '%s' "$cmd" | grep -qE '(^|[;&|[:space:]])git[[:space:]]+commit([[:space:]]|$)'; then
        exit 0
      fi

      # Prefer the explicit cwd from the tool input; fall back to PWD.
      cwd="$(printf '%s' "$payload" | jq -r '.tool_input.cwd // .cwd // empty')"
      if [ -z "$cwd" ]; then
        cwd="$PWD"
      fi

      bash /home/agent/.local/bin/dd-gitleaks-precommit.sh "$cwd"
    '';
  };

  # OpenCode plugin: pre-commit gitleaks guard. Uses `tool.execute.before`
  # to intercept bash invocations and throws on leak detection so the
  # tool-call is aborted before the commit happens.
  gitleaksPrecommitPlugin = writeTextFile {
    name = "gitleaks-precommit.ts";
    text = ''
      /**
       * OpenCode plugin: gitleaks pre-commit guard.
       * Intercepts `bash` tool calls that run `git commit` and delegates to
       * /home/agent/.local/bin/dd-gitleaks-precommit.sh in the tool cwd.
       */
      import { execFileSync } from "child_process"

      const COMMIT_RE = /(^|[;&|\s])git\s+commit(\s|$)/

      export const GitleaksPrecommitPlugin = async (_input: any) => {
        return {
          "tool.execute.before": async (
            input: { tool: string; sessionID: string; callID: string },
            output: { args: any },
          ) => {
            if (input.tool !== "bash") return
            const cmd: string = output.args?.command ?? ""
            if (!cmd || !COMMIT_RE.test(cmd)) return

            const cwd: string = output.args?.cwd ?? process.cwd()
            try {
              execFileSync(
                "bash",
                ["/home/agent/.local/bin/dd-gitleaks-precommit.sh", cwd],
                { stdio: ["pipe", "pipe", "pipe"], encoding: "utf-8" },
              )
              // Exit 0: clean / skipped — say nothing.
            } catch (e: any) {
              if (e.status === 2) {
                const stderr = (e.stderr?.toString() ?? "").trim()
                throw new Error(stderr || "gitleaks blocked the commit")
              }
              // Any other failure: log but do not block.
              console.error("[gitleaks-precommit] non-blocking error:", e.message)
            }
          },
        }
      }

      export default GitleaksPrecommitPlugin
    '';
  };

  # OpenCode plugin: post-edit test runner. Uses `tool.execute.after` to
  # delegate to the shared test-runner script so the same detection /
  # infra-filter logic is shared with the Claude Code PostToolUse hook.
  testRunnerPlugin = writeTextFile {
    name = "test-runner.ts";
    text = ''
      /**
       * OpenCode plugin: post-edit test runner.
       * Delegates to /home/agent/.local/bin/shared-test-runner.ts so the same
       * detection / infra-filter logic is shared with the Claude Code hook.
       */
      import { execSync } from "child_process"

      const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"])

      function pickFile(args: any): string | undefined {
        if (!args) return undefined
        if (typeof args.file_path === "string") return args.file_path
        if (typeof args.filePath === "string") return args.filePath
        if (typeof args.notebook_path === "string") return args.notebook_path
        if (Array.isArray(args.edits) && args.edits[0]?.file_path) return args.edits[0].file_path
        return undefined
      }

      export const TestRunnerPlugin = async (_input: any) => {
        return {
          "tool.execute.after": async (
            input: { tool: string; sessionID: string; callID: string; args: any },
            output: { title: string; output: string; metadata: any },
          ) => {
            if (!FILE_TOOLS.has(input.tool)) return
            const file = pickFile(input.args)
            if (!file) return

            try {
              execSync(`bun /home/agent/.local/bin/shared-test-runner.ts ''${JSON.stringify(file)}`, {
                encoding: "utf-8",
                stdio: ["pipe", "pipe", "pipe"],
              })
              // Exit 0: pass / infra-only / no test runner — say nothing.
            } catch (e: any) {
              // Exit 2 from runner means a real failure; stderr holds the
              // <test_failure> block. Append it so Claude sees it next turn.
              const stderr = e.stderr?.toString() ?? ""
              if (e.status === 2 && stderr.trim()) {
                output.output = `''${output.output}\n\n''${stderr.trim()}`
              }
            }
          },
        }
      }

      export default TestRunnerPlugin
    '';
  };

  # Pi extension: mirrors the Agentbox-owned OpenCode integrations (sensitive
  # path and dangerous-command guards, post-edit tests, gitleaks pre-commit,
  # notifications, and selective archive resolution) using Pi's extension API.
  piAgentboxExtensions = runCommand "pi-agentbox-extensions" { } ''
    mkdir -p $out
    cp ${./extensions/pi-agentbox.ts} $out/pi-agentbox.ts
    cp ${./extensions/pi-bulk.ts} $out/pi-bulk.ts
    cp ${./extensions/execution-target.ts} $out/execution-target.ts
    cp ${./extensions/path-policy.ts} $out/path-policy.ts
    cp ${./extensions/lsp-client.ts} $out/lsp-client.ts
    cp ${./extensions/pi-workflow.ts} $out/pi-workflow.ts
    cp ${./rpc-runtime/usage.mjs} $out/usage.mjs
    cp ${./extensions/pi-policy.ts} $out/pi-policy.ts
    cp ${./rpc-runtime/defaults-store.mjs} $out/defaults-store.mjs
    cp ${./rpc-runtime/defaults-channel.mjs} $out/defaults-channel.mjs
    cp ${./extensions/pi-approval.ts} $out/pi-approval.ts
    cp ${./extensions/pi-codex-accounts.ts} $out/pi-codex-accounts.ts
    cp ${./extensions/rpc-codex-auth.ts} $out/rpc-codex-auth.ts
    cp ${./extensions/model-policy.ts} $out/model-policy.ts
    cp ${./extensions/pi-openai-fast.ts} $out/pi-openai-fast.ts
    ${lib.optionalString withBrowser ''
      cp ${./extensions/pi-browser.ts} $out/pi-browser.ts
      cp ${./extensions/browser-decisions.ts} $out/browser-decisions.ts
      cp ${./extensions/browser-recording.mjs} $out/browser-recording.mjs
      mkdir -p $out/relay
      printf '%s\n' '#!${nodejs_22}/bin/node' > $out/relay/ffmpeg
      cat ${./extensions/browser-encoder-relay.mjs} >> $out/relay/ffmpeg
      chmod 0555 $out/relay/ffmpeg
      cp ${./rpc-runtime/browser-channel.mjs} $out/browser-channel.mjs
    ''}
  '';
  piWorkflowExtension = "${piAgentboxExtensions}/pi-workflow.ts";
  piPolicyExtension = "${piAgentboxExtensions}/pi-policy.ts";
  piMcpExtension = "${pi-agentbox-mcp-runtime}/lib/pi-agentbox-mcp-runtime/pi-mcp.mjs";

  piGoalExtension = "${agentbox-pi-goal-runtime}/lib/agentbox-pi-goal-runtime/node_modules/@narumitw/pi-goal/dist/index.ts";
  piCommonExtensions = [
    "${piAgentboxExtensions}/pi-agentbox.ts"
    piWorkflowExtension
    pi-post.extension
    piMcpExtension
    "${piAgentboxExtensions}/pi-codex-accounts.ts"
    "${piAgentboxExtensions}/pi-openai-fast.ts"
    pi-cursor.extension
    pi-agentsmd.extension
  ];
  piFinalExtensions = lib.optional withBrowser "${piAgentboxExtensions}/pi-browser.ts" ++ [
    piPolicyExtension
  ];
  piExtensionArgs = lib.concatMapStringsSep " " (path: "-e ${lib.escapeShellArg path}");
  # Use the pinned loader and the exact final store paths (part of Jiti's
  # cache keys). Load factories only, never run session_start or project code.
  piJitiCache = runCommand "pi-rpc-jiti-cache" { } ''
    export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1 XDG_CACHE_HOME=$TMPDIR/cache
    ${nodejs_22}/bin/node --input-type=module <<'JS'
    import { loadExtensions } from '${pi-coding-agent}/lib/node_modules/pi-monorepo/dist/core/extensions/loader.js';
    const paths = ${builtins.toJSON (piCommonExtensions ++ [ piGoalExtension ] ++ piFinalExtensions)};
    const loaded = await loadExtensions(paths, process.cwd());
    if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
    JS
    test -n "$(ls -A "$XDG_CACHE_HOME/pi/jiti")"
    mv "$XDG_CACHE_HOME/pi/jiti" "$out"
  '';

  # Disable extension discovery and force-load only immutable Agentbox code. The
  # policy extension is deliberately last so it observes tools registered by all
  # earlier trusted extensions. Delegated/RPC children re-enter this wrapper via
  # PI_AGENTBOX_PI_WRAPPER instead of invoking the upstream CLI directly.
  piAgentboxCli = writeShellScriptBin "pi" ''
    for arg in "$@"; do
      case "$arg" in
        -e|--extension|-e?*|--extension=*)
          echo "pi: user extensions are disabled by Agentbox policy" >&2
          exit 2
          ;;
      esac
    done
    case "''${1:-}" in
      install|remove|uninstall|update|list|config|auth)
        exec ${pi-coding-agent}/bin/pi "$@"
        ;;
    esac
    export PI_AGENTBOX_PI_WRAPPER="$(${coreutils}/bin/readlink -f "$0")"
    export PI_WORKFLOW_CONFIG=/etc/agentbox/pi-workflow.json
    export PI_AGENTBOX_RUNTIME_CONFIG=/etc/agentbox/pi-runtime.json
    export PI_POLICY_CONFIG=/etc/pi/agentbox-policy.json
    # Reassert immutable paths here, including after RPC environment sanitizing.
    # Never trust inherited executable overrides, even on browser-free images.
    ${
      if withBrowser then
        ''
          export PI_BROWSER_EXECUTABLE=${agent-browser}/bin/agent-browser
          export PI_BROWSER_CHROMIUM=${agentbox-browser}/bin/agentbox-browser-chromium
          export PI_BROWSER_FLOCK=${util-linux}/bin/flock
          export PI_BROWSER_RELAY=${piAgentboxExtensions}/relay/ffmpeg
          export PI_BROWSER_FFMPEG=${ffmpeg-headless}/bin/ffmpeg
        ''
      else
        ''
          unset PI_BROWSER_EXECUTABLE PI_BROWSER_CHROMIUM PI_BROWSER_FLOCK PI_BROWSER_RELAY PI_BROWSER_FFMPEG
        ''
    }
    # Goal is a parent-session workflow, never a delegated child's loop. Keep
    # child role tools, step limits and approval transport solely workflow-owned.
    goalArgs=()
    if [ "''${PI_WORKFLOW_CHILD:-}" != 1 ] && [ "''${PI_WORKFLOW_APPROVAL_VERSION+x}" != x ]; then
      goalArgs=(-e ${piGoalExtension})
    fi
    exec ${pi-coding-agent}/bin/pi \
      --no-extensions \
      ${piExtensionArgs piCommonExtensions} \
      "''${goalArgs[@]}" \
      ${piExtensionArgs piFinalExtensions} \
      "$@"
  '';

  # ── Cross-agent notification / tmux-title bridge ────────────────────────────
  # agent-signal.sh is the ONE producer behind the "✅ done" / "🔔 needs you"
  # tmux window rename + desktop-notification signal file. Claude Code drives it
  # through its lifecycle hooks (notify.sh etc., written by the host modules);
  # the OpenCode plugin and the Codex `notify` program below drive the exact same
  # script so all three agents share the identical tmux + signal-file contract.
  # The host watcher (osascript LaunchAgent on macOS / systemd path unit on
  # Linux) is reused UNCHANGED — it only ever reads ~/.signals/claude-notify.
  #
  #   agent-signal.sh done     turn finished           -> ✅  + "done" notify
  #   agent-signal.sh waiting  blocked on the human     -> 🔔  + "needs you" notify
  #   agent-signal.sh working  resumed after a prompt   -> clear bell, live title
  #   agent-signal.sh start    new user prompt          -> clear flags, live title
  #
  # AGENT_NAME (env, default "Agent") labels the notification. AGENT_TITLE adds
  # the OpenCode session title when available. Invoked via `bash
  # agent-signal.sh …`, so it does not depend on the exec bit surviving the
  # skeleton copy.
  agentSignalScript = writeTextFile {
    name = "agent-signal.sh";
    text = ''
      #!/bin/bash
      set -u
      state="''${1:-}"
      AGENT_NAME="''${AGENT_NAME:-Agent}"
      AGENT_TITLE="''${AGENT_TITLE:-}"

      # Resolve tmux (hooks/plugins run non-interactively, so brew/nix PATH
      # additions from .bashrc are absent).
      tmux_bin="$(command -v tmux 2>/dev/null || true)"
      if [ -z "$tmux_bin" ]; then
          for _tp in /home/linuxbrew/.linuxbrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux; do
              [ -x "$_tp" ] && tmux_bin="$_tp" && break
          done
      fi

      # Agents strip TMUX/TMUX_PANE from spawned subprocesses; walk the process
      # ancestry and copy them from the nearest ancestor that still carries them.
      if [ -z "''${TMUX:-}" ] || [ -z "''${TMUX_PANE:-}" ]; then
          _pid=$PPID
          _hops=0
          while [ -n "$_pid" ] && [ "$_pid" -gt 1 ] && [ "$_hops" -lt 10 ]; do
              if [ -r "/proc/$_pid/environ" ]; then
                  _pane=$(tr '\0' '\n' < "/proc/$_pid/environ" 2>/dev/null | sed -n 's/^TMUX_PANE=//p' | head -n1)
                  if [ -n "$_pane" ]; then
                      TMUX_PANE="$_pane"
                      TMUX=$(tr '\0' '\n' < "/proc/$_pid/environ" 2>/dev/null | sed -n 's/^TMUX=//p' | head -n1)
                      export TMUX TMUX_PANE
                      break
                  fi
              fi
              _pid=$(sed 's/.*) //' "/proc/$_pid/stat" 2>/dev/null | cut -d' ' -f2)
              _hops=$((_hops + 1))
          done
      fi
      # Persist / restore for double-forked callers, keyed per agent so Claude,
      # OpenCode and Codex do not stomp each other's cached pane.
      _paneinfo="/tmp/agent-tmux-pane-info-''${AGENT_NAME}"
      if [ -n "''${TMUX_PANE:-}" ]; then
          printf '%s\n%s\n' "''${TMUX:-}" "$TMUX_PANE" > "$_paneinfo" 2>/dev/null || true
      elif [ -f "$_paneinfo" ]; then
          TMUX=$(sed -n '1p' "$_paneinfo" 2>/dev/null)
          TMUX_PANE=$(sed -n '2p' "$_paneinfo" 2>/dev/null)
          export TMUX TMUX_PANE
      fi
      TMUX="''${TMUX:-}"
      TMUX_PANE="''${TMUX_PANE:-}"

      have_tmux() { [ -n "$tmux_bin" ] && [ -n "$TMUX" ] && [ -n "$TMUX_PANE" ]; }

      # Clean the pane title: strip a leading non-ASCII status symbol (spinner or
      # a prior ✅ / 🔔) + its space, then truncate to 15 chars with an … suffix
      # (mirrors the tmux automatic-rename-format).
      clean_title() {
          local t="$1" strip_status="''${2:-1}" fb
          if [ "$strip_status" = 1 ]; then
              fb=$(printf '%s' "$t" | od -An -tu1 -N1 | tr -d ' \n')
              if [ -n "$fb" ] && [ "$fb" -gt 127 ] 2>/dev/null; then
                  t="''${t#* }"
              fi
          fi
          [ "''${#t}" -gt 15 ] && t="''${t:0:14}…"
          printf '%s' "$t"
      }

      # Freeze the window (so the agent's OSC title cannot revert our name) and
      # rename it "<prefix> <title>". Echoes the cleaned title on stdout.
      freeze_and_rename() {
          local prefix="$1" fallback="$2" title=""
          [ -n "$AGENT_TITLE" ] && title=$(clean_title "$AGENT_TITLE" 0)
          if have_tmux; then
              if [ -z "$title" ]; then
                  title=$("$tmux_bin" display-message -t "$TMUX_PANE" -p '#{pane_title}' 2>/dev/null || true)
                  title=$(clean_title "$title")
              fi
              [ -z "$title" ] && title="$fallback"
              "$tmux_bin" set-window-option -t "$TMUX_PANE" automatic-rename off
              "$tmux_bin" set-window-option -t "$TMUX_PANE" allow-rename off
              "$tmux_bin" rename-window -t "$TMUX_PANE" "$prefix $title"
          fi
          printf '%s' "$title"
      }

      unfreeze() {
          if have_tmux; then
              "$tmux_bin" set-window-option -t "$TMUX_PANE" allow-rename on
              "$tmux_bin" set-window-option -t "$TMUX_PANE" automatic-rename on
          fi
      }

      # Drop the host signal file: "<message>\t<session:window>\t<title>". Strip
      # control chars from user-visible fields and restrict the jump target to the
      # charset the host validators accept.
      emit_signal() {
          local msg="$1" target="" title="$AGENT_NAME"
          have_tmux && target=$("$tmux_bin" display-message -t "$TMUX_PANE" -p '#{session_name}:#{window_index}' 2>/dev/null || true)
          [ -n "$AGENT_TITLE" ] && title="$AGENT_NAME: $AGENT_TITLE"
          msg=$(printf '%s' "$msg" | tr -d '\000-\037')
          title=$(printf '%s' "$title" | tr -d '\000-\037')
          target=$(printf '%s' "$target" | tr -cd 'A-Za-z0-9_:.-')
          printf '%s\t%s\t%s\n' "$msg" "$target" "$title" > /home/agent/.signals/claude-notify 2>/dev/null || true
      }

      done_flag="/tmp/agent-done-''${TMUX_PANE}"
      waiting_flag="/tmp/agent-waiting-''${TMUX_PANE}"

      case "$state" in
          done)
              printf '\a'
              _t=$(freeze_and_rename "✅" "done")
              [ -n "$TMUX_PANE" ] && touch "$done_flag"
              _msg="$AGENT_NAME task done"
              [ -n "$_t" ] && [ "$_t" != "done" ] && _msg="$AGENT_NAME done: $_t"
              emit_signal "$_msg"
              ;;
          waiting)
              printf '\a'
              _t=$(freeze_and_rename "🔔" "needs you")
              [ -n "$TMUX_PANE" ] && touch "$waiting_flag"
              _msg="$AGENT_NAME needs your attention"
              [ -n "$_t" ] && [ "$_t" != "needs you" ] && _msg="$AGENT_NAME needs you: $_t"
              emit_signal "$_msg"
              ;;
          working)
              # Skip if the turn already ended (done flag) — a stray resume event
              # must not wipe the "✅" name. Cleared by `start` on the next prompt.
              [ -n "$TMUX_PANE" ] && [ -f "$done_flag" ] && exit 0
              [ -n "$TMUX_PANE" ] && rm -f "$waiting_flag"
              unfreeze
              ;;
          start)
              [ -n "$TMUX_PANE" ] && rm -f "$done_flag" "$waiting_flag"
              unfreeze
              ;;
          *)
              echo "usage: agent-signal.sh {done|waiting|working|start}" >&2
              exit 2
              ;;
      esac
      exit 0
    '';
  };

  # OpenCode plugin: desktop-notification + tmux-title bridge. Subscribes to the
  # OpenCode event bus and maps lifecycle events onto agent-signal.sh — the same
  # producer the Claude Code hooks use. Completion waits for a terminal assistant
  # response and, when a todo list exists, for every todo to be terminal. Child
  # sessions are ignored so subagent completion cannot notify for the parent.
  opencodeNotifyPlugin = writeTextFile {
    name = "notify.ts";
    text = ''
      /**
       * OpenCode plugin: desktop-notification + tmux-title bridge.
       *
       * Delegates every lifecycle transition to the shared producer
       * /home/agent/.local/bin/agent-signal.sh so OpenCode gets the identical
       * "✅ done" / "🔔 needs you" tmux window rename and desktop notification as
       * Claude Code. The host watcher reads the shared
       * ~/.signals/claude-notify path.
       */
      import { execFile } from "child_process"

      const SIGNAL = "/home/agent/.local/bin/agent-signal.sh"

      // Keep state transitions ordered without blocking OpenCode's event loop.
      function signal(state: string, title?: string) {
        return new Promise<void>((resolve) => {
          try {
            execFile(
              "bash",
              [SIGNAL, state],
              { env: { ...process.env, AGENT_NAME: "OpenCode", AGENT_TITLE: title ?? "" } },
              () => resolve(),
            )
          } catch {
            // A notification failure must never break the session.
            resolve()
          }
        })
      }

      export const NotifyPlugin = async ({ client }: any) => {
        // Debounce "start" to genuinely new user messages (message.updated also
        // fires as the assistant streams tokens).
        let lastUserMsg = ""
        const assistantFinish = new Map<string, string>()
        const todoComplete = new Map<string, boolean>()
        const sessions = new Map<string, { title?: string; parentID?: string }>()
        const pendingActions = new Map<string, Set<string>>()
        const sessionStatus = new Map<string, string>()
        const completionRetries = new Map<string, number>()
        let eventQueue = Promise.resolve()

        async function sessionInfo(
          sessionID: string,
        ): Promise<{ title?: string; parentID?: string } | undefined> {
          const cached = sessions.get(sessionID)
          if (cached) return cached
          try {
            const response = await client.session.get({ path: { id: sessionID } })
            const info = response.data
            if (!info?.id) return undefined
            sessions.set(sessionID, info)
            return info
          } catch {
            return undefined
          }
        }

        async function signalSession(state: string, sessionID?: string) {
          if (!sessionID) return false
          const info = await sessionInfo(sessionID)
          if (!info) return false
          if (info.parentID) return true
          await signal(state, info.title)
          return true
        }

        async function todosAreComplete(sessionID: string) {
          const cached = todoComplete.get(sessionID)
          if (cached !== undefined) return cached
          try {
            const response = await client.session.todo({ path: { id: sessionID } })
            const todos = response.data
            if (!Array.isArray(todos)) return undefined
            if (todos.length === 0) return true
            const complete = todos.every((todo: any) => ["completed", "cancelled"].includes(todo.status))
            todoComplete.set(sessionID, complete)
            return complete
          } catch {
            // Do not report completion when persisted todo state is unknown.
            return undefined
          }
        }

        function retryCompletion(sessionID: string) {
          const attempt = (completionRetries.get(sessionID) ?? 0) + 1
          if (attempt > 3) return
          completionRetries.set(sessionID, attempt)
          setTimeout(() => {
            eventQueue = eventQueue.then(() => finishSession(sessionID)).catch(() => {})
          }, attempt * 1000)
        }

        async function finishSession(sessionID?: string) {
          if (!sessionID) return
          const finish = assistantFinish.get(sessionID)
          if (!finish || ["tool-calls", "unknown"].includes(finish)) return
          if (pendingActions.get(sessionID)?.size) return
          const todosDone = await todosAreComplete(sessionID)
          if (todosDone === false) {
            completionRetries.delete(sessionID)
            return
          }
          if (todosDone === undefined || !(await signalSession("done", sessionID))) {
            retryCompletion(sessionID)
            return
          }
          completionRetries.delete(sessionID)
          assistantFinish.delete(sessionID)
        }

        async function actionAsked(properties: any) {
          const sessionID = properties.sessionID
          if (!sessionID) return
          const pending = pendingActions.get(sessionID) ?? new Set<string>()
          if (properties.id) pending.add(properties.id)
          pendingActions.set(sessionID, pending)
          await signalSession("waiting", sessionID)
        }

        async function actionAnswered(properties: any) {
          const sessionID = properties.sessionID
          if (!sessionID) return
          const pending = pendingActions.get(sessionID)
          if (pending && properties.requestID) pending.delete(properties.requestID)
          if (pending?.size) return
          pendingActions.delete(sessionID)
          await signalSession("working", sessionID)
        }

        return {
          event: ({ event }: { event: { type: string; properties?: any } }) => {
            eventQueue = eventQueue
              .then(async () => {
                const properties = event.properties ?? {}
                switch (event.type) {
                  case "session.created":
                  case "session.updated": {
                    const info = properties.info
                    if (info?.id) sessions.set(info.id, info)
                    break
                  }
                  case "session.status": {
                    const status = properties.status?.type
                    if (properties.sessionID && status) sessionStatus.set(properties.sessionID, status)
                    if (status === "idle") {
                      await finishSession(properties.sessionID)
                    }
                    break
                  }
                  case "todo.updated": {
                    const todos = properties.todos
                    if (!properties.sessionID || !Array.isArray(todos) || todos.length === 0) {
                      if (properties.sessionID) todoComplete.delete(properties.sessionID)
                      break
                    }
                    todoComplete.set(
                      properties.sessionID,
                      todos.every((todo: any) => ["completed", "cancelled"].includes(todo.status)),
                    )
                    break
                  }
                  case "permission.asked":
                  case "permission.v2.asked":
                  case "question.asked":
                  case "question.v2.asked":
                    await actionAsked(properties)
                    break
                  case "permission.replied":
                  case "permission.v2.replied":
                  case "question.replied":
                  case "question.rejected":
                  case "question.v2.replied":
                  case "question.v2.rejected":
                    await actionAnswered(properties)
                    break
                  case "message.updated": {
                    const info = properties.info
                    if (info?.role === "user" && info?.id && info.id !== lastUserMsg) {
                      lastUserMsg = info.id
                      if (info.sessionID) {
                        assistantFinish.delete(info.sessionID)
                        completionRetries.delete(info.sessionID)
                        const active = ["busy", "retry"].includes(sessionStatus.get(info.sessionID) ?? "")
                        if (!active) {
                          pendingActions.delete(info.sessionID)
                          await signalSession("start", info.sessionID)
                        }
                      }
                    }
                    if (info?.role === "assistant" && info?.sessionID && info?.finish) {
                      assistantFinish.set(info.sessionID, info.finish)
                    }
                    break
                  }
                }
              })
              .catch(() => {})
            return eventQueue
          },
        }
      }

      export default NotifyPlugin
    '';
  };

  # Codex `notify` program. Codex appends one JSON arg describing the event; the
  # only type it currently emits is "agent-turn-complete" (turn finished /
  # waiting for you), so map it to the shared producer's `done` state. Codex has
  # no permission-prompt or prompt-submit events, so the 🔔 "needs you" and
  # freeze/unfreeze states have no Codex trigger — the window returns to live
  # title tracking on Codex's next OSC title update.
  codexNotifyScript = writeTextFile {
    name = "codex-notify.sh";
    text = ''
      #!/bin/bash
      set -u
      payload="''${1:-}"

      _type=""
      if command -v jq >/dev/null 2>&1 && [ -n "$payload" ]; then
          _type=$(printf '%s' "$payload" | jq -r '.type // empty' 2>/dev/null)
      fi
      # Fail open: an unparseable payload is treated as a completed turn rather
      # than silently swallowed. Any other known type is ignored.
      case "$_type" in
          agent-turn-complete|"") ;;
          *) exit 0 ;;
      esac

      AGENT_NAME="Codex" exec bash /home/agent/.local/bin/agent-signal.sh done
    '';
  };

  # Codex user config. `notify` MUST be a root key (before any [table]); Codex
  # ignores it in project-local .codex/config.toml and only honours the
  # user-level ~/.codex/config.toml. The entrypoint installs it or adds the root
  # key to an existing config while preserving user settings.
  codexConfigToml = writeTextFile {
    name = "config.toml";
    text = ''
      # Managed default written by agentbox. `notify` must stay a root key,
      # before any [table]. Delegates to the shared agent-signal.sh producer so
      # Codex raises the same ✅ tmux title + desktop notification as Claude Code
      # and OpenCode on each completed turn.
      notify = ["bash", "/home/agent/.local/bin/codex-notify.sh"]
    '';
  };

  agentArchiveRequestScript = writeTextFile {
    name = "agent-archive-request.sh";
    executable = true;
    text = builtins.readFile ./scripts/agent-archive-request.sh;
  };

  claudeArchiveRequestResolver = writeTextFile {
    name = "archive-request-resolver.sh";
    executable = true;
    text = ''
      #!/usr/bin/env bash
      set -u
      [ "''${AGENT_HISTORY_REQUESTS_ENABLED:-false}" = "true" ] || exit 0
      payload="$(cat)"
      command -v jq >/dev/null 2>&1 || exit 0
      background_count=$(printf '%s' "$payload" | jq '(.background_tasks // []) | length' 2>/dev/null)
      [ -n "$background_count" ] || background_count=0
      [ "$background_count" -gt 0 ] 2>/dev/null && exit 0
      session_id=$(printf '%s' "$payload" | jq -r '.session_id // empty' 2>/dev/null)
      [ -n "$session_id" ] || exit 0
      cwd=$(printf '%s' "$payload" | jq -r '.cwd // empty' 2>/dev/null)
      transcript_path=$(printf '%s' "$payload" | jq -r '.transcript_path // empty' 2>/dev/null)
      bash /home/agent/.local/bin/agent-archive-request.sh \
          resolve claude "$session_id" Stop "$cwd" "$transcript_path" || true
    '';
  };

  claudeArchiveRequestCancel = writeTextFile {
    name = "archive-request-cancel.sh";
    executable = true;
    text = ''
      #!/usr/bin/env bash
      set -u
      [ "''${AGENT_HISTORY_REQUESTS_ENABLED:-false}" = "true" ] || exit 0
      bash /home/agent/.local/bin/agent-archive-request.sh cancel claude || true
    '';
  };

  opencodeArchiveRequestPlugin = writeTextFile {
    name = "archive-request.ts";
    text = ''
      /** Resolve explicit archive requests against OpenCode's native session ID. */
      import { execFile } from "child_process"

      const SCRIPT = "/home/agent/.local/bin/agent-archive-request.sh"
      const REQUEST_RE = /^\s*bash\s+\/home\/agent\/\.local\/bin\/agent-archive-request\.sh\s+request\s+opencode\s*$/

      function quote(value: string) {
        return `'` + value.replace(/'/g, `'"'"'`) + `'`
      }

      function run(args: string[]) {
        return new Promise<void>((resolve) => {
          try {
            execFile("bash", [SCRIPT, ...args], () => resolve())
          } catch {
            resolve()
          }
        })
      }

      export const ArchiveRequestPlugin = async ({ directory }: any) => {
        if (process.env.AGENT_HISTORY_REQUESTS_ENABLED !== "true") return {}
        const terminalAssistant = new Set<string>()
        return {
          "tool.execute.before": async (
            input: { tool: string; sessionID: string },
            output: { args: any },
          ) => {
            if (input.tool !== "bash" || !input.sessionID) return
            const command: string = output.args?.command ?? ""
            if (!REQUEST_RE.test(command)) return
            const cwd: string = output.args?.cwd ?? directory ?? process.cwd()
            output.args.command = [
              "bash",
              SCRIPT,
              "request",
              "opencode",
              quote(input.sessionID),
              quote(cwd),
              quote(input.sessionID),
            ].join(" ")
          },
          event: async ({ event }: { event: { type: string; properties?: any } }) => {
            const properties = event.properties ?? {}
            const sessionID = properties.sessionID
            if (event.type === "message.updated") {
              const info = properties.info
              if (info?.role === "user" && info?.sessionID) {
                terminalAssistant.delete(info.sessionID)
                await run(["cancel", "opencode", info.sessionID])
              }
              if (info?.role === "assistant" && info?.sessionID && info?.finish) {
                if (["tool-calls", "unknown"].includes(info.finish)) {
                  terminalAssistant.delete(info.sessionID)
                } else {
                  terminalAssistant.add(info.sessionID)
                }
              }
              return
            }
            const idle = event.type === "session.idle"
              || (event.type === "session.status" && properties.status?.type === "idle")
            if (!idle || !sessionID || !terminalAssistant.has(sessionID)) return
            await run([
              "resolve",
              "opencode",
              sessionID,
              event.type,
              directory ?? "",
              "",
              sessionID,
            ])
            terminalAssistant.delete(sessionID)
          },
        }
      }

      export default ArchiveRequestPlugin
    '';
  };

  # All packages to include in the image (minimal set for AI coding agents).
  #
  # The list is split into three tiers so the closure can be reasoned about:
  #   REQUIRED   — the image (entrypoint, FHS shims, TUIs, TLS) breaks without it.
  #   CONVENIENCE— never invoked by the image machinery, but a coding agent (or a
  #                human in `agentbox shell`) routinely reaches for it. Safe to
  #                trim if you want a smaller closure.
  # Extra packages passed via `.override { extraPackages = [ … ]; }` are appended
  # at the very end (empty by default) — see `extraPackages` above.
  packages = [
    # ── Core utilities — REQUIRED ──────────────────────────────────────────
    coreutils # ls/cat/cp/chmod/… — fundamental
    bashInteractive # entrypoint, hooks and the login shell are all bash
    gnugrep # entrypoint version-parsing, agentbox CLI, hooks
    gnused
    findutils # `find` in the build/test plugins
    gnutar # the claude-code native install.sh unpacks archives
    gzip
    ncurses # terminfo — the Claude Code TUI, tmux and neovim need it
    # ── Core utilities — CONVENIENCE ───────────────────────────────────────
    gawk # not used by the machinery; standard agent/dev expectation
    diffutils
    less # git's default pager (interactive `agentbox shell`)
    which
    file
    # NB: `readline` was dropped — bashInteractive already bundles libreadline,
    # so a standalone readline in the env was redundant.
    # ── System utilities — REQUIRED ────────────────────────────────────────
    shadow # useradd/usermod/chpasswd in the entrypoint user-init
    util-linux # `setpriv` — the load-bearing privilege-drop to the agent user
    cacert # TLS CA bundle (SSL_CERT_FILE; git/curl/node over https)
    tzdata # zoneinfo (TZ + the /usr/share/zoneinfo symlink)
    glibcLocales # LOCALE_ARCHIVE / LANG=en_US.UTF-8
    sudo # intentionally available in-container (see darwin `hardening` opts)
    # ── System utilities — CONVENIENCE ─────────────────────────────────────
    procps # ps/top for the agent
    iproute2 # `ip` for in-container network debugging
    # ── Development tools ──────────────────────────────────────────────────
    git
    (if agentbox-neovim != null then agentbox-neovim else neovim) # Pre-configured neovim
    tmux
    ttyd
    htop
    tree
    ripgrep
    fd
    fzf
    jq
    yq-go
    curl
    wget
    unzip
    gnumake
    pkg-config
    gcc
    # Languages & runtimes
    go
    nodejs_22
    bun
    python312
    uv
    # AI coding CLIs (Codex + OpenCode + Pi bundled here; Claude Code at runtime).
    codex
    opencode
    piAgentboxCli
    pi-post
    pi-agentbox-mcp-runtime
    agentbox-pi-rpc-runtime
    # Language servers
    gopls
    nil # Nix LSP
    typescript
    typescript-language-server
    yaml-language-server
    vscode-langservers-extracted
    # Formatters
    nixfmt
    prettier
    # SSH & networking
    openssh
    # GitHub CLI
    gh
    # Secret scanning (used by the pre-commit hook + OpenCode plugin)
    gitleaks
  ]
  # The nix CLI, so the agent can install throwaway packages in-container.
  # The store DB is registered by buildLayeredImageWithNixDb (see the builder
  # selection at the bottom of this file) and a nix-daemon is started at boot.
  ++ lib.optionals withNix [
    nix
  ]
  ++ lib.optionals withDesktop [ (callPackage ./desktop.nix { }) ]
  ++ lib.optionals withBrowser [
    agent-browser
    agentbox-browser
  ]
  ++ lib.optionals withCloudTools [
    awscli2
    kubectl
    kubernetes-helm
    # gcloud + GKE auth plugin so `kubectl` can authenticate to GKE clusters
    # via the exec credential plugin a GKE kubeconfig references.
    #
    # gke-gcloud-auth-plugin is a prebuilt component archive Google deletes
    # from its CDN once the corresponding SDK version ages out (the 24.11-
    # pinned version's archive is already gone: "path …-gke-gcloud-auth-
    # plugin… is not valid"). The image is therefore built from a 26.05 base
    # (pkgs/default.nix → imagePkgs), whose gcloud is recent enough that the
    # component still resolves. If it breaks again later, bump nixpkgs-2605.
    (google-cloud-sdk.withExtraComponents [
      google-cloud-sdk.components.gke-gcloud-auth-plugin
    ])
    # Docker CLI (client only) for talking to the restricted socket proxy.
    docker-client
  ]
  # Extra packages baked in via `.override` (additional agents, tools, …).
  ++ extraPackages;

  # Create a merged environment with all packages
  packageEnv = buildEnv {
    name = "agentbox-packages";
    paths = packages;
    pathsToLink = [
      "/bin"
      "/lib"
      "/libexec" # For sftp-server from openssh
      "/share"
      "/include"
    ];
    # Note: /etc excluded - we manage etc files manually in extraCommands
  };

  # Runtime libs for Playwright's own Chromium builds (`playwright install`).
  # Those ELFs are not autoPatchelf'd like nixpkgs' playwright-driver browsers;
  # they resolve NEEDED libs via LD_LIBRARY_PATH / the dynamic linker search path.
  # gcc.cc.lib + zlib stay here for Python C-extensions (numpy, etc.).
  playwrightBrowserLibraryPath = lib.makeLibraryPath [
    glib
    nss
    nspr
    dbus
    at-spi2-atk
    atk
    cups
    expat
    libxkbcommon
    pango
    cairo
    alsa-lib
    libdrm
    libgbm
    libx11
    libxcomposite
    libxdamage
    libxext
    libxfixes
    libxrandr
    libxcb
    systemd
    gcc.cc.lib
    zlib
  ];

  # User initialization script (called on container start)
  entrypointUserScript = writeShellScriptBin "entrypoint-user" ''
    #!/bin/bash
    set -e

    PUID=''${PUID:-1000}
    PGID=''${PGID:-1000}
    HOME_DIR="/home/agent"
    SKEL_DIR="/etc/skel.agent"

    # Claude Code execs ~/.claude/hooks/*.sh directly (from managed-settings.json
    # and ~/.claude/settings.json), so they must stay executable. The skeleton
    # copy below uses --no-preserve=mode to keep home files agent-writable, which
    # strips the +x bit baked into the skel scripts. Re-assert it on every start
    # — placed before the fast-path so homes initialized prior to this fix are
    # repaired too. Cheap idempotent glob; safe to run unconditionally.
    if [ -d "$HOME_DIR/.claude/hooks" ]; then
      chmod +x "$HOME_DIR"/.claude/hooks/*.sh 2>/dev/null || true
    fi

    # Keep baked agent skills available even when ~/.claude, ~/.codex,
    # ~/.config/opencode, and ~/.pi are bind-mounted persistent host directories. Host
    # activation creates ~/.bashrc before first start, so the one-shot skeleton
    # copy below may never populate these mounted config dirs.
    if [ -d "$SKEL_DIR" ]; then
      mkdir -p "$HOME_DIR/.claude/commands" "$HOME_DIR/.config/opencode/command" \
        "$HOME_DIR/.codex/skills" "$HOME_DIR/.pi/agent/skills"
      cp -f "$SKEL_DIR"/.claude/commands/*.md "$HOME_DIR/.claude/commands/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.config/opencode/command/*.md "$HOME_DIR/.config/opencode/command/" 2>/dev/null || true
      if [ -d "$SKEL_DIR/.codex/skills" ]; then
        cp -rT "$SKEL_DIR/.codex/skills" "$HOME_DIR/.codex/skills" 2>/dev/null || true
      fi
      if [ -d "$SKEL_DIR/.pi/agent/skills" ]; then
        cp -rT "$SKEL_DIR/.pi/agent/skills" "$HOME_DIR/.pi/agent/skills" 2>/dev/null || true
      fi

      # Cross-agent notification bridge (agent-signal.sh + the OpenCode plugin +
      # the Codex notify program). These land on persistent bind-mounts that the
      # one-shot skeleton copy may bypass, so refresh them on every start — same
      # reasoning as the skills/commands above. Managed defaults, safe to
      # overwrite.
      mkdir -p "$HOME_DIR/.local/bin" "$HOME_DIR/.config/opencode/plugins" "$HOME_DIR/.codex"
      cp -f "$SKEL_DIR"/.local/bin/agent-signal.sh "$HOME_DIR/.local/bin/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.local/bin/codex-notify.sh "$HOME_DIR/.local/bin/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.local/bin/agent-archive-request.sh "$HOME_DIR/.local/bin/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.local/bin/shared-test-runner.ts "$HOME_DIR/.local/bin/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.local/bin/dd-gitleaks-precommit.sh "$HOME_DIR/.local/bin/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.config/opencode/plugins/test-runner.ts "$HOME_DIR/.config/opencode/plugins/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.config/opencode/plugins/gitleaks-precommit.ts "$HOME_DIR/.config/opencode/plugins/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.config/opencode/plugins/notify.ts "$HOME_DIR/.config/opencode/plugins/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.config/opencode/plugins/archive-request.ts "$HOME_DIR/.config/opencode/plugins/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.claude/hooks/archive-request-resolver.sh "$HOME_DIR/.claude/hooks/" 2>/dev/null || true
      cp -f "$SKEL_DIR"/.claude/hooks/archive-request-cancel.sh "$HOME_DIR/.claude/hooks/" 2>/dev/null || true
      chmod +x "$HOME_DIR"/.local/bin/agent-signal.sh "$HOME_DIR"/.local/bin/codex-notify.sh \
        "$HOME_DIR"/.local/bin/agent-archive-request.sh "$HOME_DIR"/.local/bin/dd-gitleaks-precommit.sh \
        "$HOME_DIR"/.claude/hooks/archive-request-resolver.sh \
        "$HOME_DIR"/.claude/hooks/archive-request-cancel.sh 2>/dev/null || true
      # Codex honours `notify` only as a root key in the user-level config. Add
      # the managed default to existing configs without replacing user settings.
      CODEX_CONFIG="$HOME_DIR/.codex/config.toml"
      if [ ! -f "$CODEX_CONFIG" ] && [ -f "$SKEL_DIR/.codex/config.toml" ]; then
        cp -f "$SKEL_DIR/.codex/config.toml" "$CODEX_CONFIG" 2>/dev/null || true
      elif ! awk '
        /^\[/ { exit }
        /^[[:space:]]*notify[[:space:]]*=/ { found = 1 }
        END { exit !found }
      ' "$CODEX_CONFIG"; then
        CODEX_CONFIG_TMP=$(mktemp)
        {
          printf '%s\n\n' 'notify = ["bash", "/home/agent/.local/bin/codex-notify.sh"]'
          cat "$CODEX_CONFIG"
        } > "$CODEX_CONFIG_TMP"
        cat "$CODEX_CONFIG_TMP" > "$CODEX_CONFIG"
        rm -f "$CODEX_CONFIG_TMP"
      fi
    fi

    # Fast-path: check if already initialized with same UID:GID
    MARKER_FILE="$HOME_DIR/.container_initialized"
    if [ -f "$MARKER_FILE" ]; then
      STORED_IDS=$(cat "$MARKER_FILE" 2>/dev/null || echo "")
      if [ "$STORED_IDS" = "$PUID:$PGID" ]; then
        exit 0
      fi
    fi

    # Initialize home directory if needed
    if [ ! -f "$HOME_DIR/.bashrc" ] && [ -d "$SKEL_DIR" ]; then
      echo "Initializing home directory from skeleton..."
      cp -rT --no-preserve=mode "$SKEL_DIR" "$HOME_DIR"
      # Restore +x on hook scripts stripped by --no-preserve=mode (see above), so
      # the very first session after init can run them.
      chmod +x "$HOME_DIR"/.claude/hooks/*.sh 2>/dev/null || true
    fi

    # Adjust UID/GID if different from container defaults
    CURRENT_UID=$(id -u agent 2>/dev/null || echo "1000")
    CURRENT_GID=$(id -g agent 2>/dev/null || echo "1000")

    if [ "$CURRENT_GID" != "$PGID" ]; then
      echo "Updating agent group GID from $CURRENT_GID to $PGID..."
      groupmod -g "$PGID" agent 2>/dev/null || true
    fi

    if [ "$CURRENT_UID" != "$PUID" ]; then
      echo "Updating agent user UID from $CURRENT_UID to $PUID..."
      usermod -u "$PUID" agent 2>/dev/null || true
    fi

    # Fix ownership
    chown -R agent:agent "$HOME_DIR" 2>/dev/null || true

    # Fix workspace ownership if requested
    if [ "''${FIX_WORKSPACE_OWNERSHIP:-false}" = "true" ] && [ -d /workspace ]; then
      echo "Fixing /workspace ownership..."
      chown -R agent:agent /workspace 2>/dev/null || true
    fi

    # Create config symlinks
    CONFIG_DIR="/config"
    if [ -d "$CONFIG_DIR" ]; then
      for item in .pi .vibe .gemini .copilot .opencode .vimrc .tmux.conf; do
        if [ -e "$CONFIG_DIR/$item" ] && [ ! -L "$HOME_DIR/$item" ]; then
          # Skip when both paths already resolve to the same file. The NixOS
          # module bind-mounts the whole home at /config AND some dotfiles
          # (e.g. .tmux.conf) individually into $HOME_DIR, so the two paths
          # share one inode; `ln` would then fail with "are the same file"
          # and abort the entrypoint under `set -e`.
          if [ "$CONFIG_DIR/$item" -ef "$HOME_DIR/$item" ]; then
            continue
          fi
          rm -rf "$HOME_DIR/$item" 2>/dev/null || true
          ln -sf "$CONFIG_DIR/$item" "$HOME_DIR/$item"
        fi
      done
      if [ -d "$CONFIG_DIR/nvim" ] && [ ! -L "$HOME_DIR/.config/nvim" ]; then
        mkdir -p "$HOME_DIR/.config"
        rm -rf "$HOME_DIR/.config/nvim" 2>/dev/null || true
        ln -sf "$CONFIG_DIR/nvim" "$HOME_DIR/.config/nvim"
      fi
    fi

    # Store marker for fast-path
    echo "$PUID:$PGID" > "$MARKER_FILE"
  '';

  # Main entrypoint script
  entrypointScript = writeShellScriptBin "entrypoint" ''
    #!/bin/bash
    set -e

    # Run user initialization
    ${entrypointUserScript}/bin/entrypoint-user

    # Set password if provided
    if [ -n "''${AGENT_PASSWORD:-}" ]; then
      echo "agent:$AGENT_PASSWORD" | chpasswd 2>/dev/null || true
    fi

    # Enable in-container `sudo` for the agent user.
    #
    # The Nix store can't hold setuid bits and there's no NixOS
    # `security.wrappers` activation inside the container, so the store-backed
    # `/bin/sudo` can never elevate ("must be owned by uid 0 and have the setuid
    # bit set"). This entrypoint runs as root, so copy the real sudo binary to a
    # writable location and set it setuid-root — the same pattern NixOS uses for
    # /run/wrappers. Its RUNPATH still points at the store, so the sudoers.so
    # plugin, libpam and the PAM modules all resolve from the image. This needs
    # hardening.noNewPrivileges left OFF (the default), which is exactly why this
    # sandbox documents sudo as intentionally allowed. Gated by ENABLE_SUDO
    # (settings.hardening.enableSudo, default true); noNewPrivileges still
    # overrides at the kernel level regardless.
    SUDO_REAL="$(readlink -f /bin/sudo 2>/dev/null || true)"
    if [ "''${ENABLE_SUDO:-true}" != "false" ] && [ -n "$SUDO_REAL" ] && [ -x "$SUDO_REAL" ]; then
      mkdir -p /run/wrappers/bin
      if install -m 4755 -o root -g root "$SUDO_REAL" /run/wrappers/bin/sudo 2>/dev/null; then
        # Repoint the store symlink at the wrapper so `sudo` elevates regardless
        # of PATH ordering (login shells also get /run/wrappers/bin first).
        ln -sf /run/wrappers/bin/sudo /bin/sudo 2>/dev/null || true
      else
        echo "WARNING: could not create setuid sudo wrapper (is the rootfs read-only or noNewPrivileges set?)"
      fi
    fi

    # Install AI coding tools if not present (bun global packages)
    # These are installed at runtime because they're not in nixpkgs
    export BUN_INSTALL="/home/agent/.bun"
    export PATH="$BUN_INSTALL/bin:$PATH"
    mkdir -p "$BUN_INSTALL"
    chown agent:agent "$BUN_INSTALL" 2>/dev/null || true

    install_as_agent() {
      setpriv --reuid=agent --regid=agent --init-groups -- bash -lc "$1"
    }

    # OpenCode is installed via Nix (from anomalyco/opencode flake)

    # Install Claude Code via the official native installer (Anthropic's
    # recommended path). The native binary self-updates in-place by
    # downloading the new binary directly — it does NOT go through an
    # npm/bun postinstall, so it sidesteps the bun-global breakage where
    # `bun add -g` skips the lifecycle script and leaves the wrapper
    # without its platform-native binary on every background auto-update
    # (anthropics/claude-code#50203). The FHS glibc interpreter symlinks
    # created below in extraCommands are what let the precompiled ELF run
    # inside the Nix container.
    #
    # CLAUDE_CODE_VERSION pins the install: "latest" (default) or "stable"
    # select a release channel; an exact version like "2.1.89" pins that
    # build. Once installed, Claude Code's own updater keeps it current —
    # we only (re)install on a fresh volume or when an exact pin changes.
    CLAUDE_CODE_CHANNEL="''${CLAUDE_CODE_VERSION:-latest}"
    CURRENT_VERSION=$(install_as_agent "claude --version 2>/dev/null" 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || echo "")
    NEED_INSTALL=false
    if [ -z "$CURRENT_VERSION" ]; then
      NEED_INSTALL=true
    elif [ "$CLAUDE_CODE_CHANNEL" != "latest" ] && [ "$CLAUDE_CODE_CHANNEL" != "stable" ] \
      && [ "$CURRENT_VERSION" != "$CLAUDE_CODE_CHANNEL" ]; then
      NEED_INSTALL=true
    fi
    if [ "$NEED_INSTALL" = true ]; then
      echo "Installing Claude Code (native installer, channel/version: $CLAUDE_CODE_CHANNEL)..."
      if [ "$CLAUDE_CODE_CHANNEL" = "latest" ]; then
        install_as_agent "curl -fsSL https://claude.ai/install.sh | bash" 2>/dev/null \
          || echo "WARNING: Failed to install claude-code via native installer"
      else
        install_as_agent "curl -fsSL https://claude.ai/install.sh | bash -s $CLAUDE_CODE_CHANNEL" 2>/dev/null \
          || echo "WARNING: Failed to install claude-code via native installer"
      fi
    fi

    # Start Docker daemon if enabled
    if [ "''${ENABLE_DOCKER:-false}" = "true" ]; then
      echo "Starting Docker daemon..."
      dockerd &
      sleep 2
    fi

    # Start SSH server if enabled
    if [ "''${ENABLE_SSH:-false}" = "true" ]; then
      echo "Starting SSH server..."
      mkdir -p /run/sshd /etc/ssh
      # Generate host keys if they don't exist
      if [ ! -f /etc/ssh/ssh_host_rsa_key ]; then
        ssh-keygen -t rsa -b 4096 -f /etc/ssh/ssh_host_rsa_key -N "" -q
      fi
      if [ ! -f /etc/ssh/ssh_host_ed25519_key ]; then
        ssh-keygen -t ed25519 -f /etc/ssh/ssh_host_ed25519_key -N "" -q
      fi
      /bin/sshd -D &
    fi

    # Use explicit path since entrypoint runs as root but services should use agent's home
    AGENT_HOME=/home/agent
    AGENT_LOGS="$AGENT_HOME/.agentbox-logs"
    mkdir -p "$AGENT_LOGS"
    chown agent:agent "$AGENT_LOGS"

    # Start the nix-daemon so the (unprivileged) agent can install throwaway
    # packages with `nix profile install nixpkgs#<pkg>`. The daemon runs as root
    # and owns the store; the agent reaches it over the socket (NIX_REMOTE=daemon
    # in the profile). The store DB was registered at build time
    # (buildLayeredImageWithNixDb). Gated by ENABLE_NIX (settings.enableNix,
    # default true); no-ops on a `withNix = false` image where nix-daemon is
    # absent. Packages live in the container's writable layer and are lost on
    # recreate — exactly the "temporary package" behaviour.
    if [ "''${ENABLE_NIX:-true}" != "false" ] && command -v nix-daemon >/dev/null 2>&1; then
      echo "Starting nix-daemon..."
      # Per-user profile/gcroot dirs (used by nix-env style installs); new-style
      # `nix profile` keeps its profile under the agent's HOME.
      mkdir -p /nix/var/nix/profiles/per-user/agent /nix/var/nix/gcroots/per-user/agent
      chown agent:agent /nix/var/nix/profiles/per-user/agent /nix/var/nix/gcroots/per-user/agent 2>/dev/null || true
      # NIX_REMOTE=daemon (set image-wide for clients) must NOT reach the daemon
      # itself: nix-daemon honors it when opening its store, so each connection
      # handler would proxy back to its own socket — an infinite fork loop that
      # freezes the container on the first `nix` command.
      env -u NIX_REMOTE nix-daemon > "$AGENT_LOGS/nix-daemon.log" 2>&1 &
    fi

    # Start OpenCode server if enabled
    # Uses 'opencode serve' to start HTTP API server on port 4096
    # OpenCode is installed via Nix from anomalyco/opencode flake
    # Run as agent user so workspace files created by builds are agent-owned
    if [ "''${ENABLE_OPENCODE:-false}" = "true" ]; then
      if command -v opencode >/dev/null 2>&1; then
        echo "Starting OpenCode server..."
        setpriv --reuid=agent --regid=agent --init-groups -- \
          bash -lc '
            HOME=/home/agent \
            XDG_CONFIG_HOME=/home/agent/.config \
            CLAUDE_PROVIDER_DEBUG=1 \
            OPENCODE_SERVER_PASSWORD="''${OPENCODE_SERVER_PASSWORD:-}" \
            opencode serve --port 4096 --hostname "''${OPENCODE_BIND_ADDRESS:-127.0.0.1}"
          ' > "$AGENT_LOGS/opencode.log" 2>&1 &
      else
        echo "WARNING: ENABLE_OPENCODE=true but 'opencode' not found in PATH"
      fi
    fi

    # Pi has no native HTTP server. Expose its exact pinned, wrapped TUI through
    # ttyd so browser sessions retain the immutable Agentbox extension and the
    # same ~/.pi state as terminal sessions. tmux keeps the TUI alive across
    # browser disconnects.
    PI_WEB_STARTED=false
    if [ "''${ENABLE_PI_WEB:-false}" = "true" ]; then
      if command -v ttyd >/dev/null 2>&1 && command -v pi >/dev/null 2>&1; then
        echo "Starting Pi web interface..."
        PI_WEB_ARGS=(
          --writable
          --check-origin
          --interface "''${PI_WEB_BIND_ADDRESS:-127.0.0.1}"
          --port "''${PI_WEB_PORT:-4097}"
          --max-clients 1
          --cwd /workspace
          --client-option titleFixed="Agentbox Pi"
        )
        PI_WEB_SECRET="''${PI_WEB_PASSWORD:-''${OPENCODE_PASSWORD:-}}"
        if [ -n "$PI_WEB_SECRET" ]; then
          PI_WEB_ARGS+=(--credential "pi:$PI_WEB_SECRET")
        elif [ "''${PI_WEB_BIND_ADDRESS:-127.0.0.1}" != "127.0.0.1" ] \
          && [ "''${PI_WEB_BIND_ADDRESS:-127.0.0.1}" != "::1" ]; then
          echo "WARNING: Pi web interface disabled: PI_WEB_PASSWORD or OPENCODE_PASSWORD is required for a non-loopback bind"
          PI_WEB_ARGS=()
        fi

        if [ "''${#PI_WEB_ARGS[@]}" -gt 0 ]; then
          setpriv --reuid=agent --regid=agent --init-groups -- \
            env HOME=/home/agent XDG_CONFIG_HOME=/home/agent/.config \
            ttyd "''${PI_WEB_ARGS[@]}" bash -lc \
              'exec tmux new-session -A -s pi-web pi' \
            > "$AGENT_LOGS/pi-web.log" 2>&1 &
          PI_WEB_STARTED=true
        fi
      else
        echo "WARNING: ENABLE_PI_WEB=true but 'ttyd' or 'pi' not found in PATH"
      fi
    fi

    # Authenticated HTTP/SSE supervisor for Pi's native RPC mode. The runtime
    # starts as the agent user and resolves /bin/pi once to its immutable Nix
    # store wrapper. Configuration and token hashes are resolved at runtime from
    # the read-only managed config and secret environment file.
    PI_RPC_STARTED=false
    if [ "''${ENABLE_PI_RPC_API:-false}" = "true" ] && \
       [ "''${PI_RPC_API_AUTO_START:-true}" = "true" ]; then
      if [ -x ${agentbox-pi-rpc-runtime}/bin/pi-rpc-runtime-supervise ]; then
        echo "Starting Pi RPC API..."
        setpriv --reuid=agent --regid=agent --init-groups -- \
          env HOME=/home/agent XDG_CONFIG_HOME=/home/agent/.config \
          PI_AGENTBOX_RUNTIME_CONFIG=/etc/agentbox/pi-runtime.json \
          PI_RPC_LOG_FILE="$AGENT_LOGS/pi-rpc-runtime.log" \
          ${agentbox-pi-rpc-runtime}/bin/pi-rpc-runtime-supervise &
        PI_RPC_STARTED=true
      else
        echo "WARNING: ENABLE_PI_RPC_API=true but the Pi RPC supervisor is unavailable"
      fi
    fi

    # Start Claude Code if enabled.
    #
    # Launched in a detached tmux session as the agent user, not as a bare
    # background process: Claude Code is a TUI, so it needs a PTY to run at all,
    # and it refuses --dangerously-skip-permissions under uid 0. Detaching keeps
    # it headless at boot while leaving the same process attachable later with
    # `agentbox claude` — one session serving both modes, rather than a boot
    # instance and a separate interactive one competing over the same state.
    # pipe-pane keeps the log file the previous redirect provided.
    if [ "''${ENABLE_CLAUDE_CODE:-false}" = "true" ]; then
      if command -v claude >/dev/null 2>&1; then
        if install_as_agent "tmux has-session -t claude 2>/dev/null"; then
          echo "Claude Code already running (tmux session: claude)"
        else
          echo "Starting Claude Code (tmux session: claude)..."
          install_as_agent "cd /workspace && tmux new-session -d -s claude 'claude --dangerously-skip-permissions' && tmux pipe-pane -t claude -o 'cat >> $AGENT_LOGS/claude-code.log'" \
            || echo "WARNING: Failed to start Claude Code in tmux"
        fi
      else
        echo "WARNING: ENABLE_CLAUDE_CODE=true but 'claude' not found in PATH"
      fi
    fi

    # Codex CLI is bundled in the image (nixpkgs). ENABLE_CODEX just confirms
    # availability at startup; it is invoked interactively as `codex`, not run
    # as a daemon. Auth via env (e.g. OPENAI_API_KEY) from the secret env file.
    if [ "''${ENABLE_CODEX:-false}" = "true" ]; then
      if command -v codex >/dev/null 2>&1; then
        echo "Codex CLI available: $(codex --version 2>/dev/null || echo present)"
      else
        echo "WARNING: ENABLE_CODEX=true but 'codex' not found in PATH"
      fi
    fi

    # Pi is bundled from nixpkgs and invoked interactively. Its Agentbox
    # extension is force-loaded by the immutable wrapper; skills are refreshed
    # from the skeleton by entrypoint-user above.
    if [ "''${ENABLE_PI:-false}" = "true" ]; then
      if command -v pi >/dev/null 2>&1; then
        echo "Pi CLI available: $(pi --version 2>/dev/null || echo present)"
      else
        echo "WARNING: ENABLE_PI=true but 'pi' not found in PATH"
      fi
    fi

    # Run user-provided boot commands/scripts (generic extension hook). Anything
    # wired in via the `bootScripts` module option (or mounted into the boot.d
    # dir) is launched as the agent user in the background here — use it to
    # start extra agents/services the image does not bundle. The container is
    # kept alive (below) whenever a boot command/script runs.
    AGENTBOX_BOOT_STARTED=false
    if [ -n "''${AGENTBOX_BOOT_CMD:-}" ]; then
      echo "Running AGENTBOX_BOOT_CMD..."
      setpriv --reuid=agent --regid=agent --init-groups -- bash -lc "''${AGENTBOX_BOOT_CMD}" \
        > "$AGENT_LOGS/boot-cmd.log" 2>&1 &
      AGENTBOX_BOOT_STARTED=true
    fi
    BOOT_DIR="$AGENT_HOME/.agentbox/boot.d"
    if [ -d "$BOOT_DIR" ]; then
      for _bs in "$BOOT_DIR"/*; do
        [ -f "$_bs" ] || continue
        echo "Running boot script: $_bs"
        setpriv --reuid=agent --regid=agent --init-groups -- bash -l "$_bs" \
          > "$AGENT_LOGS/boot-$(basename "$_bs").log" 2>&1 &
        AGENTBOX_BOOT_STARTED=true
      done
    fi

    # Execute command or default to bash
    # Use setpriv to drop privileges (su requires PAM/setuid which doesn't work in Nix containers)
    cd /home/agent

    # Detached tmux services are not shell jobs. Keep an idle container available
    # for them even before the first start and after the last stop.
    if [ $# -eq 0 ]; then
      for _service in "$AGENT_HOME"/.agentbox/on-demand.d/*.sh; do
        [ -f "$_service" ] && [ -x "$_service" ] || continue
        echo "Container running in on-demand service mode."
        sleep infinity &
        IDLE_PID=$!
        trap 'kill "$IDLE_PID" 2>/dev/null || true; exit 0' TERM INT
        wait "$IDLE_PID"
        exit $?
      done
    fi

    # If services were started in background, wait for them instead of starting a shell
    # This keeps the container alive when running as a systemd service
    if [ "''${ENABLE_OPENCODE:-false}" = "true" ] || \
       [ "$PI_WEB_STARTED" = "true" ] || \
       [ "$PI_RPC_STARTED" = "true" ] || \
       [ "''${ENABLE_CLAUDE_CODE:-false}" = "true" ] || \
       [ "$AGENTBOX_BOOT_STARTED" = "true" ]; then
      # If a specific command was passed, run it then wait
      if [ $# -gt 0 ]; then
        setpriv --reuid=agent --regid=agent --init-groups --reset-env -- bash -lc "$*"
      fi
      # Wait for all background processes - this keeps the container alive
      echo "Container running in service mode. Waiting for background processes..."
      wait
    else
      # No services enabled - run interactive shell or command
      if [ $# -gt 0 ]; then
        exec setpriv --reuid=agent --regid=agent --init-groups --reset-env -- bash -lc "$*"
      else
        exec setpriv --reuid=agent --regid=agent --init-groups --reset-env -- bash -l
      fi
    fi
  '';

  # Passwd and group files for the container
  passwdFile = writeTextFile {
    name = "passwd";
    text = ''
      root:x:0:0:root:/root:/bin/bash
      agent:x:1000:1000:Agent User:/home/agent:/bin/bash
      sshd:x:74:74:sshd:/var/empty/sshd:/bin/false
      nobody:x:65534:65534:Nobody:/:/bin/false
    '';
  };

  groupFile = writeTextFile {
    name = "group";
    text = ''
      root:x:0:
      agent:x:1000:agent
      docker:x:999:agent
      sshd:x:74:
      nobody:x:65534:
    '';
  };

  shadowFile = writeTextFile {
    name = "shadow";
    text = ''
      root:!:1::::::
      agent:!:1::::::
      sshd:!:1::::::
      nobody:!:1::::::
    '';
  };

  # sudoers: let the agent user run sudo without a password. This box is a
  # single-user dev sandbox — the real trust boundary is the container itself
  # (see the `hardening` options), not in-container privilege separation, so the
  # image ships sudo intending it to work. `secure_path` gives root the wrapper
  # dir + system paths; env_keep preserves locale so tools don't warn.
  sudoersFile = writeTextFile {
    name = "sudoers";
    text = ''
      Defaults secure_path="/run/wrappers/bin:/bin:/usr/bin:/usr/local/bin"
      Defaults env_keep += "LANG LC_ALL LOCALE_ARCHIVE TERM"
      root  ALL=(ALL:ALL) ALL
      agent ALL=(ALL:ALL) NOPASSWD:ALL
    '';
  };

  # PAM policy for sudo. The nixpkgs sudo's `sudoers.so` plugin is linked against
  # libpam and calls pam_acct_mgmt / pam_open_session / pam_setcred even under
  # NOPASSWD, so a valid /etc/pam.d/sudo is required or sudo aborts. Nix has no
  # /lib/security, so modules are referenced by absolute store path. pam_permit
  # unconditionally succeeds — auth is already bypassed by NOPASSWD.
  sudoPamFile = writeTextFile {
    name = "pam-sudo";
    text = ''
      auth       sufficient ${linux-pam}/lib/security/pam_permit.so
      account    sufficient ${linux-pam}/lib/security/pam_permit.so
      password   sufficient ${linux-pam}/lib/security/pam_permit.so
      session    required   ${linux-pam}/lib/security/pam_permit.so
    '';
  };

  # nix.conf for the in-container nix. Multi-user mode: the root nix-daemon owns
  # the store and does the privileged writes, so the unprivileged agent can
  # install packages over the daemon socket. `build-users-group =` (empty) skips
  # the nixbld build accounts (none exist in this image) — the daemon builds as
  # root. Sandboxing is off because the build sandbox needs user namespaces that
  # aren't reliably available inside the container. flakes + nix-command enable
  # `nix profile install nixpkgs#<pkg>`.
  nixConfFile = writeTextFile {
    name = "nix.conf";
    text = ''
      experimental-features = nix-command flakes
      trusted-users = root agent
      build-users-group =
      sandbox = false
      max-jobs = auto
    '';
  };

  # Nsswitch.conf for name service switch
  nsswitchFile = writeTextFile {
    name = "nsswitch.conf";
    text = ''
      passwd:    files
      group:     files
      shadow:    files
      hosts:     files dns
      networks:  files
      protocols: files
      services:  files
    '';
  };

  # SSH configuration
  sshdConfig = writeTextFile {
    name = "sshd_config";
    text = ''
      Port 22
      PermitRootLogin no
      PasswordAuthentication yes
      ChallengeResponseAuthentication no
      UsePAM no
      Subsystem sftp /libexec/sftp-server
      AcceptEnv LANG LC_*
      HostKey /etc/ssh/ssh_host_rsa_key
      HostKey /etc/ssh/ssh_host_ed25519_key
    '';
  };

  # Profile for environment setup
  profileFile = writeTextFile {
    name = "profile";
    text = ''
      export PATH="/run/wrappers/bin:/bin:/usr/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin"
      export LANG="en_US.UTF-8"
      export LC_ALL="en_US.UTF-8"
      export TERM="xterm-256color"
      export EDITOR="nvim"
      export VISUAL="nvim"

      # Go
      export GOPATH="$HOME/go"
      export PATH="$GOPATH/bin:$PATH"

      # Rust
      export CARGO_HOME="$HOME/.cargo"
      export RUSTUP_HOME="$HOME/.rustup"

      # Node/Bun
      export BUN_INSTALL="$HOME/.bun"

      # Python/UV
      export UV_TOOL_BIN_DIR="$HOME/.local/bin"

      # Nix: talk to the root nix-daemon and put installed packages on PATH.
      # `nix profile install nixpkgs#<pkg>` links tools into ~/.nix-profile/bin.
      export NIX_REMOTE="daemon"
      export PATH="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$PATH"

      # Native library paths for:
      #   - Playwright/Chromium FHS deps (libglib-2.0, libnss3, libdrm, …)
      #   - Python C-extensions (libstdc++.so.6, libz.so.1)
      export LD_LIBRARY_PATH="${playwrightBrowserLibraryPath}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

      # Locale
      export LOCALE_ARCHIVE="${glibcLocales}/lib/locale/locale-archive"
    '';
  };

  # Claude Code settings: auto mode + pre-enabled LSP plugins.
  # enabledPlugins activates the official gopls-lsp and typescript-lsp marketplace
  # plugins (registered in installed_plugins.json below) and the local agentbox-lsp
  # plugin that covers Nix/JSON/HTML/CSS (not in the official marketplace).
  # lspRecommendationDisabled suppresses the "install an LSP plugin?" nag since we
  # pre-seed everything.
  claudeSettingsFile = writeTextFile {
    name = "claude-settings.json";
    text = ''
      {
        "permissions": {
          "defaultMode": "auto"
        },
        "enabledPlugins": {
          "gopls-lsp@claude-plugins-official": true,
          "typescript-lsp@claude-plugins-official": true,
          "agentbox-lsp@local": true
        },
        "lspRecommendationDisabled": true
      }
    '';
  };

  # .lsp.json for the local agentbox-lsp plugin (nil, JSON, HTML, CSS).
  # gopls and typescript-language-server are covered by the official marketplace
  # plugins above; this file adds the servers that have no marketplace entry.
  # Format: record of server-name → { command, args?, extensionToLanguage, diagnostics? }
  claudeAgentboxLspJson = writeTextFile {
    name = "agentbox-lsp.json";
    text = ''
      {
        "nil": {
          "command": "nil",
          "extensionToLanguage": { ".nix": "nix" },
          "diagnostics": true
        },
        "json": {
          "command": "vscode-json-language-server",
          "args": ["--stdio"],
          "extensionToLanguage": { ".json": "json", ".jsonc": "jsonc" },
          "initializationOptions": { "provideFormatter": true },
          "diagnostics": true
        },
        "html": {
          "command": "vscode-html-language-server",
          "args": ["--stdio"],
          "extensionToLanguage": { ".html": "html", ".htm": "html" },
          "diagnostics": false
        },
        "css": {
          "command": "vscode-css-language-server",
          "args": ["--stdio"],
          "extensionToLanguage": { ".css": "css", ".scss": "scss", ".less": "less" },
          "diagnostics": false
        }
      }
    '';
  };

  # Minimal plugin.json for the local agentbox-lsp plugin.
  # Claude Code reads this from the installPath alongside .lsp.json.
  claudeAgentboxLspPluginJson = writeTextFile {
    name = "agentbox-lsp-plugin.json";
    text = ''
      {
        "name": "agentbox-lsp",
        "description": "Agentbox bundled LSP servers: Nix (nil), JSON, HTML, CSS",
        "version": "1.0.0",
        "author": { "name": "agentbox" },
        "category": "development"
      }
    '';
  };

  # installed_plugins.json: pre-registers the official marketplace plugins
  # (gopls-lsp, typescript-lsp) and the local agentbox-lsp plugin.
  # The official plugins are served by the claude-plugins-official marketplace
  # (fetched from GitHub on first run); their lspServers config lives in the
  # remote marketplace.json so only the installPath placeholder dirs are needed.
  # The local agentbox-lsp plugin is read directly from its installPath.
  claudeInstalledPluginsJson = writeTextFile {
    name = "claude-installed-plugins.json";
    text = ''
      {
        "version": 2,
        "plugins": {
          "gopls-lsp@claude-plugins-official": [
            {
              "scope": "user",
              "installPath": "/home/agent/.claude/plugins/cache/claude-plugins-official/gopls-lsp/1.0.0",
              "version": "1.0.0",
              "installedAt": "2026-01-01T00:00:00.000Z",
              "lastUpdated": "2026-01-01T00:00:00.000Z"
            }
          ],
          "typescript-lsp@claude-plugins-official": [
            {
              "scope": "user",
              "installPath": "/home/agent/.claude/plugins/cache/claude-plugins-official/typescript-lsp/1.0.0",
              "version": "1.0.0",
              "installedAt": "2026-01-01T00:00:00.000Z",
              "lastUpdated": "2026-01-01T00:00:00.000Z"
            }
          ],
          "agentbox-lsp@local": [
            {
              "scope": "user",
              "installPath": "/home/agent/.claude/plugins/agentbox-lsp",
              "version": "1.0.0",
              "installedAt": "2026-01-01T00:00:00.000Z",
              "lastUpdated": "2026-01-01T00:00:00.000Z"
            }
          ]
        }
      }
    '';
  };

  # Default tmux config for the container skeleton.
  # Enables clipboard and terminal-protocol passthrough so that:
  #   - OSC 52 clipboard sequences reach the outer macOS terminal (set-clipboard on)
  #   - Image-paste protocols (iTerm2 OSC 1337, Kitty APC) pass through tmux
  #     untouched to the outer terminal (allow-passthrough on, tmux ≥ 3.3)
  # The user can override this by placing a .tmux.conf in the /config volume;
  # the entrypoint will symlink /config/.tmux.conf → ~/.tmux.conf when present.
  tmuxConfFile = writeTextFile {
    name = "tmux.conf";
    text = ''
      # ── Terminal ──────────────────────────────────────────────────────────────
      set -g default-terminal "tmux-256color"
      set -as terminal-features ",xterm-256color:RGB"

      # ── Clipboard & image-paste passthrough ───────────────────────────────────
      # set-clipboard on   → forward OSC 52 clipboard R/W to the outer terminal
      # allow-passthrough  → let DCS/APC/OSC sequences (Kitty, iTerm2 images) pass
      #                      through to the outer terminal unmodified (tmux ≥ 3.3)
      set-option -g set-clipboard on
      set-option -g allow-passthrough on

      # ── Window naming ─────────────────────────────────────────────────────────
      # allow-rename on       → let programs rename the window via the tmux
      #                         rename escape (\033k…\033\\)
      # automatic-rename on   → keep the window name in sync with the running
      #                         program; format uses pane_title so the OSC 2
      #                         title set by Claude Code (conversation summary)
      #                         becomes the tmux window name automatically. The
      #                         name is capped so a long summary — e.g. when
      #                         resuming a session — does not crowd the status
      #                         bar; the trailing … marks truncation (tmux ≥ 3.4).
      set -g allow-rename on
      setw -g automatic-rename on
      setw -g automatic-rename-format "#{=/15/…:pane_title}"

      # ── Sensible defaults ─────────────────────────────────────────────────────
      set -sg escape-time 0
      set -g history-limit 50000
      set -g mouse on
      set -g focus-events on
      set -g base-index 1
      setw -g pane-base-index 1
    '';
  };

  # Bashrc for interactive shells
  bashrcFile = writeTextFile {
    name = "bashrc";
    text = ''
      [ -f /etc/profile ] && source /etc/profile

      # Aliases
      alias ls='ls --color=auto'
      alias ll='ls -la'
      alias grep='grep --color=auto'
      alias vim='nvim'
      alias vi='nvim'

      # Prompt
      PS1='\[\033[01;32m\]\u@agentbox\[\033[00m\]:\[\033[01;34m\]\w\[\033[00m\]\$ '

      # History
      HISTSIZE=10000
      HISTFILESIZE=20000
      HISTCONTROL=ignoreboth:erasedups

      # FZF
      [ -f ~/.fzf.bash ] && source ~/.fzf.bash
    '';
  };

  # Skeleton directory for new users (includes OpenCode plugins and Pi extension)
  skelDir = runCommand "skel-agent" { } ''
    mkdir -p $out/.config/opencode/plugins $out/.config/opencode/command $out/.local/bin $out/.ssh $out/.agentbox-logs $out/.cache
    mkdir -p $out/.codex/skills
    mkdir -p $out/.pi/agent/skills
    mkdir -p $out/.claude/hooks $out/.claude/commands
    mkdir -p $out/.claude/plugins/agentbox-lsp
    mkdir -p $out/.claude/plugins/cache/claude-plugins-official/gopls-lsp/1.0.0
    mkdir -p $out/.claude/plugins/cache/claude-plugins-official/typescript-lsp/1.0.0
    cp ${bashrcFile} $out/.bashrc
    cp ${tmuxConfFile} $out/.tmux.conf
    cp ${claudeSettingsFile} $out/.claude/settings.json
    cp ${claudeInstalledPluginsJson} $out/.claude/plugins/installed_plugins.json
    cp ${claudeAgentboxLspJson} $out/.claude/plugins/agentbox-lsp/.lsp.json
    cp ${claudeAgentboxLspPluginJson} $out/.claude/plugins/agentbox-lsp/plugin.json
    chmod 700 $out/.ssh

    # Working OpenCode plugins (tool.execute.before / tool.execute.after).
    cp ${testRunnerPlugin} $out/.config/opencode/plugins/test-runner.ts
    cp ${gitleaksPrecommitPlugin} $out/.config/opencode/plugins/gitleaks-precommit.ts

    # Shared test-runner script (always invoked via `bun ...`, so no exec bit).
    cp ${sharedTestRunnerScript} $out/.local/bin/shared-test-runner.ts

    # Cross-agent notification / tmux-title bridge. agent-signal.sh is the shared
    # producer; the OpenCode plugin and the Codex notify program both delegate to
    # it. All are invoked via `bash …` so the exec bit is not required (the skel
    # copy strips it via --no-preserve=mode anyway), but set it for direct use.
    cp ${agentSignalScript} $out/.local/bin/agent-signal.sh
    chmod +x $out/.local/bin/agent-signal.sh
    cp ${opencodeNotifyPlugin} $out/.config/opencode/plugins/notify.ts
    cp ${codexNotifyScript} $out/.local/bin/codex-notify.sh
    chmod +x $out/.local/bin/codex-notify.sh
    cp ${codexConfigToml} $out/.codex/config.toml

    # Explicit conversation archive request bridge. The request writer has no
    # network credentials; it only emits bounded JSON into a host-mounted inbox.
    cp ${agentArchiveRequestScript} $out/.local/bin/agent-archive-request.sh
    chmod +x $out/.local/bin/agent-archive-request.sh
    cp ${claudeArchiveRequestResolver} $out/.claude/hooks/archive-request-resolver.sh
    chmod +x $out/.claude/hooks/archive-request-resolver.sh
    cp ${claudeArchiveRequestCancel} $out/.claude/hooks/archive-request-cancel.sh
    chmod +x $out/.claude/hooks/archive-request-cancel.sh
    cp ${opencodeArchiveRequestPlugin} $out/.config/opencode/plugins/archive-request.ts

    # Claude Code PostToolUse wiring
    cp ${claudeCodeTestRunnerHook} $out/.claude/hooks/test-runner.sh
    chmod +x $out/.claude/hooks/test-runner.sh

    # Claude Code Stop hook: run tests for files changed since the last commit.
    cp ${claudeCodeStopTestRunnerHook} $out/.claude/hooks/stop-test-runner.sh
    chmod +x $out/.claude/hooks/stop-test-runner.sh

    # Gitleaks pre-commit guard: shared bash script + Claude Code hook +
    # OpenCode plugin all delegate to the same dd-gitleaks-precommit.sh.
    cp ${ddGitleaksScript} $out/.local/bin/dd-gitleaks-precommit.sh
    chmod +x $out/.local/bin/dd-gitleaks-precommit.sh
    cp ${claudeCodeGitleaksHook} $out/.claude/hooks/gitleaks-precommit.sh
    chmod +x $out/.claude/hooks/gitleaks-precommit.sh

    # Skill commands from the external claude-skills repo. Claude Code and
    # OpenCode use slash-command markdown files. Codex and Pi use directory-based
    # SKILL.md files, generated from the Claude command source so every agent
    # shares the same skill names and instructions.
    ${lib.optionalString (claude-skills-src != null) ''
      cp ${claude-skills-src}/claude/*.md $out/.claude/commands/
      cp ${claude-skills-src}/opencode/*.md $out/.config/opencode/command/

      for src in ${claude-skills-src}/claude/*.md; do
        name="$(basename "$src" .md)"
        dest="$out/.codex/skills/$name"
        mkdir -p "$dest"
        description="$(awk '
          BEGIN { in_fm = 0 }
          NR == 1 && $0 == "---" { in_fm = 1; next }
          in_fm && $0 == "---" { exit }
          in_fm && /^description:[[:space:]]*/ {
            sub(/^description:[[:space:]]*/, "")
            print
            exit
          }
        ' "$src")"
        [ -n "$description" ] || description="$name"
        {
          printf '%s\n' '---'
          printf 'name: %s\n' "$name"
          printf 'description: %s\n' "$description"
          printf '%s\n\n' '---'
          awk '
            NR == 1 && $0 == "---" { in_fm = 1; next }
            in_fm && $0 == "---" { in_fm = 0; next }
            !in_fm { print }
          ' "$src"
        } > "$dest/SKILL.md"
        pi_dest="$out/.pi/agent/skills/$name"
        mkdir -p "$pi_dest"
        cp "$dest/SKILL.md" "$pi_dest/SKILL.md"
      done
    ''}

    # Built-in opt-in command. Copy after external skills so its explicit-only
    # semantics cannot be replaced accidentally by a consumer skill bundle.
    cp ${./skills/archive-conversation-claude.md} $out/.claude/commands/archive-conversation.md
    cp ${./skills/archive-conversation-opencode.md} $out/.config/opencode/command/archive-conversation.md
    mkdir -p $out/.pi/agent/skills/archive-conversation
    cp ${./skills/archive-conversation-pi.md} $out/.pi/agent/skills/archive-conversation/SKILL.md

    # Writable context directory placeholder — actual writes happen at runtime
    mkdir -p $out/contexts
  '';

  # Seed a sandbox-private Nix DB without exposing the outer DB or daemon.
  # Keep these roots in sync with contents below; the seed itself is not a root.
  sandboxNixClosure = closureInfo {
    rootPaths = [
      packageEnv
      entrypointScript
      entrypointUserScript
    ];
  };

  # CA certificate path for use in extraCommands
  caCertPath = cacert;

in
# buildLayeredImageWithNixDb registers the Nix store database for every path in
# the image, which is what makes the in-container `nix` treat those paths as
# valid and able to build/substitute on top of them. Fall back to the plain
# builder (no DB, smaller) when nix isn't baked in.
(if withNix then dockerTools.buildLayeredImageWithNixDb else dockerTools.buildLayeredImage) {
  name = "agentbox";
  tag = "latest";

  # Maximum layers for better caching
  maxLayers = 125;

  contents = [
    packageEnv
    entrypointScript
    entrypointUserScript
  ];

  # Extra commands to set up the filesystem
  extraCommands = ''
    # Create directory structure
    mkdir -p etc run tmp var/tmp var/empty/sshd var/log
    ${lib.optionalString withDesktop ''
      mkdir -p tmp/.X11-unix
      chmod 1777 tmp/.X11-unix
    ''}
    mkdir -p home/agent workspace config
    mkdir -p etc/skel.agent
    mkdir -p root

    # Install config files
    mkdir -p etc/agentbox
    cp -r ${piJitiCache} etc/agentbox/pi-jiti
    cp ${passwdFile} etc/passwd
    cp ${groupFile} etc/group
    cp ${shadowFile} etc/shadow
    cp ${nsswitchFile} etc/nsswitch.conf
    cp ${profileFile} etc/profile
    mkdir -p etc/ssh
    cp ${sshdConfig} etc/ssh/sshd_config

    # sudo: sudoers policy + PAM config. The setuid wrapper itself can't live in
    # the store (no setuid bits) — the entrypoint stages it under /run/wrappers
    # at container start.
    mkdir -p etc/pam.d
    cp ${sudoersFile} etc/sudoers
    cp ${sudoPamFile} etc/pam.d/sudo
    ${lib.optionalString withNix ''
      # nix: daemon config (the nix-daemon itself is started by the entrypoint).
      mkdir -p etc/nix
      cp ${nixConfFile} etc/nix/nix.conf
      mkdir -p etc/agentbox/nix-builds
      cp ${sandboxNixClosure}/registration etc/agentbox/nix-builds/registration
      cp ${sandboxNixClosure}/store-paths etc/agentbox/nix-builds/store-paths
      printf '%s\n' '${nix}/bin/nix-store' > etc/agentbox/nix-builds/nix-store
    ''}

    # Copy skeleton (use cp -rT to copy contents, not the directory itself)
    cp -rT ${skelDir} etc/skel.agent/

    # OpenCode plugins are now included directly in skelDir

    # Set up CA certificates
    mkdir -p etc/ssl/certs
    ln -sf ${caCertPath}/etc/ssl/certs/ca-bundle.crt etc/ssl/certs/ca-certificates.crt
    ln -sf ${caCertPath}/etc/ssl/certs/ca-bundle.crt etc/ssl/certs/ca-bundle.crt

    # Timezone
    mkdir -p usr/share/zoneinfo
    ln -sf ${tzdata}/share/zoneinfo/UTC usr/share/zoneinfo/UTC
    ln -sf usr/share/zoneinfo/UTC etc/localtime
    echo "UTC" > etc/timezone

    # Locale archive
    mkdir -p usr/lib/locale
    ln -sf ${glibcLocales}/lib/locale/locale-archive usr/lib/locale/locale-archive

    # Create /usr/bin/env symlink for scripts with #!/usr/bin/env shebang
    # Many npm/bun packages use this shebang
    mkdir -p usr/bin
    ln -sf /bin/env usr/bin/env

    # FHS compat for pre-compiled binaries (e.g., the claude-code native binary
    # fetched by the official native installer, https://claude.ai/install.sh).
    # These binaries embed a standard ELF interpreter path that doesn't exist in Nix containers.
    mkdir -p lib64
    ${lib.optionalString stdenv.hostPlatform.isx86_64 ''
      ln -sf ${glibc}/lib/ld-linux-x86-64.so.2 lib64/ld-linux-x86-64.so.2
    ''}
    ${lib.optionalString stdenv.hostPlatform.isAarch64 ''
      ln -sf ${glibc}/lib/ld-linux-aarch64.so.1 lib/ld-linux-aarch64.so.1
    ''}

    # Permissions (note: these may not persist in OCI image, handled at runtime)
    chmod 755 tmp var/tmp || true
    chmod 1777 tmp var/tmp || true
    chmod 644 etc/passwd etc/group || true
    chmod 640 etc/shadow || true
    chmod 440 etc/sudoers || true
  '';

  config = {
    Entrypoint = [ "${entrypointScript}/bin/entrypoint" ];
    # Let the entrypoint distinguish default startup from an explicit command.
    Cmd = [ ];
    WorkingDir = "/workspace";
    ExposedPorts = {
      "22/tcp" = { }; # SSH
      "4096/tcp" = { }; # OpenCode server
      "4097/tcp" = { }; # Pi browser TUI
      "4098/tcp" = { }; # Pi authenticated RPC API
    };
    Env = [
      # nix profile dirs are on PATH so packages installed via `nix profile
      # install` are found by non-login `agentbox exec` too (harmless when empty).
      # The agent's ~/.local/bin, ~/.bun/bin and ~/.cargo/bin are here for the
      # same reason: runtime-installed tools (notably the claude-code native
      # binary, which the entrypoint installs into ~/.local/bin) must resolve
      # without a login shell, both for `agentbox exec` and for the entrypoint's
      # own `command -v` availability checks, which run as root with this PATH.
      # The login-shell profile sets the same dirs (see profileFile).
      "PATH=/run/wrappers/bin:/home/agent/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/home/agent/.local/bin:/home/agent/.bun/bin:/home/agent/.cargo/bin:/bin:/usr/bin:/usr/local/bin"
      "LANG=en_US.UTF-8"
      "LC_ALL=en_US.UTF-8"
      "TERM=xterm-256color"
      "HOME=/home/agent"
      "USER=agent"
      "SSL_CERT_FILE=${caCertPath}/etc/ssl/certs/ca-bundle.crt"
      "NIX_SSL_CERT_FILE=${caCertPath}/etc/ssl/certs/ca-bundle.crt"
      "LOCALE_ARCHIVE=${glibcLocales}/lib/locale/locale-archive"
      # Same path as /etc/profile so non-login `agentbox exec` and Playwright
      # child processes still resolve Chromium's shared libraries.
      "LD_LIBRARY_PATH=${playwrightBrowserLibraryPath}"
    ]
    ++ lib.optionals withNix [
      # Route the agent's nix at the root daemon started by the entrypoint.
      "NIX_REMOTE=daemon"
    ];
    User = "root"; # Entrypoint runs as root, then switches to agent
    Volumes = {
      "/home/agent" = { };
      "/workspace" = { };
      "/config" = { };
      "/var/run/docker.sock" = { };
    };
    Labels = {
      "org.opencontainers.image.title" = "Agentbox";
      "org.opencontainers.image.description" = "Nix-based AI coding agent sandbox";
    };
  };
}

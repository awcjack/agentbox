# The agentbox package set, factored out of flake.nix so it can be consumed two
# ways from the same definition:
#   - `packages.<system>.*`     — `nix build .#agentboxImage`
#   - `overlays.default`        — `pkgs.agentbox`, `pkgs.agentboxImage`, … in a
#                                 NixOS / nix-darwin config, which is what the
#                                 modules default to.
#
# The bundled agents come from the package arguments via callPackage. Any
# further agents are intentionally NOT wired in — they stay `null`; add them at
# the call site with `.override` (see README.md → "Advanced").
{
  pkgs,
  opencode ? pkgs.opencode,
  pi-coding-agent ? pkgs.pi-coding-agent,
}:

let
  isLinux = pkgs.stdenv.hostPlatform.isLinux;

  # Pre-configured neovim baked into the image; also exposed on its own.
  agentbox-neovim = pkgs.callPackage ./neovim.nix { };
  agent-browser = if isLinux then pkgs.callPackage ./agent-browser.nix { } else null;
  agentbox-browser = if isLinux then pkgs.callPackage ./browser.nix { } else null;
  agentbox-browser-seccomp = pkgs.callPackage ./browser-seccomp.nix { };
  agentbox-browser-rpc-seccomp = pkgs.callPackage ./browser-rpc-seccomp.nix { };
  pi-post = pkgs.callPackage ./pi-post.nix { };
  pi-cursor = pkgs.callPackage ./pi-cursor.nix { };
  pi-agentsmd = pkgs.callPackage ./pi-agentsmd.nix { };
  pi-agentbox-mcp-runtime = pkgs.callPackage ./runtime { };
  agentbox-pi-goal-runtime = pkgs.callPackage ./goal-runtime { };
  agentbox-pi-rpc-runtime = pkgs.callPackage ./rpc-runtime { inherit pi-coding-agent; };
in
{
  # Host-side CLI that drives the container (status / shell / logs / …).
  agentbox = pkgs.callPackage ./package.nix { };

  agentbox-desktop = if isLinux then pkgs.callPackage ./desktop.nix { } else null;

  agentboxNetworkImage = if isLinux then import ./network-image.nix { inherit pkgs; } else null;

  network-policy-test =
    pkgs.runCommand "agentbox-network-policy-test"
      {
        nativeBuildInputs = [ pkgs.python3 ];
      }
      ''
        python3 ${./tests/network-policy.py} ${./scripts/network-policy.py} ${./scripts/network-host.py}
        touch $out
      '';

  inherit
    agent-browser
    agentbox-browser
    agentbox-browser-seccomp
    agentbox-browser-rpc-seccomp
    agentbox-neovim
    agentbox-pi-goal-runtime
    agentbox-pi-rpc-runtime
    pi-agentbox-mcp-runtime
    pi-agentsmd
    pi-coding-agent
    pi-post
    pi-cursor
    ;

  browser-seccomp-test =
    pkgs.runCommand "agentbox-browser-seccomp-test" { nativeBuildInputs = [ pkgs.python3 ]; }
      ''
        python3 ${./tests/browser-seccomp.py} \
          ${./security/seccomp/vendor/moby-default-v0.2.3.json} ${agentbox-browser-seccomp}
        python3 ${./tests/browser-rpc-seccomp.py} \
          ${agentbox-browser-seccomp} ${agentbox-browser-rpc-seccomp} ${./tests/browser-seccomp.py}
        touch $out
      '';

  pi-codex-wrapper-test = import ./tests/pi-codex-wrapper.nix { inherit pkgs; };

  pi-goal-extension-test =
    let
      testSource = pkgs.runCommand "pi-goal-test-source" { } ''
        mkdir -p $out/tests $out/extensions
        cp ${./tests/pi-goal.mjs} $out/tests/pi-goal.mjs
        cp ${./rpc-runtime/defaults-store.mjs} $out/extensions/defaults-store.mjs
        cp ${./rpc-runtime/defaults-channel.mjs} $out/extensions/defaults-channel.mjs
        cp ${./extensions/path-policy.ts} $out/extensions/path-policy.ts
        cp ${./extensions/pi-policy.ts} $out/extensions/pi-policy.ts
        cp ${./extensions/pi-approval.ts} $out/extensions/pi-approval.ts
      '';
    in
    pkgs.runCommand "pi-goal-extension-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1
      node --experimental-strip-types ${testSource}/tests/pi-goal.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo \
        ${agentbox-pi-goal-runtime}/lib/agentbox-pi-goal-runtime
      touch $out
    '';

  pi-codex-accounts-test =
    let
      testSource = pkgs.runCommand "pi-codex-accounts-test-source" { } ''
        mkdir -p $out/tests $out/extensions
        mkdir -p $out/rpc-runtime
        cp ${./rpc-runtime/public-catalog.mjs} $out/rpc-runtime/public-catalog.mjs
        cp ${./rpc-runtime/codex-auth.mjs} $out/rpc-runtime/codex-auth.mjs
        cp ${./tests/pi-openai-catalog-refresh.mjs} $out/tests/pi-openai-catalog-refresh.mjs
        cp ${./tests/pi-codex-accounts.mjs} $out/tests/pi-codex-accounts.mjs
        cp ${./tests/pi-compaction.mjs} $out/tests/pi-compaction.mjs
        cp ${./tests/pi-codex-restore.mjs} $out/tests/pi-codex-restore.mjs
        cp ${./tests/pi-gpt-6.1-sol.mjs} $out/tests/pi-gpt-6.1-sol.mjs
        cp ${./tests/pi-openai-fast.mjs} $out/tests/pi-openai-fast.mjs
        cp ${./extensions/pi-openai-fast.ts} $out/extensions/pi-openai-fast.ts
        cp ${./extensions/pi-codex-accounts.ts} $out/extensions/pi-codex-accounts.ts
        cp ${./extensions/rpc-codex-auth.ts} $out/extensions/rpc-codex-auth.ts
        cp ${./extensions/model-policy.ts} $out/extensions/model-policy.ts
      '';
    in
    pkgs.runCommand "pi-codex-accounts-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1
      node ${testSource}/tests/pi-openai-catalog-refresh.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      node ${testSource}/tests/pi-compaction.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      node ${testSource}/tests/pi-codex-accounts.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      node ${testSource}/tests/pi-gpt-6.1-sol.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      node --experimental-strip-types ${testSource}/tests/pi-openai-fast.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      node ${testSource}/tests/pi-codex-restore.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      touch $out
    '';

  # The OCI image. Linux-only (docker images are Linux). Codex is auto-filled
  # from nixpkgs; OpenCode and Pi are supplied above so they can be pinned
  # independently. Any further agents stay null.
  agentboxImage =
    if isLinux then
      pkgs.callPackage ./image.nix {
        inherit
          agent-browser
          agentbox-browser
          agentbox-neovim
          agentbox-pi-goal-runtime
          agentbox-pi-rpc-runtime
          opencode
          pi-agentbox-mcp-runtime
          pi-agentsmd
          pi-coding-agent
          pi-post
          pi-cursor
          ;
        # The extra-agent args default to null inside image.nix; override here
        # to bake one in.
      }
    else
      null;

  agent-archive-request-test =
    pkgs.runCommand "agent-archive-request-test"
      {
        nativeBuildInputs = [
          pkgs.bash
          pkgs.coreutils
          pkgs.findutils
          pkgs.jq
          pkgs.util-linux
        ];
      }
      ''
        bash ${./tests/agent-archive-request.sh} ${./scripts/agent-archive-request.sh}
        touch $out
      '';

  pi-bulk-extension-test =
    let
      testSource = pkgs.runCommand "pi-bulk-extension-test-source" { } ''
        mkdir -p $out/tests $out/extensions
        cp ${./tests/pi-bulk.mjs} $out/tests/pi-bulk.mjs
        cp ${./rpc-runtime/defaults-store.mjs} $out/extensions/defaults-store.mjs
        cp ${./rpc-runtime/defaults-channel.mjs} $out/extensions/defaults-channel.mjs
        cp ${./extensions/pi-bulk.ts} $out/extensions/pi-bulk.ts
        cp ${./extensions/pi-policy.ts} $out/extensions/pi-policy.ts
        cp ${./extensions/pi-approval.ts} $out/extensions/pi-approval.ts
        cp ${./extensions/path-policy.ts} $out/extensions/path-policy.ts
      '';
    in
    pkgs.runCommand "pi-bulk-extension-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1
      node --experimental-strip-types ${testSource}/tests/pi-bulk.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      touch $out
    '';

  pi-agentbox-extension-test =
    let
      testSource = pkgs.runCommand "pi-agentbox-extension-test-source" { } ''
        mkdir -p $out/tests $out/extensions
        cp ${./tests/pi-agentbox.ts} $out/tests/pi-agentbox.ts
        cp ${./extensions/pi-bulk.ts} $out/extensions/pi-bulk.ts
        cp ${./tests/pi-execution-target.ts} $out/tests/pi-execution-target.ts
        cp ${./extensions/execution-target.ts} $out/extensions/execution-target.ts
        cp ${./extensions/path-policy.ts} $out/extensions/path-policy.ts
        cp ${./extensions/pi-agentbox.ts} $out/extensions/pi-agentbox.ts
        cp ${./extensions/lsp-client.ts} $out/extensions/lsp-client.ts
      '';
    in
    pkgs.runCommand "pi-agentbox-extension-test"
      {
        nativeBuildInputs = [
          pkgs.nodejs_22
          pkgs.git
        ];
      }
      ''
        export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1
        node --experimental-strip-types ${testSource}/tests/pi-execution-target.ts \
          ${pi-coding-agent}/lib/node_modules/pi-monorepo
        node --experimental-strip-types ${testSource}/tests/pi-agentbox.ts
        touch $out
      '';

  pi-browser-extension-test =
    let
      testSource = pkgs.runCommand "pi-browser-extension-test-source" { } ''
        mkdir -p $out/tests $out/extensions
        cp ${./tests/pi-browser.ts} $out/tests/pi-browser.ts
        cp ${./tests/browser-decisions.ts} $out/tests/browser-decisions.ts
        cp ${./tests/browser-smoke-helpers.ts} $out/tests/browser-smoke-helpers.ts
        cp ${./tests/pi-browser-loader.mjs} $out/tests/pi-browser-loader.mjs
        cp ${./extensions/pi-browser.ts} $out/extensions/pi-browser.ts
        cp ${./extensions/browser-decisions.ts} $out/extensions/browser-decisions.ts
        cp ${./extensions/browser-recording.mjs} $out/extensions/browser-recording.mjs
        cp ${./rpc-runtime/browser-channel.mjs} $out/extensions/browser-channel.mjs
      '';
    in
    pkgs.runCommand "pi-browser-extension-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1
      export PI_BROWSER_FLOCK=${if isLinux then "${pkgs.util-linux}/bin/flock" else "/bin/flock"}
      node --experimental-strip-types ${testSource}/tests/pi-browser.ts
      node --experimental-strip-types ${testSource}/tests/browser-decisions.ts
      node ${testSource}/tests/pi-browser-loader.mjs ${pi-coding-agent}/lib/node_modules/pi-monorepo
      touch $out
    '';

  # Offline wire/config contract against the actual pinned native CLI; no Chrome.
  pi-browser-native-test =
    if isLinux then
      pkgs.runCommand "pi-browser-native-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
        mkdir -p tests extensions
        cp ${./tests/pi-browser-native.ts} tests/pi-browser-native.ts
        cp ${./extensions/pi-browser.ts} extensions/pi-browser.ts
        cp ${./extensions/browser-decisions.ts} extensions/browser-decisions.ts
        cp ${./extensions/browser-recording.mjs} extensions/browser-recording.mjs
        cp ${./rpc-runtime/browser-channel.mjs} extensions/browser-channel.mjs
        export HOME=$TMPDIR PI_OFFLINE=1
        node --experimental-strip-types tests/pi-browser-native.ts ${agent-browser}/bin/agent-browser
        touch $out
      ''
    else
      null;

  pi-workflow-extension-test =
    let
      testSource = pkgs.runCommand "pi-workflow-extension-test-source" { } ''
        mkdir -p $out/tests/fixtures $out/extensions
        cp ${./tests/pi-workflow.ts} $out/tests/pi-workflow.ts
        cp ${./rpc-runtime/defaults-store.mjs} $out/extensions/defaults-store.mjs
        cp ${./rpc-runtime/defaults-channel.mjs} $out/extensions/defaults-channel.mjs
        cp ${./tests/pi-approval.ts} $out/tests/pi-approval.ts
        cp ${./tests/fixtures/pi-approval-child.ts} $out/tests/fixtures/pi-approval-child.ts
        cp ${./extensions/pi-workflow.ts} $out/extensions/pi-workflow.ts
        cp ${./rpc-runtime/usage.mjs} $out/extensions/usage.mjs
        cp ${./extensions/execution-target.ts} $out/extensions/execution-target.ts
        cp ${./extensions/path-policy.ts} $out/extensions/path-policy.ts
        cp ${./extensions/pi-policy.ts} $out/extensions/pi-policy.ts
        cp ${./extensions/pi-approval.ts} $out/extensions/pi-approval.ts
      '';
    in
    pkgs.runCommand "pi-workflow-extension-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      node --experimental-strip-types ${testSource}/tests/pi-workflow.ts \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      node --experimental-strip-types ${testSource}/tests/pi-approval.ts
      touch $out
    '';

  pi-policy-extension-test =
    let
      testSource = pkgs.runCommand "pi-policy-extension-test-source" { } ''
        mkdir -p $out/tests $out/extensions
        cp ${./tests/pi-policy.ts} $out/tests/pi-policy.ts
        cp ${./rpc-runtime/defaults-store.mjs} $out/extensions/defaults-store.mjs
        cp ${./rpc-runtime/defaults-channel.mjs} $out/extensions/defaults-channel.mjs
        cp ${./extensions/path-policy.ts} $out/extensions/path-policy.ts
        cp ${./tests/pi-defaults.ts} $out/tests/pi-defaults.ts
        cp ${./tests/pi-auto-session.mjs} $out/tests/pi-auto-session.mjs
        cp ${./extensions/pi-policy.ts} $out/extensions/pi-policy.ts
        cp ${./extensions/pi-approval.ts} $out/extensions/pi-approval.ts
      '';
    in
    pkgs.runCommand "pi-policy-extension-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1
      node --experimental-strip-types ${testSource}/tests/pi-policy.ts
      node --experimental-strip-types ${testSource}/tests/pi-defaults.ts \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      node --experimental-strip-types ${testSource}/tests/pi-auto-session.mjs \
        ${pi-coding-agent}/lib/node_modules/pi-monorepo
      touch $out
    '';

  pi-lsp-client-test =
    let
      testSource = pkgs.runCommand "pi-lsp-client-test-source" { } ''
        mkdir -p $out/tests $out/extensions
        cp ${./tests/lsp-client.ts} $out/tests/lsp-client.ts
        cp ${./extensions/lsp-client.ts} $out/extensions/lsp-client.ts
      '';
    in
    pkgs.runCommand "pi-lsp-client-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      node --experimental-strip-types ${testSource}/tests/lsp-client.ts
      touch $out
    '';

  pi-mcp-runtime-test =
    let
      testSource = pkgs.runCommand "pi-mcp-runtime-test-source" { } ''
        mkdir -p $out/tests
        cp ${./runtime/pi-mcp.mjs} $out/pi-mcp.mjs
        cp ${./runtime/tests/pi-mcp.test.mjs} $out/tests/pi-mcp.test.mjs
      '';
    in
    pkgs.runCommand "pi-mcp-runtime-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      node --test ${testSource}/tests/pi-mcp.test.mjs
      touch $out
    '';

  pi-rpc-workspace-test = import ./rpc-runtime/workspace-test.nix { inherit pkgs; };

  pi-rpc-runtime-test =
    let
      testSource = pkgs.runCommand "pi-rpc-runtime-test-source" { } ''
        mkdir -p $out/test
        cp ${./rpc-runtime/runtime.mjs} $out/runtime.mjs
        cp ${./rpc-runtime/resources.mjs} $out/resources.mjs
        cp ${./rpc-runtime/usage.mjs} $out/usage.mjs
        cp ${./rpc-runtime/project-mcp.mjs} $out/project-mcp.mjs
        cp ${./rpc-runtime/main.mjs} $out/main.mjs
        cp ${./rpc-runtime/public-catalog.mjs} $out/public-catalog.mjs
        cp ${./rpc-runtime/codex-auth.mjs} $out/codex-auth.mjs
        cp ${./rpc-runtime/diagnostics.mjs} $out/diagnostics.mjs
        cp ${./rpc-runtime/sandbox.mjs} $out/sandbox.mjs
        cp ${./rpc-runtime/nix-builds.mjs} $out/nix-builds.mjs
        cp ${./rpc-runtime/browser-channel.mjs} $out/browser-channel.mjs
        cp ${./rpc-runtime/browser-evidence.mjs} $out/browser-evidence.mjs
        cp ${./rpc-runtime/defaults-store.mjs} $out/defaults-store.mjs
        cp ${./rpc-runtime/defaults-channel.mjs} $out/defaults-channel.mjs
        cp ${./rpc-runtime/defaults-authority.mjs} $out/defaults-authority.mjs
        cp ${./rpc-runtime/post-broker.mjs} $out/post-broker.mjs
        cp ${./rpc-runtime/post-policy.mjs} $out/post-policy.mjs
        cp ${./rpc-runtime/post-client.mjs} $out/post-client.mjs
        cp ${./rpc-runtime/post-cli.mjs} $out/post-cli.mjs
        cp ${./rpc-runtime/browser-config.test.mjs} $out/browser-config.test.mjs
        cp ${./rpc-runtime/history.mjs} $out/history.mjs
        cp ${./rpc-runtime/history-pages.mjs} $out/history-pages.mjs
        cp ${./rpc-runtime/history-sync.mjs} $out/history-sync.mjs
        cp ${./rpc-runtime/downloads.mjs} $out/downloads.mjs
        cp ${./rpc-runtime/folders.mjs} $out/folders.mjs
        cp ${./rpc-runtime/discover-profiles.mjs} $out/discover-profiles.mjs
        cp ${./rpc-runtime/supervise.sh} $out/supervise.sh
        cp ${./rpc-runtime/test}/*.test.mjs $out/test/
        cp -r ${./rpc-runtime/web} $out/web
      '';
    in
    pkgs.runCommand "pi-rpc-runtime-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; } ''
      ${pkgs.python3}/bin/python3 -B ${./tests/pi-resources.py} ${./scripts/pi-resources.py}
      tests=(${testSource}/browser-config.test.mjs ${testSource}/test/*.test.mjs)
      for test in ${testSource}/web/*.test.mjs; do
        [ ! -f "$test" ] || tests+=("$test")
      done
      TEST_GIT=${pkgs.git}/bin/git PI_RPC_SANDBOX_SHELL=${pkgs.bash}/bin/bash PI_RPC_SANDBOX_COREUTILS=${pkgs.coreutils}/bin TEST_BASH=${pkgs.bash}/bin/bash ${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "TEST_BWRAP=${pkgs.bubblewrap}/bin/bwrap"} node --test "''${tests[@]}"
      touch $out
    '';

  pi-agentsmd-test =
    pkgs.runCommand "pi-agentsmd-extension-test" { nativeBuildInputs = [ pkgs.nodejs_22 ]; }
      ''
        export HOME=$TMPDIR PI_CODING_AGENT_DIR=$TMPDIR/pi PI_OFFLINE=1
        node --experimental-strip-types ${./tests/pi-agentsmd.mjs} \
          ${pi-agentsmd.extension} \
          ${pi-coding-agent}/lib/node_modules/pi-monorepo
        touch $out
      '';

  pi-cursor-test =
    let
      testSource = pkgs.runCommand "pi-cursor-integration-test-source" { } ''
        mkdir -p $out/tests $out/extensions $out/rpc-runtime
        cp ${./rpc-runtime/codex-auth.mjs} $out/rpc-runtime/codex-auth.mjs
        cp ${./tests/pi-cursor.ts} $out/tests/pi-cursor.ts
        cp ${./extensions/pi-bulk.ts} $out/extensions/pi-bulk.ts
        cp ${./extensions/execution-target.ts} $out/extensions/execution-target.ts
        cp ${./extensions/path-policy.ts} $out/extensions/path-policy.ts
        cp ${./extensions/pi-agentbox.ts} $out/extensions/pi-agentbox.ts
        cp ${./extensions/lsp-client.ts} $out/extensions/lsp-client.ts
      '';
    in
    pkgs.runCommand "pi-cursor-integration-test"
      {
        nativeBuildInputs = [ pkgs.nodejs_22 ];
      }
      ''
        node --experimental-strip-types ${testSource}/tests/pi-cursor.ts \
          ${pi-cursor.extension} \
          ${pi-coding-agent}/lib/node_modules/pi-monorepo \
          ${testSource}/extensions/pi-agentbox.ts \
          ${pi-post.extension}
        touch $out
      '';

  pi-post-test =
    pkgs.runCommand "pi-post-integration-test"
      {
        nativeBuildInputs = [ pkgs.nodejs_22 ];
        AGENTBOX_PI_POST_POLL_WATCH = if pkgs.stdenv.hostPlatform.isDarwin then "1" else "0";
      }
      ''
        export PI_CODING_AGENT_DIR="$TMPDIR/pi-agent"
        mkdir -p "$PI_CODING_AGENT_DIR"
        node --experimental-strip-types ${./tests/pi-post.ts} \
          ${pi-post}/share/pi-post \
          ${pi-coding-agent}/lib/node_modules/pi-monorepo
        node --experimental-strip-types ${./tests/pi-post-broker.ts} \
          ${pi-post}/share/pi-post \
          ${pi-coding-agent}/lib/node_modules/pi-monorepo \
          ${./rpc-runtime}
        touch $out
      '';
}

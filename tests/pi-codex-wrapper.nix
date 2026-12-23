{ pkgs }:
let
  inherit (pkgs) lib;
  pi-cursor = pkgs.callPackage ../pi-cursor.nix { };
  pi-agentsmd = pkgs.callPackage ../pi-agentsmd.nix { };
  fakePi = pkgs.writeShellScriptBin "pi" ''
    if [ "''${!#}" = --test-browser-env ]; then
      printf '%s\n' "''${PI_BROWSER_EXECUTABLE-unset}" "''${PI_BROWSER_CHROMIUM-unset}" "$PI_AGENTBOX_RUNTIME_CONFIG" "''${PI_BROWSER_FLOCK-unset}" "''${PI_BROWSER_RELAY-unset}" "''${PI_BROWSER_FFMPEG-unset}"
      exit 0
    fi
    printf '%s\n' "$@"
  '';
  expression = import ../image.nix;
  # Evaluate/build only the actual image wrapper and its immutable extensions.
  imageFor =
    withBrowser:
    expression (
      lib.mapAttrs (_: _: "/unused") (
        lib.filterAttrs (_: default: !default) (builtins.functionArgs expression)
      )
      // {
        inherit lib withBrowser;
        agent-browser = "/packaged-agent-browser";
        agentbox-browser = "/packaged-chromium";
        util-linux = "/packaged-flock";
        ffmpeg-headless = "/packaged-ffmpeg";
        inherit (pkgs) coreutils runCommand;
        pi-coding-agent = fakePi;
        pi-post = pkgs.callPackage ../pi-post.nix { };
        inherit pi-cursor pi-agentsmd;
        agentbox-pi-goal-runtime = pkgs.callPackage ../goal-runtime { };
        dockerTools.buildLayeredImageWithNixDb = args: args;
        buildEnv = args: lib.findFirst (path: lib.isDerivation path && path.name == "pi") null args.paths;
        writeShellScriptBin =
          name: text: if name == "pi" then pkgs.writeShellScriptBin name text else "/unused";
      }
    );
  wrapper = builtins.head (imageFor false).contents;
  browserWrapper = builtins.head (imageFor true).contents;
in
pkgs.runCommand "pi-codex-wrapper-test" { } ''
  unset PI_WORKFLOW_CHILD PI_WORKFLOW_APPROVAL_VERSION
  mapfile -t args < <(${wrapper}/bin/pi --mode rpc)
  test "''${args[0]}" = --no-extensions
  test "''${args[5]}" = -e
  test "''${args[6]##*/}" = pi-post.ts
  test -f "''${args[6]}"
  test "''${args[9]}" = -e
  test "''${args[10]##*/}" = pi-codex-accounts.ts
  test -f "''${args[10]}"
  test "''${args[11]}" = -e
  test "''${args[12]##*/}" = pi-openai-fast.ts
  test -f "''${args[12]}"
  test "''${args[13]}" = -e
  test "''${args[14]}" = ${pi-cursor.extension}
  test -f "''${args[14]}"
  test "''${args[15]}" = -e
  test "''${args[16]}" = ${pi-agentsmd.extension}
  test -f "''${args[16]}"
  test "''${args[17]}" = -e
  case "''${args[18]}" in
    /nix/store/*/lib/agentbox-pi-goal-runtime/node_modules/@narumitw/pi-goal/dist/index.ts) ;;
    *) exit 1 ;;
  esac
  test -f "''${args[18]}"
  test "''${args[19]}" = -e
  test "''${args[20]##*/}" = pi-policy.ts
  test "''${args[21]}" = --mode
  test "''${args[22]}" = rpc
  # A child must never register Goal or widen its role's active tool set.
  for childEnv in PI_WORKFLOW_CHILD=1 PI_WORKFLOW_APPROVAL_VERSION=1 PI_WORKFLOW_APPROVAL_VERSION=; do
    mapfile -t childArgs < <(env "$childEnv" ${wrapper}/bin/pi --mode json)
    test "''${#childArgs[@]}" = 21
    test "''${childArgs[6]##*/}" = pi-post.ts
    test "''${childArgs[12]##*/}" = pi-openai-fast.ts
    test "''${childArgs[14]}" = "''${args[14]}"
    test "''${childArgs[16]}" = "''${args[16]}"
    test "''${childArgs[18]##*/}" = pi-policy.ts
    test "''${childArgs[19]}" = --mode
    test "''${childArgs[20]}" = json
  done
  for flag in -e -e/tmp/untrusted.ts --extension --extension=/tmp/untrusted.ts; do
    status=0
    ${wrapper}/bin/pi "$flag" >/dev/null 2>&1 || status=$?
    test "$status" = 2
  done
  test "$(${wrapper}/bin/pi auth)" = auth
  # Browser tools precede policy in parent and delegated/RPC entrypoints.
  mapfile -t browserArgs < <(${browserWrapper}/bin/pi --mode rpc)
  test "''${browserArgs[19]}" = -e
  test "''${browserArgs[20]##*/}" = pi-browser.ts
  test -f "''${browserArgs[20]}"
  test "''${browserArgs[21]}" = -e
  test "''${browserArgs[22]##*/}" = pi-policy.ts
  test "''${browserArgs[23]}" = --mode
  for childEnv in PI_WORKFLOW_CHILD=1 PI_WORKFLOW_APPROVAL_VERSION=1; do
    mapfile -t browserChildArgs < <(env "$childEnv" ${browserWrapper}/bin/pi --mode rpc)
    test "''${browserChildArgs[18]##*/}" = pi-browser.ts
    test "''${browserChildArgs[20]##*/}" = pi-policy.ts
    test "''${browserChildArgs[21]}" = --mode
  done
  # Reassert trusted paths after RPC sanitizing or inherited overrides.
  for envMode in clean inherited; do
    envArgs=(-i)
    if [ "$envMode" = inherited ]; then
      envArgs=(PI_BROWSER_EXECUTABLE=/untrusted PI_BROWSER_CHROMIUM=/untrusted PI_BROWSER_FLOCK=/untrusted PI_BROWSER_FFMPEG=/untrusted PI_BROWSER_RELAY=/untrusted PI_AGENTBOX_RUNTIME_CONFIG=/untrusted)
    fi
    mapfile -t browserEnv < <(env "''${envArgs[@]}" ${browserWrapper}/bin/pi --test-browser-env)
    test "''${browserEnv[0]}" = /packaged-agent-browser/bin/agent-browser
    test "''${browserEnv[1]}" = /packaged-chromium/bin/agentbox-browser-chromium
    test "''${browserEnv[2]}" = /etc/agentbox/pi-runtime.json
    test "''${browserEnv[3]}" = /packaged-flock/bin/flock
    test "''${browserEnv[4]}" = "''${browserArgs[20]%/*}/relay/ffmpeg"
    test -x "''${browserEnv[4]}"
    test "''${browserEnv[5]}" = /packaged-ffmpeg/bin/ffmpeg
    mapfile -t baseEnv < <(env "''${envArgs[@]}" ${wrapper}/bin/pi --test-browser-env)
    test "''${baseEnv[0]}" = unset
    test "''${baseEnv[1]}" = unset
    test "''${baseEnv[3]}" = unset
    test "''${baseEnv[4]}" = unset
    test "''${baseEnv[5]}" = unset
  done
  touch $out
''

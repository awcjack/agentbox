# Host-only cgroup control. Neither the host cgroup tree nor Docker's socket
# is mounted into the container. The RPC sandbox has its own private /run.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.agentbox;
  rpc = cfg.settings.piRpcApi;
  inherit (rpc) resourcePresets resourceDefaults;
  policy = pkgs.writeText "agentbox-resource-presets.json" (builtins.toJSON resourcePresets);
  directory = "/run/agentbox-resources";
  dependencies = [
    "system-agentbox.slice"
    "agentbox-pi-resources.socket"
  ];
  inherit (lib) types mkOption;
  optionalLimit =
    description:
    mkOption {
      inherit description;
      type = types.nullOr (types.ints.between 1 1024);
      default = null;
    };
in
{
  options.services.agentbox.settings.piRpcApi = {
    resourcePresets = mkOption {
      default = { };
      description = "Named per-session cgroup v2 limits. Requires system Docker with systemd cgroups, private PID namespace, and RPC sandboxing.";
      type = types.attrsOf (
        types.submodule {
          options = {
            memoryMax = mkOption {
              type = types.ints.between (64 * 1024 * 1024) 9007199254740991;
              description = "Hard memory limit in bytes, including descendants.";
            };
            memoryHigh = mkOption {
              type = types.nullOr types.ints.positive;
              default = null;
              description = "Memory reclaim/throttling threshold in bytes.";
            };
            cpuLimit = optionalLimit "CPU bandwidth in whole cores.";
            cargoJobs = optionalLimit "CARGO_BUILD_JOBS at launch; no project files are changed.";
            cargoDebug = mkOption {
              type = types.nullOr (types.ints.between 0 2);
              default = null;
              description = "Cargo dev/test debug info level at launch.";
            };
          };
        }
      );
    };
    resourceDefaults = mkOption {
      type = types.attrsOf types.str;
      default = { };
      description = "Profile names (including discovered names) mapped to default resource presets.";
    };
  };

  config =
    lib.mkIf (cfg.enable && rpc.enable && (resourcePresets != { } || resourceDefaults != { }))
      {
        assertions = [
          {
            assertion = cfg.backend == "docker" && !cfg.settings.enableDocker && rpc.sandbox.enable;
            message = "Pi resource presets require non-privileged Docker and the RPC filesystem sandbox.";
          }
          {
            assertion =
              lib.all (name: builtins.hasAttr name resourcePresets) (lib.attrValues resourceDefaults)
              && lib.all (
                name:
                let
                  p = resourcePresets.${name};
                in
                builtins.match "[A-Za-z0-9][A-Za-z0-9_-]{0,47}" name != null
                && (p.memoryHigh == null || p.memoryHigh <= p.memoryMax)
              ) (lib.attrNames resourcePresets);
            message = "Invalid Pi resource preset name, default, or memoryHigh > memoryMax.";
          }
        ];
        systemd.slices.system-agentbox.description = "Agentbox Docker resource parent";
        systemd.sockets.agentbox-pi-resources = {
          listenStreams = [ "${directory}/control.sock" ];
          socketConfig = {
            Accept = true;
            SocketUser = "1000"; # Agentbox PUID; peer credentials are checked again by the broker.
            SocketMode = "0600";
            MaxConnections = 32;
          };
        };
        systemd.services."agentbox-pi-resources@" = {
          serviceConfig = {
            StandardInput = "socket";
            ExecStart = "${pkgs.python3}/bin/python3 -I ${../scripts/pi-resources.py} ${policy}";
            RuntimeMaxSec = 7;
            NoNewPrivileges = true;
            ProtectHome = true;
            PrivateTmp = true;
            RestrictAddressFamilies = [ "AF_UNIX" ];
            CapabilityBoundingSet = [
              "CAP_SYS_ADMIN"
              "CAP_SYS_PTRACE"
              "CAP_DAC_READ_SEARCH"
            ];
          };
        };
        systemd.services.docker-agentbox = {
          requires = dependencies;
          after = dependencies;
          restartTriggers = [
            policy
            (builtins.toJSON resourceDefaults)
          ];
        };
        virtualisation.oci-containers.containers.agentbox = {
          extraOptions = [ "--cgroup-parent=system-agentbox.slice" ];
          volumes = [ "${directory}:${directory}:ro" ];
        };
      };
}

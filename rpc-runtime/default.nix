{
  lib,
  stdenvNoCC,
  makeWrapper,
  bash,
  coreutils,
  git,
  nodejs_22,
  bubblewrap ? null,
  pi-coding-agent ? null,
}:

stdenvNoCC.mkDerivation {
  pname = "agentbox-pi-rpc-runtime";
  version = "1.0.0";
  src = ./.;

  nativeBuildInputs = [ makeWrapper ];
  dontBuild = true;
  doCheck = true;
  __darwinAllowLocalNetworking = true;

  checkPhase = ''
    runHook preCheck
    TEST_GIT=${git}/bin/git PI_RPC_SANDBOX_SHELL=${bash}/bin/bash PI_RPC_SANDBOX_COREUTILS=${coreutils}/bin TEST_BASH=${bash}/bin/bash ${
      lib.optionalString (
        stdenvNoCC.hostPlatform.isLinux && bubblewrap != null
      ) "TEST_BWRAP=${bubblewrap}/bin/bwrap"
    } ${nodejs_22}/bin/node --test
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out/libexec/agentbox-pi-rpc-runtime $out/bin
    cp main.mjs runtime.mjs resources.mjs usage.mjs public-catalog.mjs codex-auth.mjs project-mcp.mjs diagnostics.mjs sandbox.mjs nix-builds.mjs browser-channel.mjs browser-evidence.mjs defaults-store.mjs defaults-channel.mjs defaults-authority.mjs post-broker.mjs post-policy.mjs post-client.mjs post-cli.mjs history.mjs history-pages.mjs history-sync.mjs folders.mjs downloads.mjs discover-profiles.mjs package.json supervise.sh $out/libexec/agentbox-pi-rpc-runtime/
    cp -r web $out/libexec/agentbox-pi-rpc-runtime/web
    makeWrapper ${nodejs_22}/bin/node $out/bin/pi-rpc-runtime \
      --add-flags $out/libexec/agentbox-pi-rpc-runtime/main.mjs
    ${lib.optionalString (stdenvNoCC.hostPlatform.isLinux && bubblewrap != null) ''
      wrapProgram $out/bin/pi-rpc-runtime \
        --set PI_RPC_SANDBOX_EXECUTABLE ${bubblewrap}/bin/bwrap \
        --set PI_RPC_SANDBOX_SHELL ${bash}/bin/bash \
        --set PI_RPC_SANDBOX_COREUTILS ${coreutils}/bin
    ''}
    ${lib.optionalString (pi-coding-agent != null) ''
      wrapProgram $out/bin/pi-rpc-runtime \
        --prefix PATH : ${lib.makeBinPath [ pi-coding-agent ]} \
        --set PI_RPC_PI_PACKAGE_DIR ${pi-coding-agent}/lib/node_modules/pi-monorepo
    ''}
    makeWrapper ${bash}/bin/bash $out/bin/pi-rpc-runtime-supervise \
      --add-flags $out/libexec/agentbox-pi-rpc-runtime/supervise.sh \
      --set PI_RPC_RUNTIME_EXECUTABLE $out/bin/pi-rpc-runtime \
      --prefix PATH : ${lib.makeBinPath [ coreutils ]}
    runHook postInstall
  '';

  meta = {
    description = "Native browser chat UI and authenticated HTTP/SSE supervisor for Pi RPC sessions";
    license = lib.licenses.mit;
    mainProgram = "pi-rpc-runtime";
    platforms = lib.platforms.unix;
  };
}

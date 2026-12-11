# Portable folder/session API and frontend checks. The full runtime check also
# covers Linux procfs history storage; keep these usable on macOS consumers.
{ pkgs }:
pkgs.runCommand "agentbox-pi-workspace-test"
  {
    nativeBuildInputs = [ pkgs.nodejs_22 ];
    __darwinAllowLocalNetworking = true;
  }
  ''
    cp -r ${./.}/. .
    chmod -R u+w .
    node --check runtime.mjs
    node --check downloads.mjs
    node --check web/app.mjs
    node --test browser-config.test.mjs test/discover-profiles.test.mjs test/folders.test.mjs web/*.test.mjs
    node --test --test-name-pattern='live profile discovery|folder sessions|session folder creation|saved history archive|project MCP visibility' test/runtime.test.mjs
    touch $out
  ''

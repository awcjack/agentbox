# Named browser identity verification

Verification targets the `agentbox/` checkout. These changes do not update
`nix-config`'s pinned Agentbox input, build/recreate a consuming host's container,
or activate/deploy anything. Unrelated concurrent workspace changes were retained.

## Behavior

The browser tool accepts optional `identity` (omitted or empty means `default`).
`open` creates up to eight agent-local names, including default. Named identities
use independent non-persistent browsers while retaining family-wide operation locking, takeover
leases, control generations and interrupted-work quarantine. Default delegated
tabs keep their existing shared login behavior. Cleanup handles both resource
types, including killed children. Named identities are website storage isolation,
not separate filesystem permissions, network identities or agent trust boundaries.

RPC status/frame reads and control requests bind to the selected identity as well
as the native/browser incarnation. The Browser pane lists existing identities;
switching discards pixels, refs, URL/input drafts and stale responses. It cannot
switch during a local takeover/control request or create/restore identities.

## Executed checks

Run from `agentbox/`, using Node 22.23.2:

- `node --experimental-strip-types --test tests/pi-browser.ts tests/browser-decisions.ts`
  — **141 passed**. Includes lazy/default compatibility, same-domain identity
  dispatch, strict names/allocation bounds, cross-identity frame/lease rejection,
  family takeover, interrupted status consistency, mixed orphan cleanup, nested
  sequence/Decisions identity authorization, real private-duplex routing and
  disconnect revocation, shutdown and session replacement.
- `node --experimental-strip-types tests/pi-policy.ts` — **passed**, including
  named nested authorization and rejection of invalid identity fields.
- `node tests/pi-browser-loader.mjs /nix/store/dikc1ynzv533l6h0jw1zk6h6rkx9amxa-pi-coding-agent-1.5.2/lib/node_modules/pi-monorepo`
  — **passed**, installed Pi extension loading and tool-schema validation.
- `node --experimental-strip-types tests/pi-browser-native.ts /bin/agent-browser`
  — **passed**, packaged native CLI/action-policy contract (offline; intentionally
  no Chromium in this particular check).
- `node --test rpc-runtime/browser-config.test.mjs rpc-runtime/test/*.test.mjs rpc-runtime/web/*.test.mjs`
  — **638 passed, 6 skipped**. HTTP identity routing/validation, scope/session
  guards, default wire compatibility, identity mismatch rejection, selector and
  pending-read races, draft clearing, bound takeover and late-lease cleanup pass.
  Skips: two optional installed-Pi integration tests without their opt-in fixture
  environment, two non-Linux-platform cases on Linux, and two Bubblewrap cases
  because Bubblewrap is unavailable in this environment.
- `node --experimental-strip-types tests/pi-browser-smoke.ts /bin/agent-browser /bin/agentbox-browser-chromium`
  — **passed with real sandboxed Chromium against a temporary local fixture**.
  Verified simultaneous `work` and `personal` cookies and localStorage on the
  same origin, isolation from default login/storage, identity-bound preview,
  revisiting identities, and fresh state after closing/reopening one without
  changing the other. Existing shared-tab, conversation-isolation, human
  takeover, visual input/viewport, sequence and allowlist smoke also passed.
  No real accounts, saved credentials, external sites or OpenAI requests used;
  Chromium's mandatory sandbox was not disabled.
- Scoped `git diff --check` — **passed**.

The focused RPC/frontend subset and all frontend/channel tests were also run by
the implementation child; the complete RPC/frontend run above verifies its
resulting changes from the parent session.

## Empty-default alias follow-up

An explicit empty identity now aliases `default` for tool calls, nested policy
input, private browser control and HTTP GET/control POST input. Results and
inventories remain canonical; whitespace, null, duplicate identity parameters,
empty response/inventory names and cross-identity bindings remain rejected.
An empty input does not allocate an identity or select the last named account.

Focused checks rerun after this follow-up, from `agentbox/`:

- `node --experimental-strip-types --test tests/pi-browser.ts tests/browser-decisions.ts`
  — **142 passed**, including default alias state/frame/close behavior and all
  private control operations through the actual duplex channel.
- `node --test rpc-runtime/test/browser-identities.test.mjs rpc-runtime/test/runtime.test.mjs rpc-runtime/web/browser-panel.test.mjs`
  — **212 passed**, including empty GET/POST normalization and canonical replies.
- `node --experimental-strip-types tests/pi-policy.ts` — **passed**.
- The installed-Pi loader/schema command above — **passed**, including empty
  string acceptance and whitespace rejection.
- Scoped `git diff --check` — **passed**.

## Pre-commit recheck

After the empty-default follow-up, reran the exact commands listed above for:

- Core browser/Decisions — **142 passed**.
- Full RPC/frontend suite — **646 passed, 6 skipped** (same skip reasons above).
- Policy, installed-Pi loader/schema, native CLI contract — **passed**.
- Real sandboxed Chromium fixture smoke, including same-domain cookie/storage
  isolation and independent identity close/reopen — **passed**.
- `git diff --check` — **passed**.

Nix packages were not rerun; the environment blocker below remains outstanding.

## Packaged verification blocker

Attempted (without lock updates):

```sh
nix --extra-experimental-features 'nix-command flakes' build \
  path:.#pi-browser-extension-test path:.#pi-browser-native-test \
  path:.#pi-policy-extension-test path:.#pi-rpc-runtime-test \
  path:.#pi-rpc-workspace-test \
  --no-link --no-update-lock-file --print-build-logs
```

**Blocked by the local Nix build environment**, before test completion: a
`builder.pl` dependency could not execute its store Bash
(`/nix/store/gik3rh1vz2jlgnifb9dh6vc6sxwwz9jj-bash-5.3p9/bin/bash`:
`No such file or directory`), failing dependent native-browser builds and ending
the combined build. These package outputs are not claimed as passed. Direct
source, installed-Pi/native-CLI and real Chromium checks above do not substitute
for successful reproduction of those Nix derivations.

No live operator acceptance of the rendered RPC UI or production-host rollout
was performed. Browser/controller DOM and HTTP behavior have automated tests;
the real local smoke tests the extension/private-control seam, not a deployed
web UI or the pinned consumer input.

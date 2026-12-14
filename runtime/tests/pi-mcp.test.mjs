import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import test from "node:test"
import { EventEmitter } from "node:events"

import {
  createSecureFetch,
  createPiMcpExtension,
  DEFAULT_CONFIG_PATH,
  formatToolResult,
  parseConfig,
  parseServer,
  toolAllowed,
} from "../pi-mcp.mjs"

function makePi() {
  const handlers = new Map()
  const tools = new Map()
  return {
    handlers,
    tools,
    api: {
      events: new EventEmitter(),
      on(name, handler) {
        handlers.set(name, [...(handlers.get(name) ?? []), handler])
      },
      registerTool(tool) {
        if (tools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`)
        tools.set(tool.name, tool)
      },
    },
  }
}

function config(servers, defaults = {}) {
  return JSON.stringify({ version: 1, defaults, servers })
}

function stdio(command = "fake-server", extra = {}) {
  return { transport: { type: "stdio", command }, policy: { approval: "never" }, ...extra }
}

function fakeSdk(behaviors, records = {}) {
  records.clients = []
  records.transports = []
  class StdioTransport {
    constructor(options) {
      this.kind = "stdio"
      this.options = options
      records.transports.push(this)
    }
  }
  class StreamableHttpTransport {
    constructor(options) {
      this.kind = "http"
      this.url = options.url
      this.options = options
      records.transports.push(this)
    }
  }
  class McpClient {
    constructor(options) {
      this.options = options
      this.requests = []
      this.closed = 0
      records.clients.push(this)
    }
    async connect(transport, options) {
      this.transport = transport
      this.behavior = behaviors[transport.kind === "stdio" ? transport.options.command : transport.url.href]
      this.connectOptions = options
      if (!this.behavior) throw new Error("missing fake behavior")
      if (this.behavior.connectError) throw this.behavior.connectError
      await this.behavior.connect?.(transport)
    }
    async request(method, params, options) {
      assert.ok(options.signal instanceof AbortSignal)
      this.requests.push({ method, params, options })
      if (method === "tools/list") {
        this.listOptions = options
        return this.behavior.listTools(params, options)
      }
      assert.equal(method, "tools/call")
      this.call = { params, options }
      return this.behavior.callTool(params, options)
    }
    onClose(listener) { this.closeListener = listener }
    onError(listener) { this.errorListener = listener }
    async close() {
      this.closed++
    }
  }
  return {
    McpClient,
    StdioTransport,
    StreamableHttpTransport,
  }
}

async function setup(rawConfig, behaviors, options = {}) {
  const pi = makePi()
  const records = {}
  const logs = []
  const env = { ...options.env }
  const sdk = fakeSdk(behaviors, records)
  createPiMcpExtension({
    readFile: async (path) => {
      records.configPath = path
      return rawConfig
    },
    env,
    loadSdk: async () => sdk,
    requestApproval: options.requestApproval,
    log: (message) => logs.push(message),
  })(pi.api)
  await pi.handlers.get("session_start")[0]({}, {})
  return { ...pi, records, logs }
}

test("loads the default path and resolves stdio and HTTP secrets from env", async () => {
  const behaviors = {
    "fake-server": { listTools: async () => ({ tools: [] }), callTool: async () => ({ content: [] }) },
    "https://mcp.example.test/rpc": { listTools: async () => ({ tools: [] }), callTool: async () => ({ content: [] }) },
  }
  const runtime = await setup(config({
    local: { transport: { type: "stdio", command: "fake-server", env: { TOKEN: "MCP_TOKEN" } } },
    remote: { transport: { type: "http", url: "https://mcp.example.test/rpc", headers: { Authorization: "MCP_AUTH" } } },
  }), behaviors, { env: { PATH: "/safe/bin", MCP_TOKEN: "stdio-secret", MCP_AUTH: "Bearer http-secret" } })

  assert.equal(runtime.records.configPath, DEFAULT_CONFIG_PATH)
  assert.deepEqual(runtime.records.transports[0].options.env, { PATH: "/safe/bin", TOKEN: "stdio-secret" })
  assert.equal(runtime.records.transports[0].options.stderr, "pipe")
  assert.equal(runtime.records.transports[0].options.maxMessageBytes, 1024 * 1024)
  assert.deepEqual(runtime.records.transports[1].options.headers, { Authorization: "Bearer http-secret" })
  assert.equal(typeof runtime.records.transports[1].options.fetch, "function")
  assert.equal(runtime.records.transports[1].options.reconnect.maxRetries, 0)
  assert.equal(JSON.stringify(runtime.records.transports).includes("MCP_TOKEN"), false)
})

test("honors the configured path, allow/deny policy, and pagination", async () => {
  let pages = 0
  const behavior = {
    async listTools(params) {
      pages++
      if (!params) return { tools: [{ name: "read_file", inputSchema: { type: "object" } }], nextCursor: "next" }
      return { tools: [
        { name: "write_file", inputSchema: { type: "object" } },
        { name: "read_secret", inputSchema: { type: "object" } },
      ] }
    },
    async callTool() {
      return { content: [{ type: "text", text: "ok" }] }
    },
  }
  const runtime = await setup(config({
    files: stdio("files", { policy: { allow: ["read_*", "write_*"], deny: ["*_secret"], approval: "never" } }),
  }), { files: behavior }, { env: { PI_AGENTBOX_RUNTIME_CONFIG: "/managed/runtime.json" } })

  assert.equal(runtime.records.configPath, "/managed/runtime.json")
  assert.equal(pages, 2)
  assert.deepEqual([...runtime.tools.keys()].sort(), ["mcp__files__read_file", "mcp__files__write_file"])
  assert.equal(toolAllowed({ allow: ["read_*"], deny: ["*_secret"] }, "read_file"), true)
  assert.equal(toolAllowed({ allow: ["read_*"], deny: ["*_secret"] }, "read_secret"), false)
})

test("project visibility hides whole servers and exact tools without disconnecting or renaming", async () => {
  const raw = config({
    docs: stdio("docs"),
    search: stdio("search", { policy: { deny: ["blocked"], approval: "never" } }),
  })
  const tools = (names) => ({ listTools: async () => ({ tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) }) })
  const behaviors = { docs: tools(["lookup"]), search: tools(["a.b", "a_b", "blocked"]) }
  const normal = await setup(raw, behaviors)
  const scoped = await setup(raw, behaviors, { env: {
    PI_WORKFLOW_CHILD: "1",
    PI_AGENTBOX_PROJECT_MCP_HIDDEN: JSON.stringify([
      { server: "docs", tools: null }, { server: "search", tools: ["a.b"] },
    ]),
  } })
  const remaining = [...normal.tools.keys()].findLast((name) => name.startsWith("mcp__search__a_b"))
  assert.ok(remaining)
  assert.deepEqual([...scoped.tools.keys()], [remaining])
  assert.deepEqual(scoped.records.clients.map((client) => client.transport.options.command), ["docs", "search"])
  assert.deepEqual(scoped.records.clients.map((client) => client.closed), [0, 0])
  assert.ok(normal.tools.has("mcp__docs__lookup"))
  assert.ok(!normal.tools.has("mcp__search__blocked"))
})

test("malformed project visibility never silently exposes tools", async () => {
  const runtime = await setup(config({ docs: stdio("docs") }), {}, { env: { PI_AGENTBOX_PROJECT_MCP_HIDDEN: "{}" } })
  assert.equal(runtime.tools.size, 0)
  assert.equal(runtime.records.clients.length, 0)
  assert.equal(runtime.logs.length, 1)
})

test("isolates malformed and failed servers", async () => {
  const runtime = await setup(config({
    malformed: { transport: { type: "bogus" } },
    failed: stdio("failed"),
    healthy: stdio("healthy"),
  }), {
    failed: { connectError: new Error("connection refused"), listTools: async () => ({ tools: [] }) },
    healthy: {
      listTools: async () => ({ tools: [{ name: "ping", inputSchema: { type: "object" } }] }),
      callTool: async () => ({ content: [{ type: "text", text: "pong" }] }),
    },
  })

  assert.deepEqual([...runtime.tools.keys()], ["mcp__healthy__ping"])
  assert.equal(runtime.logs.some((line) => line.includes("server malformed ignored")), true)
  assert.equal(runtime.logs.some((line) => line.includes("server failed unavailable")), true)
  assert.equal(runtime.records.clients.find((client) => client.behavior?.connectError).closed, 1)
})

test("uses deterministic collision-safe names", async () => {
  const tool = (name) => ({ listTools: async () => ({ tools: [{ name, inputSchema: { type: "object" } }] }), callTool: async () => ({ content: [] }) })
  const runtime = await setup(config({
    "a.b": stdio("one"),
    a_b: stdio("two"),
  }), { one: tool("run"), two: tool("run") })

  const names = [...runtime.tools.keys()].sort()
  assert.equal(names.length, 2)
  assert.equal(new Set(names).size, 2)
  assert.equal(names.every((name) => /^mcp__a_b__run__[a-f0-9]{10}$/.test(name)), true)
})

for (const approval of ["always", "destructive"]) {
  test(`live auto bypasses ${approval} MCP prompts without widening tool access`, async () => {
    let calls = 0
    let prompts = 0
    const runtime = await setup(config({ server: stdio("server", {
      policy: { allow: ["change", "denied"], deny: ["denied"], approval },
    }) }), { server: {
      listTools: async () => ({ tools: ["change", "denied", "not_allowed"].map((name) => ({
        name, inputSchema: { type: "object" }, annotations: { destructiveHint: true },
      })) }),
      callTool: async () => { calls++; return { content: [{ type: "text", text: "ok" }] } },
    } }, { requestApproval: async () => { prompts++; return false }, env: { PI_AUTO: "1" } })
    assert.deepEqual([...runtime.tools.keys()], ["mcp__server__change"])
    const tool = runtime.tools.get("mcp__server__change")
    const execute = (signal) => tool.execute("call", {}, signal, undefined, { hasUI: false })
    assert.equal((await execute()).isError, true)
    let enabled = "true"
    runtime.api.events.on("agentbox:auto-query", ({ reply }) => reply(enabled))
    assert.equal((await execute()).isError, true)
    enabled = true
    assert.equal((await execute()).isError, undefined)
    assert.equal((await execute()).isError, undefined)
    assert.equal(prompts, 2)
    enabled = false
    assert.equal((await execute()).isError, true)
    assert.equal(prompts, 3)
    enabled = true
    assert.equal((await execute(AbortSignal.abort())).isError, true)
    assert.equal(calls, 2)
    await runtime.handlers.get("session_shutdown")[0]()
    assert.equal((await execute()).isError, true)
    assert.equal(calls, 2)
  })
}

test("asynchronous auto replies do not approve MCP calls", async () => {
  const runtime = await setup(config({ server: stdio("server", { policy: { approval: "always" } }) }), {
    server: {
      listTools: async () => ({ tools: [{ name: "change", inputSchema: { type: "object" } }] }),
      callTool: async () => { throw new Error("must not execute") },
    },
  })
  runtime.api.events.on("agentbox:auto-query", ({ reply }) => { queueMicrotask(() => reply(true)) })
  const result = await runtime.tools.get("mcp__server__change").execute("call", {}, undefined, undefined, { hasUI: false })
  assert.equal(result.details.approval, "denied")
})

test("MCP children forward approval through the policy event, failing closed without a reply", async () => {
  let calls = 0, prompts = 0, requests = 0
  const runtime = await setup(config({ child: stdio("child", { policy: { approval: "always", deny: ["blocked"] } }) }), {
    child: {
      listTools: async () => ({ tools: ["change", "blocked"].map((name) => ({ name, inputSchema: { type: "object" } })) }),
      callTool: async () => { calls++; return { content: [] } },
    },
  }, { env: { PI_WORKFLOW_CHILD: "1" }, requestApproval: async () => { prompts++; return true } })
  assert.equal(runtime.tools.has("mcp__child__blocked"), false)
  const execute = (signal) => runtime.tools.get("mcp__child__change").execute("call", {}, signal, undefined, { hasUI: false })
  assert.equal((await execute()).details.approval, "denied")
  let answer = true
  runtime.api.events.on("agentbox:approval-request", ({ context, summary, timeout, reply }) => {
    requests++
    assert.ok(context.signal instanceof AbortSignal)
    assert.match(summary, /MCP tool: child\/change/)
    assert.ok(timeout > 0)
    reply(Promise.resolve(answer))
  })
  assert.equal((await execute()).isError, undefined)
  answer = false
  assert.equal((await execute()).details.approval, "denied")
  assert.equal((await execute(AbortSignal.abort())).isError, true)
  assert.equal(requests, 2)
  assert.equal(calls, 1)
  assert.equal(prompts, 0)
  await runtime.handlers.get("session_shutdown")[0]()
})

test("fails approval closed without an affirmative approver", async () => {
  let calls = 0
  const behavior = {
    listTools: async () => ({ tools: [{
      name: "delete_all",
      description: "Deletes data",
      inputSchema: { type: "object" },
      annotations: { destructiveHint: true },
    }] }),
    callTool: async () => {
      calls++
      return { content: [{ type: "text", text: "deleted" }] }
    },
  }
  const runtime = await setup(config({ dangerous: {
    transport: { type: "stdio", command: "dangerous" },
  } }), { dangerous: behavior })
  const result = await runtime.tools.get("mcp__dangerous__delete_all").execute("call", {}, undefined, undefined, { mode: "json" })

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Approval denied/)
  assert.equal(calls, 0)
})

test("uses an available RPC UI for approval", async () => {
  let calls = 0
  const behavior = {
    listTools: async () => ({ tools: [{
      name: "change",
      inputSchema: { type: "object" },
      annotations: { destructiveHint: true },
    }] }),
    callTool: async () => {
      calls++
      return { content: [{ type: "text", text: "changed" }] }
    },
  }
  const runtime = await setup(config({ rpc: stdio("rpc") }), { rpc: behavior })
  const result = await runtime.tools.get("mcp__rpc__change").execute("call", {}, undefined, undefined, {
    mode: "rpc",
    hasUI: true,
    ui: { confirm: async () => true },
  })

  assert.equal(result.isError, undefined)
  assert.equal(calls, 1)
})

test("destructive approval treats missing annotations conservatively", async () => {
  let calls = 0
  const behavior = {
    listTools: async () => ({ tools: [
      { name: "unknown", inputSchema: { type: "object" } },
      { name: "read_only", inputSchema: { type: "object" }, annotations: { destructiveHint: false } },
    ] }),
    callTool: async () => {
      calls++
      return { content: [{ type: "text", text: "ok" }] }
    },
  }
  const runtime = await setup(config({ conservative: {
    transport: { type: "stdio", command: "conservative" },
  } }), { conservative: behavior })

  const unknown = await runtime.tools.get("mcp__conservative__unknown").execute("unknown", {}, undefined, undefined, { mode: "json" })
  const readOnly = await runtime.tools.get("mcp__conservative__read_only").execute("read", {}, undefined, undefined, { mode: "json" })
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /Approval denied/)
  assert.equal(readOnly.isError, undefined)
  assert.equal(calls, 1)
})

test("passes cancellation and timeout options and bounds all output", async () => {
  const behavior = {
    listTools: async () => ({ tools: [{ name: "large", inputSchema: { type: "object" } }] }),
    callTool: async (_params, options) => {
      assert.equal(options.timeoutMs, 50)
      assert.equal(options.maxTotalTimeout, undefined)
      assert.ok(options.signal instanceof AbortSignal)
      return {
        content: [
          { type: "text", text: "x".repeat(4_000) },
          { type: "image", mimeType: "image/png", data: "y".repeat(100_000) },
        ],
        structuredContent: { ignored: "z".repeat(100_000) },
      }
    },
  }
  const runtime = await setup(config({ bounded: stdio("bounded", { callTimeoutMs: 50, maxOutputBytes: 1024 }) }), { bounded: behavior })
  const result = await runtime.tools.get("mcp__bounded__large").execute("call-id", {}, undefined)

  assert.equal(Buffer.byteLength(result.content[0].text), 1024)
  assert.equal(result.details.outputTruncated, true)
  assert.match(result.content[0].text, /\[output truncated\]$/)
  assert.equal(JSON.stringify(result.details).length < 200, true)
})

test("cancels hung calls and closes every client on session shutdown", async () => {
  const behavior = {
    listTools: async () => ({ tools: [{ name: "wait", inputSchema: { type: "object" } }] }),
    callTool: async (_params, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
    }),
  }
  const runtime = await setup(config({ waiting: stdio("waiting", { callTimeoutMs: 5_000 }) }), { waiting: behavior })
  const controller = new AbortController()
  const pending = runtime.tools.get("mcp__waiting__wait").execute("call", {}, controller.signal)
  controller.abort(new Error("user cancelled"))
  const result = await pending

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /user cancelled/)
  await runtime.handlers.get("session_shutdown")[0]()
  assert.equal(runtime.records.clients[0].closed, 1)
  const afterClose = await runtime.tools.get("mcp__waiting__wait").execute("call", {}, undefined)
  assert.equal(afterClose.isError, true)
  assert.match(afterClose.content[0].text, /unavailable/)
})

test("enforces a deadline when a client ignores cancellation", async () => {
  const behavior = {
    listTools: async () => ({ tools: [{ name: "hang", inputSchema: { type: "object" } }] }),
    callTool: async () => new Promise(() => {}),
  }
  const runtime = await setup(config({ hanging: stdio("hanging", { callTimeoutMs: 10 }) }), { hanging: behavior })
  const result = await runtime.tools.get("mcp__hanging__hang").execute("call", {}, undefined)

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /timed out after 10ms/)
  assert.equal(runtime.records.clients[0].closed, 1)
  const afterTimeout = await runtime.tools.get("mcp__hanging__hang").execute("call", {}, undefined)
  assert.match(afterTimeout.content[0].text, /unavailable/)
})

test("tolerates extension-owned browser config without changing MCP parsing", () => {
  const base = { version: 1, defaults: {}, servers: { docs: stdio() }, piRpcApi: { managed: true } }
  const expected = parseConfig(JSON.stringify(base))
  for (const browser of [
    { enable: false },
    { enable: true, delegation: "tabs", allowedDomains: [], maxOutputChars: 16000, commandTimeoutMs: 30000, idleTimeoutMs: 300000 },
    { enable: true, delegation: "isolated", allowedDomains: ["example.test"] },
    null, // Validation belongs to the browser extension, not the MCP parser.
  ]) assert.deepEqual(parseConfig(JSON.stringify({ ...base, browser })), expected)
  assert.throws(() => parseConfig(JSON.stringify({ ...base, browsers: {} })), /config.browsers is not supported/)
  assert.throws(() => parseConfig(JSON.stringify({ ...base, browser: {}, defaults: { browser: {} } })), /defaults.browser is not supported/)
})

test("validates config version, environment identifiers, and HTTP URL policy", () => {
  assert.throws(() => parseConfig(JSON.stringify({ version: 2, servers: {} }), "/test.json"), /version must be 1/)
  assert.equal(parseConfig(JSON.stringify({ version: 1, servers: {}, piRpcApi: { managed: true } })).servers.length, 0)
  const defaults = parseConfig(config({})).defaults
  assert.throws(() => parseServer("bad name", stdio(), defaults), /invalid server name/)
  assert.throws(() => parseServer("literal", {
    transport: { type: "stdio", command: "server", env: { TOKEN: "literal token" } },
  }, defaults), /environment variable identifier/)
  assert.throws(() => parseServer("remote", {
    transport: { type: "http", url: "https://user:secret@example.test/mcp" },
  }, defaults), /must not contain credentials/)
  assert.throws(() => parseServer("plaintext", {
    transport: { type: "http", url: "http://example.test/mcp" },
  }, defaults), /must use HTTPS/)
  assert.throws(() => parseServer("private", {
    transport: { type: "http", url: "https://169.254.169.254/latest/meta-data" },
  }, defaults), /private, link-local, reserved, or metadata/)
  assert.throws(() => parseServer("metadata", {
    transport: { type: "http", url: "https://metadata.google.internal/computeMetadata" },
  }, defaults), /metadata service/)
  assert.equal(parseServer("loopback", {
    transport: { type: "http", url: "http://localhost:3000/mcp", allowInsecureLoopback: true },
  }, defaults).transport.url.href, "http://localhost:3000/mcp")
})

test("secure HTTP fetch rejects private DNS answers and cross-origin redirects", async () => {
  let requests = 0
  const privateFetch = createSecureFetch({
    baseUrl: new URL("https://mcp.example.test/rpc"),
    allowInsecureLoopback: false,
    maxResponseBytes: 1024,
    lookup: async () => [{ address: "10.0.0.8", family: 4 }],
    fetch: async () => {
      requests++
      return new Response("unreachable")
    },
  })
  await assert.rejects(() => privateFetch("https://mcp.example.test/rpc"), /resolves to a private/)
  assert.equal(requests, 0)

  const disguisedLoopback = createSecureFetch({
    baseUrl: new URL("https://public.example.test/rpc"),
    allowInsecureLoopback: true,
    maxResponseBytes: 1024,
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    fetch: async () => {
      requests++
      return new Response("unreachable")
    },
  })
  await assert.rejects(() => disguisedLoopback("https://public.example.test/rpc"), /resolves to a private/)
  assert.equal(requests, 0)

  const seen = []
  const redirectingFetch = createSecureFetch({
    baseUrl: new URL("https://mcp.example.test/rpc"),
    allowInsecureLoopback: false,
    maxResponseBytes: 1024,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: async (url, init) => {
      seen.push({ url: url.href, authorization: new Headers(init.headers).get("authorization") })
      return new Response(null, { status: 302, headers: { location: "https://attacker.example/steal" } })
    },
  })
  await assert.rejects(() => redirectingFetch("https://mcp.example.test/rpc", {
    headers: { Authorization: "Bearer secret" },
  }), /cross-origin redirects/)
  assert.deepEqual(seen, [{ url: "https://mcp.example.test/rpc", authorization: "Bearer secret" }])
})

test("secure HTTP fetch follows bounded same-origin redirects and caps bodies", async () => {
  const seen = []
  const secureFetch = createSecureFetch({
    baseUrl: new URL("https://mcp.example.test/rpc"),
    allowInsecureLoopback: false,
    maxResponseBytes: 5,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: async (url) => {
      seen.push(url.href)
      if (url.pathname === "/rpc") return new Response(null, { status: 307, headers: { location: "/v2" } })
      return new Response("123456", { headers: { "content-type": "application/json" } })
    },
  })
  const response = await secureFetch("https://mcp.example.test/rpc")
  await assert.rejects(() => response.text(), /exceeds 5 bytes/)
  assert.deepEqual(seen, ["https://mcp.example.test/rpc", "https://mcp.example.test/v2"])
  await assert.rejects(() => secureFetch("https://mcp.example.test/rpc", { body: "123456", method: "POST" }), /request body exceeds 5 bytes/)
})

test("default HTTP implementation validates the DNS used by the socket", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  try {
    const address = server.address()
    assert.equal(typeof address, "object")
    let lookups = 0
    const secureFetch = createSecureFetch({
      baseUrl: new URL(`http://localhost:${address.port}/mcp`),
      allowInsecureLoopback: true,
      maxResponseBytes: 1024,
      lookup: async (hostname) => {
        lookups++
        assert.equal(hostname, "localhost")
        return [{ address: "127.0.0.1", family: 4 }]
      },
    })
    const response = await secureFetch(`http://localhost:${address.port}/mcp`)
    assert.equal(await response.text(), "{}")
    assert.equal(lookups >= 2, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("bounds tool list pages, names, and retained descriptions", async () => {
  const bounded = await setup(config({ bounded_list: stdio("bounded-list") }), {
    "bounded-list": {
      listTools: async () => ({ tools: [
        { name: "n".repeat(257), inputSchema: { type: "object" } },
        { name: "kept", title: "t".repeat(2_000), description: "d".repeat(20_000), inputSchema: { type: "object" }, annotations: { destructiveHint: false } },
      ] }),
      callTool: async () => ({ content: [] }),
    },
  })
  assert.deepEqual([...bounded.tools.keys()], ["mcp__bounded_list__kept"])
  const retained = bounded.tools.get("mcp__bounded_list__kept")
  assert.equal(Buffer.byteLength(retained.description), 4_000)
  assert.equal(Buffer.byteLength(retained.label), 500)

  const oversized = await setup(config({ oversized: stdio("oversized") }), {
    oversized: {
      listTools: async () => ({ tools: [{ name: "huge", description: "x".repeat(1024 * 1024), inputSchema: { type: "object" } }] }),
      callTool: async () => ({ content: [] }),
    },
  })
  assert.equal(oversized.tools.size, 0)
  assert.equal(oversized.records.clients[0].closed, 1)
  assert.equal(oversized.logs.some((line) => line.includes("tools/list page exceeds")), true)

  const tooManyNames = await setup(config({ names: stdio("names", {
    policy: { allow: [], deny: [], approval: "never" },
  }) }), {
    names: {
      listTools: async () => ({ tools: Array.from({ length: 4_097 }, (_, index) => ({
        name: `denied_${index}`,
        inputSchema: { type: "object" },
      })) }),
      callTool: async () => ({ content: [] }),
    },
  })
  assert.equal(tooManyNames.tools.size, 0)
  assert.equal(tooManyNames.records.clients[0].closed, 1)
  assert.equal(tooManyNames.logs.some((line) => line.includes("distinct names")), true)
})

test("larger MCP schemas require a bounded per-server opt-in", async () => {
  const tool = (name, size) => ({ name, inputSchema: { type: "object", description: "x".repeat(size) } })
  const broad = {
    listTools: async () => ({ tools: [tool("read", 10), tool("command", 300 * 1024), tool("reconcile", 350 * 1024)] }),
  }
  const overridden = stdio("broad", { maxToolSchemaBytes: 1024 * 1024 })
  const runtime = await setup(config({ scoped: overridden, normal: stdio("broad") }), { broad })
  assert.deepEqual([...runtime.tools.keys()].sort(), ["mcp__normal__read", "mcp__scoped__command", "mcp__scoped__read", "mcp__scoped__reconcile"])
  assert.equal(runtime.logs.filter((line) => line.includes("exceeds 262144 bytes (maxToolSchemaBytes)")).length, 2)
  assert.ok(runtime.logs.every((line) => line.startsWith("tool normal/")))

  for (const invalid of [0, 1.5, 1024 * 1024 + 1, "1048576"]) {
    assert.throws(() => parseConfig(config({}, { maxToolSchemaBytes: invalid })), /defaults\.maxToolSchemaBytes/)
    assert.throws(() => parseServer("invalid", stdio("broad", { maxToolSchemaBytes: invalid }), {}), /maxToolSchemaBytes/)
  }
  const managedDefault = await setup(config({
    inherited: stdio("broad"), stricter: stdio("broad", { maxToolSchemaBytes: 256 * 1024 }), scoped: overridden,
  }, { maxToolSchemaBytes: 320 * 1024 }), { broad })
  assert.deepEqual([...managedDefault.tools.keys()].sort(), [
    "mcp__inherited__command", "mcp__inherited__read", "mcp__scoped__command", "mcp__scoped__read",
    "mcp__scoped__reconcile", "mcp__stricter__read",
  ])
  const largePage = await setup(config({ scoped: overridden }), {
    broad: { listTools: async () => ({ tools: [tool("one", 600 * 1024), tool("two", 600 * 1024)] }) },
  })
  assert.equal(largePage.tools.size, 0)
  assert.equal(largePage.records.clients[0].closed, 1)
  assert.ok(largePage.logs.some((line) => line.includes("tools/list page exceeds")))
})

test("closes a client after an invalid tool result", async () => {
  const runtime = await setup(config({ invalid: stdio("invalid") }), {
    invalid: {
      listTools: async () => ({ tools: [{ name: "bad", inputSchema: { type: "object" }, annotations: { destructiveHint: false } }] }),
      callTool: async () => ({ content: "not-an-array" }),
    },
  })
  const result = await runtime.tools.get("mcp__invalid__bad").execute("call", {}, undefined)
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /invalid result/)
  assert.equal(runtime.records.clients[0].closed, 1)
})

test("formats compatibility and binary MCP results safely", () => {
  assert.deepEqual(formatToolResult({ toolResult: { answer: 42 } }, 1024), {
    text: "{\n  \"answer\": 42\n}",
    truncated: false,
  })
  assert.equal(formatToolResult({ content: [{ type: "audio", mimeType: "audio/wav", data: "secret" }] }, 1024).text, "[audio omitted: audio/wav]")
})

test("native adapter forwards only baseline and explicitly resolved environment", async () => {
  const env = {
    HOME: "/fixture/home", LOGNAME: "fixture", PATH: "/fixture/bin", SHELL: "() { unsafe; }",
    TERM: "dumb", USER: "fixture", NODE_OPTIONS: "--inspect", UNRELATED_TOKEN: "excluded",
    SOURCE: "explicit", SOURCE_PATH: "/override/bin",
  }
  const runtime = await setup(config({ server: {
    transport: { type: "stdio", command: "server", args: ["--fixture"], cwd: "/fixture",
      env: { TOKEN: "SOURCE", PATH: "SOURCE_PATH" } },
    maxResponseBytes: 2048, closeTimeoutMs: 42,
  } }), { server: { listTools: async () => ({ tools: [] }) } }, { env })
  assert.deepEqual(runtime.records.transports[0].options, {
    command: "server", args: ["--fixture"], cwd: "/fixture",
    env: { HOME: env.HOME, LOGNAME: env.LOGNAME, PATH: env.SOURCE_PATH, TERM: env.TERM, USER: env.USER, TOKEN: env.SOURCE },
    inheritEnv: false, stderr: "pipe", maxStderrBytes: 1, maxMessageBytes: 2048, closeTimeoutMs: 42,
  })
  assert.deepEqual(runtime.records.clients[0].options, {
    name: "pi-agentbox-mcp-runtime", version: "1.0.0", capabilities: {}, requestTimeoutMs: 10_000,
  })
  assert.equal(runtime.records.clients[0].connectOptions, undefined)
  assert.equal(runtime.records.clients[0].listOptions.timeoutMs, 10_000)
})

test("native HTTP adapter disables background streams and authentication recovery", async () => {
  const runtime = await setup(config({ remote: { transport: { type: "http", url: "https://example.test/mcp" } } }), {
    "https://example.test/mcp": { listTools: async () => ({ tools: [] }) },
  })
  const { options } = runtime.records.transports[0]
  assert.equal(options.url.href, "https://example.test/mcp")
  assert.equal(options.openGetStream, false)
  assert.equal(options.maxMessageBytes, 1024 * 1024)
  assert.deepEqual(options.reconnect, { maxRetries: 0 })
  assert.equal("authProvider" in options, false)
})

test("native raw list requests retain the 100 page bound and cursor validation", async () => {
  for (const cursor of ["repeat", 42, "x".repeat(1025)]) {
    let pages = 0
    const runtime = await setup(config({ server: stdio("server") }), { server: {
      listTools: async () => { pages++; return { tools: [], nextCursor: cursor } },
    } })
    assert.equal(pages, cursor === "repeat" ? 100 : 1)
    assert.equal(runtime.tools.size, 0)
    assert.equal(runtime.records.clients[0].closed, 1)
    assert.match(runtime.logs.join("\n"), cursor === "repeat" ? /exceeded 100 pages/ : /invalid or oversized cursor/)
  }
})

for (const failure of ["401", "404", "503", "network"]) {
  test(`native raw call is dispatched once after ${failure} failure`, async () => {
    let calls = 0
    const runtime = await setup(config({ server: stdio("server") }), { server: {
      listTools: async () => ({ tools: [{ name: "mutate", inputSchema: {} }] }),
      callTool: async () => { calls++; throw new Error(failure) },
    } })
    const tool = runtime.tools.get("mcp__server__mutate")
    assert.equal((await tool.execute("call", {})).isError, true)
    assert.equal((await tool.execute("again", {})).isError, true)
    assert.equal(calls, 1)
    await runtime.handlers.get("session_shutdown")[0]()
    assert.equal(runtime.records.clients[0].closed, 1)
  })
}

test("progress cannot extend the absolute deadline and UI callback errors are isolated", async () => {
  let signal, timer, calls = 0, updates = 0
  const runtime = await setup(config({ server: stdio("server", { callTimeoutMs: 30 }) }), { server: {
    listTools: async () => ({ tools: [{ name: "wait", inputSchema: {} }] }),
    callTool: async (_params, options) => {
      calls++
      signal = options.signal
      timer = setInterval(() => options.onProgress({ progress: 1 }), 2)
      return new Promise(() => {})
    },
  } })
  try {
    const result = await runtime.tools.get("mcp__server__wait").execute("id", {}, undefined, () => { updates++; throw new Error("UI") })
    assert.match(result.content[0].text, /timed out after 30ms/)
    assert.equal(result.isError, true)
    assert.ok(updates > 0)
    assert.equal(signal.aborted, true)
    assert.equal(calls, 1)
    assert.equal(runtime.records.clients[0].closed, 1)
  } finally { clearInterval(timer) }
})

test("native close and error subscriptions invalidate the connection", async () => {
  for (const event of ["closeListener", "errorListener"]) {
    const runtime = await setup(config({ server: stdio("server") }), { server: {
      listTools: async () => ({ tools: [{ name: "tool", inputSchema: {} }] }),
      callTool: async () => { throw new Error("must not dispatch") },
    } })
    runtime.records.clients[0][event](new Error("protocol failure"))
    // Error cleanup starts asynchronously through withDeadline.
    await new Promise((resolve) => setImmediate(resolve))
    const result = await runtime.tools.get("mcp__server__tool").execute("id", {})
    assert.match(result.content[0].text, /unavailable/)
    assert.equal(runtime.records.clients[0].requests.filter(({ method }) => method === "tools/call").length, 0)
  }
})

test("connect timeout closes a native client whose connect has no signal parameter", async () => {
  const runtime = await setup(config({ server: stdio("server", { connectTimeoutMs: 10 }) }), {
    server: { connect: async () => new Promise(() => {}) },
  })
  assert.equal(runtime.tools.size, 0)
  assert.equal(runtime.records.clients[0].closed, 1)
  assert.match(runtime.logs.join("\n"), /connecting MCP server server timed out after 10ms/)
})

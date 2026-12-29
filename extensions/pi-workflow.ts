import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { spawn as nodeSpawn } from "node:child_process"
import { existsSync, promises as fs } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, isAbsolute, join } from "node:path"
import { sessionUsage, workflowTasks } from "./usage.mjs"
import { APPROVAL_ENV, APPROVAL_VERSION, createApprovalBroker } from "./pi-approval.ts"
import type { ApprovalContext } from "./pi-approval.ts"
import type { Readable, Writable } from "node:stream"
import { isExecutionTargetReport, type ExecutionTargetReport } from "./execution-target.ts"

function taskDirectory(file?: string) {
  if (!file || !isAbsolute(file)) return undefined
  return process.env.PI_RPC_PRIVATE_HISTORY === "1" ? join(dirname(file), ".tasks") : dirname(file)
}

const TODO_ENTRY = "pi-workflow.todos"
const TASK_ENTRY = "pi-workflow.tasks"
const SETTINGS_ENTRY = "pi-workflow.settings"
const DEFAULT_CONFIG_PATH = "/etc/agentbox/pi-workflow.json"
const DEFAULT_MAX_CONCURRENCY = 4
const MAX_CONCURRENCY = 100
const DEFAULT_MAX_JOBS = 8
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const DEFAULT_MAX_STEPS = 20
const MAX_CONFIG_BYTES = 1024 * 1024
const MAX_JSON_EVENT_BYTES = 1024 * 1024
const KILL_GRACE_MS = 5_000
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
const TASK_ID_RE = /^pi-workflow-[A-Za-z0-9][A-Za-z0-9._-]*$/

type Spawn = typeof nodeSpawn

export interface PiWorkflowDependencies {
  spawn?: Spawn
  readFile?: (path: string, encoding: BufferEncoding) => Promise<string>
  randomUUID?: () => string
  getPiInvocation?: (args: string[]) => { command: string; args: string[] }
}

interface TodoItem {
  id: number
  text: string
  status: "pending" | "in_progress" | "completed"
}

interface TodoState {
  version: 1
  nextId: number
  items: TodoItem[]
}

interface RoleConfig {
  provider?: string
  model?: string
  thinking?: string
  systemPrompt?: string
  maxSteps: number
}

interface WorkflowConfig {
  maxConcurrency: number
  maxJobs: number
  maxOutputBytes: number
  defaultMaxSteps: number
  roles: Record<string, RoleConfig>
}

interface TaskJob {
  role: string
  prompt: string
  resume?: string
  provider?: string
  model?: string
  skill?: string
  childPrompt?: string
}

interface TaskRecord {
  id: string
  cwd: string
  role: string
}

interface TaskState {
  version: 1
  records: TaskRecord[]
}

interface TaskResult {
  taskId: string
  role: string
  status: "completed" | "failed" | "cancelled" | "step_limit"
  exitCode: number | null
  output: string
  stderr: string
  outputTruncated: boolean
  stderrTruncated: boolean
  steps: number
  resumed: boolean
  executionTarget?: ExecutionTargetReport
}

function textResult(text: string, details: unknown, isError = false) {
  return { content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}) }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function positiveInteger(value: unknown, fallback: number, name: string, maximum: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new Error(`${name} must be an integer from 1 to ${maximum}`)
  }
  return value as number
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`)
  return value
}

function parseConfig(raw: string, path: string): WorkflowConfig {
  if (Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES) {
    throw new Error(`workflow config exceeds ${MAX_CONFIG_BYTES} bytes: ${path}`)
  }

  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    throw new Error(`invalid JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(value) || !isObject(value.roles)) throw new Error(`${path} must contain a roles object`)

  const defaultMaxSteps = positiveInteger(value.defaultMaxSteps, DEFAULT_MAX_STEPS, "defaultMaxSteps", 1_000)
  const roles: Record<string, RoleConfig> = {}
  for (const [name, candidate] of Object.entries(value.roles)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error(`invalid role name: ${name}`)
    if (!isObject(candidate)) throw new Error(`role ${name} must be an object`)
    const thinking = optionalString(candidate.thinking, `roles.${name}.thinking`)
    if (thinking && !THINKING_LEVELS.has(thinking)) {
      throw new Error(`roles.${name}.thinking must be one of ${[...THINKING_LEVELS].join(", ")}`)
    }
    roles[name] = {
      provider: optionalString(candidate.provider, `roles.${name}.provider`),
      model: optionalString(candidate.model, `roles.${name}.model`),
      thinking,
      systemPrompt: optionalString(candidate.systemPrompt, `roles.${name}.systemPrompt`),
      maxSteps: positiveInteger(candidate.maxSteps, defaultMaxSteps, `roles.${name}.maxSteps`, 1_000),
    }
  }
  if (Object.keys(roles).length === 0) throw new Error(`${path} must define at least one role`)

  return {
    maxConcurrency: positiveInteger(value.maxConcurrency, DEFAULT_MAX_CONCURRENCY, "maxConcurrency", MAX_CONCURRENCY),
    maxJobs: positiveInteger(value.maxJobs, DEFAULT_MAX_JOBS, "maxJobs", 32),
    maxOutputBytes: positiveInteger(value.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes", 1024 * 1024),
    defaultMaxSteps,
    roles,
  }
}

function currentPiInvocation(args: string[]): { command: string; args: string[] } {
  const wrapper = process.env.PI_AGENTBOX_PI_WRAPPER
  if (wrapper && isAbsolute(wrapper) && existsSync(wrapper)) return { command: wrapper, args }
  throw new Error("PI_AGENTBOX_PI_WRAPPER does not identify the managed Pi wrapper")
}

// One FIFO for the extension runtime, not one semaphore per tool invocation.
class JobLimiter {
  active = 0
  limit = DEFAULT_MAX_CONCURRENCY
  private queue: Array<() => void> = []

  get queued() { return this.queue.length }

  acquire(signal?: AbortSignal): Promise<(() => void) | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const abort = () => {
        const index = this.queue.indexOf(grant)
        if (index < 0) return
        this.queue.splice(index, 1)
        signal?.removeEventListener("abort", abort)
        resolve(undefined)
        this.drain()
      }
      const grant = () => {
        signal?.removeEventListener("abort", abort)
        this.active++
        let released = false
        resolve(() => {
          if (released) return
          released = true
          this.active--
          this.drain()
        })
      }
      this.queue.push(grant)
      signal?.addEventListener("abort", abort, { once: true })
      this.drain()
    })
  }

  setLimit(limit: number) {
    this.limit = limit
    this.drain()
  }

  private drain() {
    while (this.active < this.limit && this.queue.length) this.queue.shift()!()
  }
}

class BoundedBytes {
  private value = Buffer.alloc(0)
  private readonly limit: number
  omitted = 0

  constructor(limit: number) {
    this.limit = limit
  }

  append(chunk: Buffer | string) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (incoming.length >= this.limit) {
      this.omitted += this.value.length + incoming.length - this.limit
      this.value = incoming.subarray(incoming.length - this.limit)
      return
    }
    const excess = this.value.length + incoming.length - this.limit
    if (excess > 0) {
      this.omitted += excess
      this.value = this.value.subarray(excess)
    }
    this.value = Buffer.concat([this.value, incoming], this.value.length + incoming.length)
  }

  text() {
    return this.value.toString("utf8").replace(/^\uFFFD/, "")
  }
}

function validTodoState(value: unknown): value is TodoState {
  if (!isObject(value) || value.version !== 1 || !Number.isInteger(value.nextId) || !Array.isArray(value.items)) return false
  return value.items.every((item) => isObject(item)
    && Number.isInteger(item.id)
    && typeof item.text === "string"
    && ["pending", "in_progress", "completed"].includes(item.status as string))
}

function validTaskState(value: unknown): value is TaskState {
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.records)) return false
  return value.records.every((record) => isObject(record)
    && typeof record.id === "string"
    && typeof record.cwd === "string"
    && typeof record.role === "string")
}

export function createPiWorkflowExtension(dependencies: PiWorkflowDependencies = {}) {
  const spawn = dependencies.spawn ?? nodeSpawn
  const readFile = dependencies.readFile ?? ((path: string, encoding: BufferEncoding) => fs.readFile(path, encoding))
  const makeUUID = dependencies.randomUUID ?? randomUUID
  const getPiInvocation = dependencies.getPiInvocation ?? currentPiInvocation

  return function piWorkflow(pi: ExtensionAPI) {
    const approvals = createApprovalBroker(() => {
      // Only the policy extension's live, synchronous reply is authoritative.
      let enabled = false
      try {
        pi.events.emit("agentbox:auto-query", { reply: (value: boolean) => { enabled = value === true } })
      } catch { return false }
      return enabled
    })
    let todoState: TodoState = { version: 1, nextId: 1, items: [] }
    let taskRecords = new Map<string, TaskRecord>()
    let reservedTaskIds = new Set<string>()
    const activeResumeIds = new Set<string>()
    const limiter = new JobLimiter()
    let maxConcurrency: number | null = null
    let activeCalls = 0
    let generation = 0
    let configReadSequence = 0
    let managedMaxConcurrency = DEFAULT_MAX_CONCURRENCY
    const refreshLimit = () => limiter.setLimit(Math.min(maxConcurrency ?? managedMaxConcurrency, managedMaxConcurrency))
    const effectiveLimit = (config: WorkflowConfig) => Math.min(maxConcurrency ?? config.maxConcurrency, config.maxConcurrency)
    const loadConfig = async (path = process.env.PI_WORKFLOW_CONFIG || DEFAULT_CONFIG_PATH) => {
      const sequence = ++configReadSequence
      const startedGeneration = generation
      const config = parseConfig(await readFile(path, "utf8"), path)
      // Apply before any skill I/O. Neither an older read nor a former branch may
      // overwrite the shared cap chosen by a newer invocation.
      if (sequence === configReadSequence && startedGeneration === generation) {
        managedMaxConcurrency = config.maxConcurrency
        refreshLimit()
      }
      return config
    }

    const restoreState = (ctx: any) => {
      generation++
      maxConcurrency = null
      todoState = { version: 1, nextId: 1, items: [] }
      taskRecords = new Map()
      reservedTaskIds = new Set()
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== "custom") continue
        if (entry.customType === SETTINGS_ENTRY && isObject(entry.data) && entry.data.version === 1
          && (entry.data.maxConcurrency === null || (Number.isInteger(entry.data.maxConcurrency)
            && (entry.data.maxConcurrency as number) >= 1 && (entry.data.maxConcurrency as number) <= MAX_CONCURRENCY))) {
          maxConcurrency = entry.data.maxConcurrency as number | null
        }
        if (entry.customType === TODO_ENTRY && validTodoState(entry.data)) {
          todoState = {
            version: 1,
            nextId: entry.data.nextId,
            items: entry.data.items.map((item) => ({ ...item })),
          }
        }
        if (entry.customType === TASK_ENTRY && validTaskState(entry.data)) {
          taskRecords = new Map(entry.data.records.map((record) => [record.id, { ...record }]))
          reservedTaskIds = new Set(taskRecords.keys())
        }
      }
      refreshLimit()
    }

    const persistTodos = () => {
      pi.appendEntry<TodoState>(TODO_ENTRY, {
        version: 1,
        nextId: todoState.nextId,
        items: todoState.items.map((item) => ({ ...item })),
      })
    }

    const persistTasks = () => {
      pi.appendEntry<TaskState>(TASK_ENTRY, {
        version: 1,
        records: [...taskRecords.values()].map((record) => ({ ...record })),
      })
    }

    pi.on("session_start", async (_event, ctx) => restoreState(ctx))
    pi.on("session_tree", async (_event, ctx) => restoreState(ctx))

    pi.registerTool({
      name: "todo",
      label: "Todo",
      description: "Manage the session todo list. Use list, add, update, set_status, remove, or clear. Status is pending, in_progress, or completed.",
      promptSnippet: "todo: persist and manage a branch-aware session todo list",
      executionMode: "sequential",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: ["list", "add", "update", "set_status", "remove", "clear"] },
          id: { type: "number", minimum: 1, description: "Todo ID for update, set_status, or remove" },
          text: { type: "string", minLength: 1, maxLength: 2_000, description: "Todo text for add or update" },
          status: { type: "string", enum: ["pending", "in_progress", "completed"], description: "New status for set_status" },
        },
        required: ["action"],
      },
      async execute(_toolCallId, params: any) {
        const snapshot = () => todoState.items.map((item) => ({ ...item }))
        const format = () => todoState.items.length === 0
          ? "No todos."
          : todoState.items.map((item) => `[${item.status === "completed" ? "x" : item.status === "in_progress" ? "~" : " "}] #${item.id} ${item.text}`).join("\n")

        if (params.action === "list") return textResult(format(), { action: "list", items: snapshot() })
        if (params.action === "clear") {
          const count = todoState.items.length
          todoState = { version: 1, nextId: 1, items: [] }
          persistTodos()
          return textResult(`Cleared ${count} todo${count === 1 ? "" : "s"}.`, { action: "clear", items: [] })
        }
        if (params.action === "add") {
          const value = typeof params.text === "string" ? params.text.trim() : ""
          if (!value) return textResult("Todo text is required for add.", { action: "add", items: snapshot() }, true)
          const item: TodoItem = { id: todoState.nextId++, text: value, status: "pending" }
          todoState.items.push(item)
          persistTodos()
          return textResult(`Added todo #${item.id}: ${item.text}`, { action: "add", item: { ...item }, items: snapshot() })
        }

        if (!Number.isInteger(params.id)) return textResult(`Todo ID is required for ${params.action}.`, { action: params.action, items: snapshot() }, true)
        const index = todoState.items.findIndex((item) => item.id === params.id)
        if (index < 0) return textResult(`Todo #${params.id} was not found.`, { action: params.action, items: snapshot() }, true)
        const item = todoState.items[index]
        if (params.action === "remove") {
          todoState.items.splice(index, 1)
          persistTodos()
          return textResult(`Removed todo #${item.id}: ${item.text}`, { action: "remove", item: { ...item }, items: snapshot() })
        }
        if (params.action === "update") {
          const value = typeof params.text === "string" ? params.text.trim() : ""
          if (!value) return textResult("Todo text is required for update.", { action: "update", items: snapshot() }, true)
          item.text = value
          persistTodos()
          return textResult(`Updated todo #${item.id}: ${item.text}`, { action: "update", item: { ...item }, items: snapshot() })
        }
        if (params.action === "set_status") {
          if (!["pending", "in_progress", "completed"].includes(params.status)) {
            return textResult("A valid status is required for set_status.", { action: "set_status", items: snapshot() }, true)
          }
          item.status = params.status
          persistTodos()
          return textResult(`Todo #${item.id} is now ${item.status}.`, { action: "set_status", item: { ...item }, items: snapshot() })
        }
        return textResult(`Unknown todo action: ${params.action}`, { action: params.action, items: snapshot() }, true)
      },
    })

    pi.registerTool({
      name: "question",
      label: "Question",
      description: "Ask the user one structured multiple-choice question through the active UI, optionally allowing a custom answer.",
      promptSnippet: "question: ask the interactive user a structured question",
      executionMode: "sequential",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          question: { type: "string", minLength: 1, maxLength: 2_000 },
          options: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                label: { type: "string", minLength: 1, maxLength: 200 },
                description: { type: "string", maxLength: 500 },
              },
              required: ["label"],
            },
          },
          allowCustom: { type: "boolean", description: "Offer a free-text answer. Defaults to true." },
        },
        required: ["question", "options"],
      },
      async execute(_toolCallId, params: any, signal, _onUpdate, ctx) {
        const labels = params.options.map((option: any, index: number) => `${index + 1}. ${option.label}${option.description ? ` - ${option.description}` : ""}`)
        if (!ctx.hasUI) {
          return textResult("Question unsupported: an interactive UI is not available.", {
            status: "unsupported",
            question: params.question,
            answer: null,
          })
        }

        const allowCustom = params.allowCustom !== false
        const customChoice = `${labels.length + 1}. Other (type an answer)`
        const selected = await ctx.ui.select(params.question, allowCustom ? [...labels, customChoice] : labels, { signal })
        if (selected === undefined) {
          return textResult("User cancelled the question.", { status: "cancelled", question: params.question, answer: null })
        }
        if (allowCustom && selected === customChoice) {
          const custom = await ctx.ui.input(params.question, "Type your answer", { signal })
          if (custom === undefined || custom.trim() === "") {
            return textResult("User cancelled the question.", { status: "cancelled", question: params.question, answer: null })
          }
          return textResult(`User answered: ${custom.trim()}`, {
            status: "answered",
            question: params.question,
            answer: custom.trim(),
            custom: true,
          })
        }
        const index = labels.indexOf(selected)
        const answer = index >= 0 ? params.options[index].label : selected
        return textResult(`User selected: ${answer}`, {
          status: "answered",
          question: params.question,
          answer,
          optionIndex: index,
          custom: false,
        })
      },
    })

    pi.registerTool({
      name: "get_usage",
      label: "Session usage",
      description: "Read cumulative token counts and estimated USD cost for this session and its subagents, including per-model totals. Estimates are not provider bills or subscription quota.",
      parameters: { type: "object", properties: {}, additionalProperties: false } as any,
      async execute(_id, _params, _signal, _update, ctx) {
        const started = generation
        const usage = await sessionUsage({
          entries: ctx.sessionManager.getEntries(),
          tasks: workflowTasks(ctx.sessionManager.getBranch()),
          profile: { cwd: ctx.cwd, sessionDir: taskDirectory(ctx.sessionManager.getSessionFile()) },
        })
        if (started !== generation) return textResult("Session changed; retry usage.", {}, true)
        return textResult(`Recorded tokens and estimated USD (not billing): ${JSON.stringify(usage)}`, usage)
      },
    })

    if (process.env.PI_WORKFLOW_CHILD === "1") {
      pi.on("tool_call", async (event) => {
        if (event.toolName === "task") return { block: true, reason: "Recursive task delegation is disabled in workflow children", terminate: true }
      })
      return
    }

    pi.registerCommand("agentbox-subagents", {
      description: "Show session subagent concurrency, set an integer up to the managed cap, or reset",
      handler: async (args, ctx) => {
        const startedGeneration = generation
        let config: WorkflowConfig
        try { config = await loadConfig() } catch (error) {
          ctx.ui.notify(`Workflow config error: ${error instanceof Error ? error.message : String(error)}`, "error")
          return
        }
        if (startedGeneration !== generation) {
          ctx.ui.notify("Session or branch changed while loading subagent settings; run the command again.", "warning")
          return
        }
        const value = args.trim()
        if (value && value !== "status") {
          if (value !== "reset" && (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))
            || Number(value) < 1 || Number(value) > config.maxConcurrency)) {
            ctx.ui.notify(`Usage: /agentbox-subagents [status|1..${config.maxConcurrency}|reset]`, "error")
            return
          }
          // Check after the asynchronous config read, including calls still in preflight.
          if (!ctx.isIdle() || activeCalls || limiter.active || limiter.queued) {
            ctx.ui.notify("Subagent settings can only change while idle (no running or queued tasks).", "warning")
            return
          }
          const next = value === "reset" ? null : Number(value)
          pi.appendEntry(SETTINGS_ENTRY, { version: 1, maxConcurrency: next })
          maxConcurrency = next
          refreshLimit()
        }
        ctx.ui.notify(`Subagent concurrency: ${effectiveLimit(config)} (managed cap: ${config.maxConcurrency}; session: ${maxConcurrency ?? "default"}; running: ${limiter.active}; queued: ${limiter.queued}).`, "info")
      },
    })

    const runJob = async (
      job: TaskJob,
      config: WorkflowConfig,
      cwd: string,
      signal: AbortSignal | undefined,
      inherited: { provider?: string; model?: string; thinking?: string; sessionDir?: string },
      onProgress: (progress: { taskId: string; steps: number; output: string; outputTruncated: boolean; approvalClosed?: string }) => void,
      approvalContext: ApprovalContext,
      toolCallId: string,
    ): Promise<TaskResult> => {
      let taskId: string
      if (job.resume) {
        taskId = job.resume
      } else {
        do taskId = `pi-workflow-${makeUUID()}`
        while (reservedTaskIds.has(taskId))
        reservedTaskIds.add(taskId)
      }

      const role = config.roles[job.role]
      if (!role) {
        return {
          taskId,
          role: job.role,
          status: "failed",
          exitCode: null,
          output: `Unknown role ${job.role}. Available roles: ${Object.keys(config.roles).join(", ")}`,
          stderr: "",
          outputTruncated: false,
          stderrTruncated: false,
          steps: 0,
          resumed: Boolean(job.resume),
        }
      }

      const release = await limiter.acquire(signal)
      let ownsResume = false
      try {
        if (signal?.aborted) {
          return {
            taskId,
            role: job.role,
            status: "cancelled",
            exitCode: null,
            output: "Task cancelled before start.",
            stderr: "",
            outputTruncated: false,
            stderrTruncated: false,
            steps: 0,
            resumed: Boolean(job.resume),
          }
        }

        if (job.resume) {
          const record = taskRecords.get(taskId)
          if (!TASK_ID_RE.test(taskId) || !record || record.cwd !== cwd || record.role !== job.role) {
            return {
              taskId,
              role: job.role,
              status: "failed",
              exitCode: null,
              output: "Resume requires a task ID previously created for this role and working directory in the current session branch.",
              stderr: "",
              outputTruncated: false,
              stderrTruncated: false,
              steps: 0,
              resumed: true,
            }
          }
          if (activeResumeIds.has(taskId)) {
            return {
              taskId,
              role: job.role,
              status: "failed",
              exitCode: null,
              output: `Task ${taskId} is already being resumed by an active workflow job.`,
              stderr: "",
              outputTruncated: false,
              stderrTruncated: false,
              steps: 0,
              resumed: true,
            }
          }
          activeResumeIds.add(taskId)
          ownsResume = true
        }

        const args = ["--mode", "json", "-p", "--exclude-tools", "task"]
        if (job.resume) args.push("--session", taskId)
        else args.push("--session-id", taskId)
        if (inherited.sessionDir) args.push("--session-dir", inherited.sessionDir)
        const provider = job.provider ?? role.provider ?? inherited.provider
        const model = job.model ?? role.model ?? inherited.model
        const thinking = role.thinking ?? inherited.thinking
        if (provider) args.push("--provider", provider)
        if (model) args.push("--model", model)
        if (thinking) args.push("--thinking", thinking)
        if (role.systemPrompt) args.push("--system-prompt", role.systemPrompt)

        let invocation: { command: string; args: string[] }
        try {
          invocation = getPiInvocation(args)
        } catch (error) {
          if (job.resume) activeResumeIds.delete(taskId)
          return {
            taskId,
            role: job.role,
            status: "failed",
            exitCode: null,
            output: error instanceof Error ? error.message : String(error),
            stderr: "",
            outputTruncated: false,
            stderrTruncated: false,
            steps: 0,
            resumed: Boolean(job.resume),
          }
        }

        const stdout = new BoundedBytes(config.maxOutputBytes)
        const stderr = new BoundedBytes(config.maxOutputBytes)
        let steps = 0
        let pendingEvent = Buffer.alloc(0)
        let cancelled = false
        let stepLimited = false
        let parserFailure = ""
        let assistantStopReason = ""
        let assistantOutput = ""
        let assistantOutputTruncated = false
        // Invocation-local metadata only: never restore from resume history or use
        // this report to change cwd, filesystem scope, or authorization.
        let executionTarget: ExecutionTargetReport | undefined
        let agentStarted = false
        let agentSettled = false
        let agentSettledAborted = false
        let killTimer: ReturnType<typeof setTimeout> | undefined

        return await new Promise<TaskResult>((resolve) => {
          let settled = false
          let abort = () => {}
          let terminate = (_reason: "cancelled" | "step_limit" | "failed") => {}
          let proc: ReturnType<Spawn>
          let closeApprovals = () => {}

          const setAssistantOutput = (text: string) => {
            const bounded = new BoundedBytes(config.maxOutputBytes)
            bounded.append(text)
            assistantOutput = bounded.text()
            assistantOutputTruncated = bounded.omitted > 0
          }

          const inspectEvent = (line: Buffer) => {
            if (line.length === 0 || parserFailure) return
            try {
              const text = line.toString("utf8").trim()
              if (!text) return
              const event = JSON.parse(text)
              if (event?.type === "agent_settled") {
                agentSettled = true
                agentSettledAborted = event.aborted === true
                if (agentSettledAborted) executionTarget = undefined
              }
              if (event?.type === "agent_start") {
                // agent_end/start also brackets automatic retries and compaction
                // recovery. Preserve their report, but not a separate settled run.
                if (!agentStarted || agentSettled) executionTarget = undefined
                agentStarted = true
                agentSettled = false
                agentSettledAborted = false
              }
              if (event?.toolName === "report_execution_target" && event.parentToolCallId === undefined) {
                if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
                  // A newer attempt invalidates older metadata even when it fails.
                  executionTarget = undefined
                }
                if (event.type === "tool_execution_end" && event.isError === false) {
                  const report = event.result?.details
                  if (isExecutionTargetReport(report) && report.toolCallId === event.toolCallId && report.sessionId === taskId) {
                    executionTarget = report
                  }
                }
              }
              if (event?.type !== "message_end" || event.message?.role !== "assistant") return
              steps++
              assistantStopReason = typeof event.message.stopReason === "string" ? event.message.stopReason : ""
              const content = event.message.content
              if (typeof content === "string") setAssistantOutput(content)
              else if (Array.isArray(content)) {
                const text = content
                  .filter((part) => part?.type === "text" && typeof part.text === "string")
                  .map((part) => part.text)
                  .join("\n")
                if (text) setAssistantOutput(text)
              }
              if (typeof event.message.errorMessage === "string" && event.message.errorMessage) {
                setAssistantOutput(event.message.errorMessage)
              }
              if (steps >= role.maxSteps && event.message.stopReason === "toolUse") terminate("step_limit")
              onProgress({ taskId, steps, output: assistantOutput, outputTruncated: assistantOutputTruncated })
            } catch (error) {
              parserFailure = `Invalid JSON event from workflow child: ${error instanceof Error ? error.message : String(error)}`
              terminate("failed")
            }
          }

          const inspectChunk = (chunk: Buffer | string) => {
            if (parserFailure) return
            const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            let offset = 0
            while (offset < incoming.length) {
              const newline = incoming.indexOf(10, offset)
              const end = newline < 0 ? incoming.length : newline
              const segment = incoming.subarray(offset, end)
              if (pendingEvent.length + segment.length > MAX_JSON_EVENT_BYTES) {
                parserFailure = `Workflow child JSON event exceeds ${MAX_JSON_EVENT_BYTES} bytes`
                terminate("failed")
                return
              }
              if (segment.length > 0) pendingEvent = Buffer.concat([pendingEvent, segment])
              if (newline < 0) return
              inspectEvent(pendingEvent)
              pendingEvent = Buffer.alloc(0)
              if (parserFailure) return
              offset = newline + 1
            }
          }

          const finish = async (exitCode: number | null, spawnError?: Error) => {
            if (settled) return
            settled = true
            closeApprovals()
            if (killTimer) clearTimeout(killTimer)
            signal?.removeEventListener("abort", abort)
            if (pendingEvent.length > 0 && !parserFailure) inspectEvent(pendingEvent)
            if (job.resume) activeResumeIds.delete(taskId)
            const stdoutText = stdout.text().trim()
            let stderrText = stderr.text().trim()
            const status = cancelled || agentSettledAborted || assistantStopReason === "aborted"
              ? "cancelled"
              : stepLimited
                ? "step_limit"
                : spawnError || parserFailure || assistantStopReason === "error" || exitCode !== 0
                  ? "failed"
                  : "completed"
            // Pi 0.84 emits this expected notice when --session-id creates a child.
            // Keep all diagnostics on failures/resumes, and every unrelated warning.
            if (!job.resume && !spawnError && status === "completed") {
              const createdNotice = `Warning: No project session found with id '${taskId}'; creating a new session with that id.`
              stderrText = stderrText.split(/\r?\n/).filter((line) => line !== createdNotice).join("\n").trim()
            }
            const output = spawnError?.message || parserFailure || assistantOutput || stdoutText || stderrText || "(no output)"
            // A step-limited/killed child cannot run session_shutdown. Let the
            // parent-owned browser registry reclaim only this task's resources.
            let cleanup = Promise.resolve()
            let cleanupTimer: ReturnType<typeof setTimeout> | undefined
            try {
              pi.events.emit("agentbox:browser-child-exit", { taskId, reply: (pending: Promise<void>) => { cleanup = Promise.resolve(pending) } })
              await Promise.race([cleanup, new Promise<void>(done => { cleanupTimer = setTimeout(done, 6000) })])
            } catch { /* Browser idle timeout remains the fallback; never lose the task result. */ }
            finally { if (cleanupTimer) clearTimeout(cleanupTimer) }
            resolve({
              taskId,
              role: job.role,
              status,
              exitCode,
              output,
              stderr: stderrText,
              outputTruncated: stdout.omitted > 0 || assistantOutputTruncated,
              stderrTruncated: stderr.omitted > 0,
              steps,
              resumed: Boolean(job.resume),
              ...(status === "completed" && executionTarget ? { executionTarget } : {}),
            })
          }

          try {
            // Read the live parent state after queued jobs obtain a slot. Never
            // let an inherited shell variable enable premium billing by itself.
            let fastMode = false
            try {
              pi.events.emit("agentbox:fast-query", { reply: (value: boolean) => { fastMode = value === true } })
            } catch { fastMode = false }
            // Only the current managed browser extension can delegate its root.
            // Never let a stale shell/inherited variable join unrelated sessions.
            const childEnv: NodeJS.ProcessEnv = { ...process.env, PI_WORKFLOW_CHILD: "1", PI_WORKFLOW_FAST_MODE: fastMode ? "on" : "off", [APPROVAL_ENV]: APPROVAL_VERSION }
            delete childEnv.PI_POST_BROKER_FD // Parent-only broker channel; preserve the scoped private relay socket.
            delete childEnv.PI_BROWSER_ROOT
            delete childEnv.PI_RPC_BROWSER_EVIDENCE
            delete childEnv.PI_BROWSER_RPC_FD // Parent-only supervisor channel; fd3 may carry child approvals.
            delete childEnv.PI_BROWSER_TASK_ID
            delete childEnv.PI_BROWSER_PARENT_TASK_ID
            pi.events.emit("agentbox:browser-delegation", {
              reply: (value: Record<string, string>) => {
                if (typeof value?.PI_BROWSER_ROOT === "string" && value.PI_BROWSER_ROOT) {
                  childEnv.PI_BROWSER_ROOT = value.PI_BROWSER_ROOT
                  childEnv.PI_BROWSER_TASK_ID = taskId
                  if (typeof value.PI_BROWSER_PARENT_TASK_ID === "string") childEnv.PI_BROWSER_PARENT_TASK_ID = value.PI_BROWSER_PARENT_TASK_ID
                }
              },
            })
            proc = spawn(invocation.command, invocation.args, {
              cwd,
              env: childEnv,
              shell: false,
              stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
            })
          } catch (error) {
            finish(null, error instanceof Error ? error : new Error(String(error)))
            return
          }

          terminate = (reason: "cancelled" | "step_limit" | "failed") => {
            if (settled || cancelled || stepLimited) return
            closeApprovals()
            if (reason === "cancelled") cancelled = true
            else if (reason === "step_limit") stepLimited = true
            proc.kill("SIGTERM")
            killTimer = setTimeout(() => {
              if (!settled) proc.kill("SIGKILL")
            }, KILL_GRACE_MS)
            killTimer.unref?.()
          }

          proc.once("error", (error) => finish(null, error))
          proc.once("close", (code) => finish(code))
          try {
            proc.stdout?.on("data", (chunk: Buffer | string) => {
              stdout.append(chunk)
              inspectChunk(chunk)
            })
            proc.stderr?.on("data", (chunk: Buffer | string) => stderr.append(chunk))

            abort = () => terminate("cancelled")
            if (signal) {
              signal.addEventListener("abort", abort, { once: true })
              if (signal.aborted) abort()
            }
            if (proc.stdio?.[3] && proc.stdio?.[4]) {
              closeApprovals = approvals.attach({ input: proc.stdio[3] as Readable, output: proc.stdio[4] as Writable },
                approvalContext, { toolCallId, taskId, role: job.role }, signal, (approvalClosed) => {
                  onProgress({ taskId, steps, output: assistantOutput, outputTruncated: assistantOutputTruncated, approvalClosed })
                })
              if (settled || cancelled || stepLimited) closeApprovals()
            }
            if (!proc.stdin) {
              parserFailure = "Failed to send workflow prompt: child stdin is unavailable"
              terminate("failed")
              return
            }
            proc.stdin.once("error", (error) => {
              parserFailure = `Failed to send workflow prompt on stdin: ${error.message}`
              terminate("failed")
            })
            proc.stdin.end(job.childPrompt ?? job.prompt)
            onProgress({ taskId, steps, output: assistantOutput, outputTruncated: assistantOutputTruncated })
          } catch (error) {
            parserFailure = `Failed to initialize workflow child: ${error instanceof Error ? error.message : String(error)}`
            terminate("failed")
          }
        })
      } finally {
        if (ownsResume) activeResumeIds.delete(taskId)
        release?.()
      }
    }

    const invocationProperties = {
      provider: { type: "string", minLength: 1, maxLength: 256, description: "Child provider override; takes precedence over role then parent (per field)" },
      model: { type: "string", minLength: 1, maxLength: 256, description: "Child model override; takes precedence over role then parent (per field)" },
      skill: { type: "string", minLength: 1, maxLength: 256, description: "Discovered skill name (without /skill:); loads its full file into the child. Prompt supplies optional arguments." },
    }

    pi.registerTool({
      name: "task",
      label: "Task",
      description: `Run one child job (role + prompt or skill) or multiple bounded-parallel jobs (jobs). Roles and provider/model/thinking/systemPrompt/maxSteps settings come from PI_WORKFLOW_CONFIG (default ${DEFAULT_CONFIG_PATH}). Override provider/model per job without changing the parent. Set skill to load a discovered skill in the child; prompt then supplies optional skill arguments. Resume with a task ID returned by an earlier call on this session branch.`,
      promptSnippet: "task: delegate isolated child jobs to managed workflow roles",
      promptGuidelines: [
        "Use task to delegate independent tasks in parallel when useful; dependent tasks must wait for their prerequisites.",
        "When using task, give each child explicit context, scope, constraints, and expected outputs; children do not inherit the parent conversation.",
        "Children spawned by task share the workspace: assign disjoint write ownership and never schedule overlapping writes.",
        "After task completes, verify child summaries and resulting changes before relying on them or reporting completion.",
        "Parallel task subagents increase cost and rate-limit pressure; use only the concurrency needed, within the session-wide managed cap.",
      ],
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          ...invocationProperties,
          role: { type: "string", description: "Managed role name for single-job mode" },
          prompt: { type: "string", minLength: 1, maxLength: 100_000, description: "Child prompt for single-job mode" },
          resume: { type: "string", description: "Prior task ID to resume in single-job mode" },
          jobs: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                ...invocationProperties,
                role: { type: "string" },
                prompt: { type: "string", minLength: 1, maxLength: 100_000 },
                resume: { type: "string", description: "Prior task ID to resume" },
              },
              required: ["role"],
            },
          },
          concurrency: { type: "number", minimum: 1, maximum: MAX_CONCURRENCY, description: "Per-call parallelism, additionally bounded by the shared session limit and managed cap" },
        },
      },
      async execute(_toolCallId, params: any, signal, onUpdate, ctx) {
        activeCalls++
        const startedGeneration = generation
        try {
          const hasSingle = ["role", "prompt", "resume", "provider", "model", "skill"].some((key) => params[key] !== undefined)
          const hasJobs = params.jobs !== undefined
          if (hasSingle === hasJobs) {
            return textResult("Provide exactly one mode: role + prompt (or skill), or jobs. Put batch overrides inside each job.", { results: [] }, true)
          }

          const configPath = process.env.PI_WORKFLOW_CONFIG || DEFAULT_CONFIG_PATH
          let config: WorkflowConfig
          try {
            config = await loadConfig(configPath)
          } catch (error) {
            return textResult(`Workflow config error: ${error instanceof Error ? error.message : String(error)}`, {
              configPath,
              results: [],
            }, true)
          }

          let jobs: TaskJob[]
          try {
            const candidates = hasSingle ? [params] : params.jobs
            if (!Array.isArray(candidates) || candidates.length === 0) throw new Error("jobs must be a non-empty array")
            if (candidates.length > config.maxJobs) throw new Error(`Too many jobs: ${candidates.length}; managed maximum is ${config.maxJobs}.`)
            // Validate the entire batch before reading skills or starting any children.
            jobs = candidates.map((candidate, index) => {
              if (!isObject(candidate)) throw new Error(`Job ${index + 1} must be an object`)
              const field = (name: string, max: number): string | undefined => {
                const value = candidate[name]
                if (value === undefined) return undefined
                if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
                  throw new Error(`Job ${index + 1} ${name} must be a non-empty string of at most ${max} characters without NUL`)
                }
                if (["provider", "model", "skill"].includes(name) && (value !== value.trim() || /[\r\n]/.test(value) || value.startsWith("-"))) {
                  throw new Error(`Job ${index + 1} ${name} must not contain surrounding whitespace, newlines, or a leading dash`)
                }
                return value
              }
              const role = field("role", 64)
              const prompt = field("prompt", 100_000)
              const skill = field("skill", 256)
              if (!role || (!prompt && !skill)) throw new Error(`Job ${index + 1} requires role and prompt or skill`)
              return { role, prompt: prompt ?? "", skill, provider: field("provider", 256), model: field("model", 256), resume: field("resume", 256) }
            })
            const escapeAttribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            for (const job of jobs) {
              if (!job.skill) continue
              // Use Pi's current discovery/trust/collision decisions, not a second filesystem scan.
              const command = pi.getCommands().find((item) => item.source === "skill" && item.name === `skill:${job.skill}`)
              if (!command) throw new Error(`Unknown or unavailable skill: ${job.skill}. Use a discovered skill name without /skill:.`)
              const path = command.sourceInfo.path
              if (!isAbsolute(path)) throw new Error(`Skill ${job.skill} has no absolute source path`)
              const content = await readFile(path, "utf8")
              if (!content.trim() || Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) throw new Error(`Skill ${job.skill} must be non-empty and at most ${MAX_CONFIG_BYTES} bytes`)
              // Send actual content, not a slash command that child settings could leave unexpanded.
              job.childPrompt = `<skill name="${escapeAttribute(job.skill)}" location="${escapeAttribute(path)}">\nFollow these already-loaded skill instructions; do not re-read the skill file. Relative paths in this skill resolve against: ${dirname(path)}\n\n${content}\n</skill>${job.prompt ? `\n\nUser: ${job.prompt}` : ""}`
            }
          } catch (error) {
            return textResult(`Invalid task: ${error instanceof Error ? error.message : String(error)}`, { configPath, results: [] }, true)
          }
          if (startedGeneration !== generation) {
            return textResult("Session or branch changed while preparing tasks; retry on the current branch.", { configPath, results: [] }, true)
          }
          const requested = Number.isInteger(params.concurrency) ? params.concurrency : config.maxConcurrency
          const concurrency = Math.max(1, Math.min(requested, effectiveLimit(config), limiter.limit, jobs.length))
          // Route children alongside the persisted parent, including custom RPC storage.
          // Ephemeral sessions (and older contexts without this API) keep Pi's defaults.
          const sessionFile = ctx.sessionManager.getSessionFile?.()
          const inherited = {
            sessionDir: taskDirectory(sessionFile),
            provider: typeof ctx.model?.provider === "string" ? ctx.model.provider : undefined,
            model: typeof ctx.model?.id === "string" ? ctx.model.id : undefined,
            thinking: typeof ctx.thinkingLevel === "string" ? ctx.thinkingLevel : undefined,
          }
          const results: TaskResult[] = new Array(jobs.length)
          const progress = jobs.map((job) => ({ role: job.role, prompt: job.prompt, resumed: Boolean(job.resume), provider: job.provider, model: job.model, skill: job.skill, taskId: job.resume, status: "queued" } as Record<string, unknown>))
          let next = 0
          let completed = 0
          const publish = () => {
            // UI observers must not strand a running child or release its permit early.
            try {
              onUpdate?.(textResult(`${completed}/${jobs.length} child jobs finished.`, {
                configPath,
                concurrency,
                jobs: progress.map((job) => ({ ...job })),
                results: results.filter(Boolean),
              }) as any)
            } catch { /* Progress is best-effort; final results remain authoritative. */ }
          }
          publish()
          const workers = Array.from({ length: concurrency }, async () => {
            while (true) {
              const index = next++
              if (index >= jobs.length) return
              results[index] = await runJob(jobs[index], config, ctx.cwd, signal, inherited, (update) => {
                progress[index] = { ...progress[index], ...update, status: "running" }
                publish()
              }, ctx, _toolCallId)
              progress[index] = { ...progress[index], ...results[index] }
              completed++
              publish()
            }
          })
          await Promise.all(workers)

          let changed = false
          for (const result of results) {
            if (!result.taskId || result.resumed || result.status === "cancelled") continue
            taskRecords.set(result.taskId, { id: result.taskId, cwd: ctx.cwd, role: result.role })
            changed = true
          }
          if (changed) persistTasks()

          const formatted = results.map((result) => {
            const truncation = result.outputTruncated || result.stderrTruncated ? " (captured output truncated)" : ""
            return `### ${result.role} [${result.taskId || "no task ID"}] ${result.status}${truncation}\n\n${result.output}`
          }).join("\n\n---\n\n")
          const failed = results.filter((result) => result.status !== "completed").length
          return textResult(`${jobs.length - failed}/${jobs.length} child jobs completed.\n\n${formatted}`, {
            configPath,
            concurrency,
            jobs: progress,
            results,
          }, failed === results.length)
        } finally {
          activeCalls--
        }
      },
    })
  }
}

export default createPiWorkflowExtension()

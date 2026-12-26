import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { ARTIFACT_ENV, CHILD_ENV, registerChildReporter } from "./child-reporter.ts";
import { showFleet, updateFleetWidget, type FleetChild, type FleetStatus } from "./fleet.ts";
import { mapWithConcurrency, normalizeRequest, type DelegateRequest } from "./request.ts";

const KILL_GRACE_MS = 5_000;
const WIDGET_KEY = "generic-subagents-fleet";

const taskSchema = Type.Object({
  task: Type.String({ minLength: 1, description: "Complete instruction for one generic child agent." }),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Readable child name, used in Fleet and terminal title." })),
  cwd: Type.Optional(Type.String({ description: "Working directory for this child." })),
});
const delegateSchema = Type.Object({
  task: Type.Optional(Type.String({ minLength: 1, description: "Instruction for one generic child agent." })),
  tasks: Type.Optional(Type.Array(taskSchema, { minItems: 1, maxItems: 8, description: "Independent tasks to run in parallel." })),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Readable name for a single child." })),
  cwd: Type.Optional(Type.String({ description: "Default working directory for child agents." })),
  model: Type.Optional(Type.String({ description: "Model override. By default children use the parent model." })),
  mode: Type.Optional(StringEnum(["headless", "terminal"] as const, { description: "headless returns the result here; terminal opens a persistent Windows Terminal tab." })),
  maxConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, description: "Maximum simultaneous children. Default: 4." })),
});
type DelegateParams = Static<typeof delegateSchema>;

interface ChildResult {
  index: number;
  label: string;
  task: string;
  cwd: string;
  status: FleetStatus;
  output: string;
  stderr: string;
  exitCode: number | null;
  sessionId?: string;
}
interface DelegateDetails { children: ChildResult[] }
interface TerminalArtifact { status?: FleetStatus; activity?: string; output?: string; stderr?: string; completionId?: number }

function childPrompt(task: string): string {
  return [
    "You are a general-purpose delegated child agent with a fresh context.",
    "Execute the assigned task directly. Follow all project instructions in the working directory.",
    "Do not delegate to other agents. In your final answer, report the work completed, relevant evidence, and any blocker.",
    "", "Assigned task:", task,
  ].join("\n");
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const bunVirtual = currentScript !== undefined && (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !bunVirtual && fs.existsSync(currentScript)) return { command: process.execPath, args: [currentScript, ...args] };
  return /^(node|bun)(\.exe)?$/.test(path.basename(process.execPath).toLowerCase()) ? { command: "pi", args } : { command: process.execPath, args };
}

function assistantText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return undefined;
  const text = candidate.content.flatMap((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? [(part as { text?: unknown }).text] : [])
    .filter((value): value is string => typeof value === "string").join("\n");
  return text || undefined;
}
function assistantActivity(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { role?: unknown; content?: unknown });
  if (content.role !== "assistant" || !Array.isArray(content.content)) return undefined;
  const tools = content.content.flatMap((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall" ? [(part as { name?: unknown }).name] : [])
    .filter((name): name is string => typeof name === "string");
  return tools.length ? `Using ${tools.join(", ")}` : undefined;
}
function truncateOutput(text: string): string {
  const result = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  return result.truncated ? `${result.content}\n\n[Output truncated.]` : result.content;
}
function formatResults(results: ChildResult[]): string {
  return results.map((result) => {
    if (result.status === "running" || result.status === "starting") {
      return `## ${result.label} (terminal started)\n\nSession: \`${result.sessionId}\`\n\nUse \`/subagents\` to inspect its live progress and session ID.`;
    }
    const output = result.output || (result.stderr ? `stderr:\n${result.stderr}` : "(no output)");
    return `## ${result.label}${result.status === "completed" ? "" : ` (${result.status})`}\n\n${truncateOutput(output)}`;
  }).join("\n\n---\n\n");
}

async function runHeadless(index: number, label: string, task: string, cwd: string, model: string | undefined, signal: AbortSignal, progress: (update: Partial<ChildResult> & { activity?: string }) => void): Promise<ChildResult> {
  if (signal.aborted) return { index, label, task, cwd, status: "aborted", output: "", stderr: "", exitCode: null };
  const args = ["--mode", "json", "-p", "--no-session"];
  if (model) args.push("--model", model);
  args.push(childPrompt(task));
  return new Promise((resolve) => {
    let stderr = ""; let output = ""; let buffer = ""; let aborted = false; let settled = false; let killTimer: ReturnType<typeof setTimeout> | undefined;
    const invocation = getPiInvocation(args);
    let child: ReturnType<typeof spawn>;
    const abort = () => { aborted = true; if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS); } };
    const finish = (status: FleetStatus, exitCode: number | null) => {
      if (settled) return; settled = true; if (killTimer) clearTimeout(killTimer); signal.removeEventListener("abort", abort);
      resolve({ index, label, task, cwd, status, output, stderr, exitCode });
    };
    try { child = spawn(invocation.command, invocation.args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, [CHILD_ENV]: "1" } }); }
    catch (error) { stderr = error instanceof Error ? error.message : String(error); finish("failed", null); return; }
    const parse = (line: string) => {
      try {
        const event = JSON.parse(line) as { type?: unknown; message?: unknown };
        if (event.type !== "message_end") return;
        const activity = assistantActivity(event.message); if (activity) progress({ activity });
        const text = assistantText(event.message); if (text) { output = text; progress({ output, activity: `Report: ${text.replace(/\s+/g, " ").slice(0, 100)}` }); }
      } catch { /* ignore malformed JSONL */ }
    };
    child.stdout?.on("data", (chunk: Buffer) => { const lines = (buffer + chunk.toString()).split("\n"); buffer = lines.pop() ?? ""; lines.forEach(parse); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => { stderr += error.message; finish(aborted ? "aborted" : "failed", null); });
    child.on("close", (code, termination) => { if (buffer) parse(buffer); finish(aborted ? "aborted" : code === 0 && !termination ? "completed" : "failed", code); });
    signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
  });
}

function launchTerminal(label: string, task: string, cwd: string, model: string | undefined, sessionDir: string, sessionId: string, artifactFile: string): Promise<void> {
  if (process.platform !== "win32") return Promise.reject(new Error("terminal mode currently requires Windows Terminal on Windows."));
  fs.mkdirSync(path.dirname(artifactFile), { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  const args = ["--session-dir", sessionDir, "--session-id", sessionId, "--name", label];
  if (model) args.push("--model", model);
  args.push(childPrompt(task));
  const pi = getPiInvocation(args);
  return new Promise((resolve, reject) => {
    const terminal = spawn("wt.exe", ["new-tab", "--title", label, "--suppressApplicationTitle", "-d", cwd, pi.command, ...pi.args], {
      detached: true, stdio: "ignore", env: { ...process.env, [CHILD_ENV]: "1", [ARTIFACT_ENV]: artifactFile, PI_GENERIC_SUBAGENT_LABEL: label },
    });
    terminal.once("error", reject);
    terminal.once("spawn", () => { terminal.unref(); resolve(); });
  });
}

export default function registerGenericSubagents(pi: ExtensionAPI): void {
  if (process.env[CHILD_ENV] === "1") { registerChildReporter(pi); return; }

  const fleet = new Map<string, FleetChild>();
  const listeners = new Set<() => void>();
  const deliveredCompletionByChild = new Map<string, number>();
  const pendingTerminalHandoffs: FleetChild[] = [];
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  let uiContext: ExtensionContext | undefined;
  let poller: ReturnType<typeof setInterval> | undefined;
  const children = () => [...fleet.values()].sort((a, b) => b.startedAt - a.startedAt || a.index - b.index);
  const refresh = () => { if (uiContext) updateFleetWidget(uiContext, children()); for (const listener of listeners) listener(); };
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
  const flushTerminalHandoffs = () => {
    handoffTimer = undefined;
    const completed = pendingTerminalHandoffs.splice(0);
    if (completed.length === 0) return;
    const reports = completed.map((child) => [
      `## Terminal child completed: ${child.label}`,
      `Session: ${child.sessionId ?? "unknown"}`,
      child.output || (child.stderr ? `stderr:\n${child.stderr}` : "No final report was captured."),
    ].join("\n\n")).join("\n\n---\n\n");
    pi.sendMessage({
      customType: "generic-subagent-completion",
      content: `Terminal child result(s) arrived. Assess the reports and continue the user's work when appropriate.\n\n${reports}`,
      display: true,
      details: { children: completed.map((child) => ({ label: child.label, sessionId: child.sessionId, status: child.status })) },
    }, { triggerTurn: true, deliverAs: "followUp" });
  };
  const queueTerminalHandoff = (child: FleetChild, completionId: number) => {
    if ((deliveredCompletionByChild.get(child.id) ?? 0) >= completionId) return;
    deliveredCompletionByChild.set(child.id, completionId);
    pendingTerminalHandoffs.push({ ...child });
    if (!handoffTimer) handoffTimer = setTimeout(flushTerminalHandoffs, 750);
  };
  const pollArtifacts = () => {
    for (const child of fleet.values()) {
      if (!child.artifactFile) continue;
      try {
        const update = JSON.parse(fs.readFileSync(child.artifactFile, "utf8")) as TerminalArtifact;
        if (update.status) child.status = update.status;
        if (update.activity) child.activity = update.activity;
        if (update.output !== undefined) child.output = update.output;
        if (update.stderr !== undefined) child.stderr = update.stderr;
        if ((child.status === "completed" || child.status === "aborted") && Number.isInteger(update.completionId) && update.completionId! > 0) {
          queueTerminalHandoff(child, update.completionId!);
        }
      } catch { /* artifact is not written yet or is being atomically replaced */ }
    }
    refresh();
  };
  const ensurePoller = () => { if (!poller) poller = setInterval(pollArtifacts, 500); };

  pi.registerCommand("subagents", { description: "Inspect active and recent subagents", handler: async (_args, ctx) => { uiContext = ctx; await showFleet(ctx, children, subscribe); } });
  pi.on("session_shutdown", (_event, ctx) => {
    if (poller) clearInterval(poller);
    if (handoffTimer) clearTimeout(handoffTimer);
    poller = undefined;
    handoffTimer = undefined;
    if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
  });

  pi.registerTool({
    name: "subagent", label: "Subagent",
    description: "Run general-purpose subagents. mode=headless returns results here; mode=terminal opens named persistent Windows Terminal subagent sessions.",
    promptSnippet: "Run independent work with fresh general-purpose subagents, headlessly or in named terminal sessions.",
    promptGuidelines: ["Use subagent for independent work that benefits from fresh context or parallel execution.", "Give every subagent task complete scope and expected output; subagents do not receive this chat.", "Use subagent mode terminal when the user wants a visible, persistent named Pi session."],
    parameters: delegateSchema,
    async execute(_id, params: DelegateParams, signal, onUpdate, ctx) {
      uiContext = ctx;
      const request = normalizeRequest(params as DelegateRequest);
      const model = request.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
      const runId = randomUUID(); const baseCwd = request.cwd ? path.resolve(ctx.cwd, request.cwd) : ctx.cwd;
      const results: Array<ChildResult | undefined> = new Array(request.tasks.length);
      const emit = () => { refresh(); onUpdate?.({ content: [{ type: "text", text: `Subagents: ${results.filter(Boolean).length}/${results.length} finished.` }], details: { children: results.filter((item): item is ChildResult => item !== undefined) } }); };
      for (let index = 0; index < request.tasks.length; index++) {
        const item = request.tasks[index]; const cwd = item.cwd ? path.resolve(baseCwd, item.cwd) : baseCwd;
        const label = item.label ?? `Child ${index + 1} · ${item.task.replace(/\s+/g, " ").slice(0, 40)}`;
        const id = `${runId}:${index}`; const sessionId = `delegate-${runId.slice(0, 8)}-${index + 1}`;
        const artifactFile = path.join(cwd, ".pi", "generic-subagents", "runs", sessionId, "status.json");
        fleet.set(id, { id, index, label, task: item.task, cwd, mode: request.mode, status: "starting", startedAt: Date.now(), activity: request.mode === "terminal" ? "Opening Windows Terminal" : "Waiting for a concurrency slot", output: "", stderr: "", ...(request.mode === "terminal" ? { sessionId, artifactFile } : {}) });
      }
      emit();
      const childSignal = signal ?? new AbortController().signal;
      const completed = await mapWithConcurrency(request.tasks, request.maxConcurrency, async (item, index) => {
        const child = fleet.get(`${runId}:${index}`)!;
        if (request.mode === "terminal") {
          const sessionDir = path.join(child.cwd, ".pi", "generic-subagents", "sessions");
          try { await launchTerminal(child.label, child.task, child.cwd, model, sessionDir, child.sessionId!, child.artifactFile!); child.status = "running"; child.activity = "Terminal open; waiting for Pi"; ensurePoller(); }
          catch (error) { child.status = "failed"; child.stderr = error instanceof Error ? error.message : String(error); child.activity = "Failed to open terminal"; }
          const result: ChildResult = { index, label: child.label, task: child.task, cwd: child.cwd, status: child.status, output: child.output, stderr: child.stderr, exitCode: null, sessionId: child.sessionId };
          results[index] = result; emit(); return result;
        }
        child.status = "running"; child.activity = "Starting Pi child session"; emit();
        const result = await runHeadless(index, child.label, item.task, child.cwd, model, childSignal, (update) => { if (update.output !== undefined) child.output = update.output; if (update.activity) child.activity = update.activity; emit(); });
        child.status = result.status; child.output = result.output; child.stderr = result.stderr; child.activity = result.status === "completed" ? "Finished" : result.status; results[index] = result; emit(); return result;
      });
      const failed = completed.some((item) => item.status === "failed" || item.status === "aborted");
      return { content: [{ type: "text", text: formatResults(completed) }], details: { children: completed } satisfies DelegateDetails, ...(failed ? { isError: true } : {}) };
    },
  });
}

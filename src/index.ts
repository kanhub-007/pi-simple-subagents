import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { showFleet, updateFleetWidget, type FleetChild } from "./fleet.ts";
import { mapWithConcurrency, normalizeRequest, type DelegateRequest } from "./request.ts";

const CHILD_ENV = "PI_GENERIC_SUBAGENT_CHILD";
const KILL_GRACE_MS = 5_000;

const taskSchema = Type.Object({
  task: Type.String({ minLength: 1, description: "Complete instruction for one generic child agent." }),
  cwd: Type.Optional(Type.String({ description: "Working directory for this child." })),
});

const delegateSchema = Type.Object({
  task: Type.Optional(Type.String({ minLength: 1, description: "Instruction for one generic child agent." })),
  tasks: Type.Optional(Type.Array(taskSchema, { minItems: 1, maxItems: 8, description: "Independent tasks to run in parallel." })),
  cwd: Type.Optional(Type.String({ description: "Default working directory for child agents." })),
  model: Type.Optional(Type.String({ description: "Model override. By default children use the parent model." })),
  maxConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, description: "Maximum simultaneous children. Default: 4." })),
});

type DelegateParams = Static<typeof delegateSchema>;

type ChildStatus = "completed" | "failed" | "aborted";

interface ChildResult {
  index: number;
  task: string;
  cwd: string;
  status: ChildStatus;
  output: string;
  stderr: string;
  exitCode: number | null;
  signal?: string;
}

interface DelegateDetails {
  children: ChildResult[];
}

function childPrompt(task: string): string {
  return [
    "You are a general-purpose delegated child agent with a fresh context.",
    "Execute the assigned task directly. Follow all project instructions in the working directory.",
    "Do not delegate to other agents. In your final answer, report the work completed, relevant evidence, and any blocker.",
    "",
    "Assigned task:",
    task,
  ].join("\n");
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript !== undefined
    && (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const executable = path.basename(process.execPath).toLowerCase();
  return /^(node|bun)(\.exe)?$/.test(executable)
    ? { command: "pi", args }
    : { command: process.execPath, args };
}

function assistantText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return undefined;
  return candidate.content
    .flatMap((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text"
      ? [(part as { text?: unknown }).text]
      : [])
    .filter((text): text is string => typeof text === "string")
    .join("\n") || undefined;
}

function assistantActivity(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return undefined;
  const tools = candidate.content
    .flatMap((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall"
      ? [(part as { name?: unknown }).name]
      : [])
    .filter((name): name is string => typeof name === "string");
  return tools.length > 0 ? `Using ${tools.join(", ")}` : undefined;
}

function truncateOutput(text: string): string {
  const truncated = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  if (!truncated.truncated) return truncated.content;
  return `${truncated.content}\n\n[Output truncated. Full child output is retained in tool details.]`;
}

function formatResults(results: ChildResult[]): string {
  return results.map((result) => {
    const heading = results.length === 1 ? "Child" : `Child ${result.index + 1}`;
    const suffix = result.status === "completed" ? "" : ` (${result.status})`;
    const output = result.output || (result.stderr ? `stderr:\n${result.stderr}` : "(no output)");
    return `## ${heading}${suffix}\n\n${truncateOutput(output)}`;
  }).join("\n\n---\n\n");
}

async function runChild(
  index: number,
  task: string,
  cwd: string,
  model: string | undefined,
  signal: AbortSignal,
  onProgress: (progress: { output?: string; activity?: string }) => void,
): Promise<ChildResult> {
  if (signal.aborted) {
    return { index, task, cwd, status: "aborted", output: "", stderr: "", exitCode: null };
  }

  const args = ["--mode", "json", "-p", "--no-session"];
  if (model) args.push("--model", model);
  args.push(childPrompt(task));

  return new Promise((resolve) => {
    const invocation = getPiInvocation(args);
    let stderr = "";
    let finalOutput = "";
    let lineBuffer = "";
    let wasAborted = signal.aborted;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (status: ChildStatus, exitCode: number | null, terminationSignal?: string) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      signal.removeEventListener("abort", abort);
      resolve({ index, task, cwd, status, output: finalOutput, stderr, exitCode, ...(terminationSignal ? { signal: terminationSignal } : {}) });
    };

    let child: ReturnType<typeof spawn>;
    const abort = () => {
      wasAborted = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };

    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, [CHILD_ENV]: "1" },
      });
    } catch (error) {
      stderr = error instanceof Error ? error.message : String(error);
      finish("failed", null);
      return;
    }

    const processLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line) as { type?: unknown; message?: unknown };
        if (event.type !== "message_end") return;
        const activity = assistantActivity(event.message);
        if (activity !== undefined) onProgress({ activity });
        const text = assistantText(event.message);
        if (text !== undefined) {
          finalOutput = text;
          onProgress({ output: text, activity: `Report: ${text.replace(/\s+/g, " ").trim().slice(0, 100)}` });
        }
      } catch {
        // Child stdout is expected to be JSONL. Ignore malformed progress lines.
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const lines = (lineBuffer + chunk.toString()).split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      stderr += error.message;
      finish(wasAborted ? "aborted" : "failed", null);
    });
    child.on("close", (exitCode, terminationSignal) => {
      if (lineBuffer) processLine(lineBuffer);
      const status: ChildStatus = wasAborted ? "aborted" : exitCode === 0 && !terminationSignal ? "completed" : "failed";
      finish(status, exitCode, terminationSignal ?? undefined);
    });

    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export default function registerGenericSubagents(pi: ExtensionAPI): void {
  // The child inherits installed packages. Do not expose delegate inside it.
  if (process.env[CHILD_ENV] === "1") return;

  const fleet = new Map<string, FleetChild>();
  const fleetListeners = new Set<() => void>();
  const fleetChildren = () => [...fleet.values()].sort((a, b) => b.startedAt - a.startedAt || a.index - b.index);
  const notifyFleetListeners = () => {
    for (const listener of fleetListeners) listener();
  };
  const subscribeFleet = (listener: () => void) => {
    fleetListeners.add(listener);
    return () => fleetListeners.delete(listener);
  };

  pi.registerCommand("delegates", {
    description: "Inspect active and recent delegated child agents",
    handler: async (_args, ctx) => showFleet(ctx, fleetChildren, subscribeFleet),
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.setWidget("generic-subagents-fleet", undefined);
  });

  pi.registerTool({
    name: "delegate",
    label: "Delegate",
    description: "Run one generic child agent, or several independent generic child agents in parallel. Give each child a complete task; do not use overlapping write tasks.",
    promptSnippet: "Delegate independent work to fresh generic child agents, singly or in parallel.",
    promptGuidelines: [
      "Use delegate for independent work that benefits from a fresh context or parallel execution.",
      "When delegate runs parallel write tasks, assign non-overlapping files or directories to each child.",
      "Give every delegate task a complete goal, scope, constraints, and expected result because children start with no chat history.",
    ],
    parameters: delegateSchema,
    async execute(_toolCallId, params: DelegateParams, signal, onUpdate, ctx) {
      const request = normalizeRequest(params as DelegateRequest);
      const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const results: Array<ChildResult | undefined> = new Array(request.tasks.length);
      const baseCwd = request.cwd ? path.resolve(ctx.cwd, request.cwd) : ctx.cwd;
      const runId = randomUUID();

      const emitUpdate = () => {
        const active = results.filter((result) => result === undefined).length;
        const completed = results.length - active;
        updateFleetWidget(ctx, fleetChildren());
        notifyFleetListeners();
        onUpdate?.({
          content: [{ type: "text", text: `Delegating: ${completed}/${results.length} finished, ${active} active.` }],
          details: { children: results.filter((result): result is ChildResult => result !== undefined) },
        });
      };

      for (let index = 0; index < request.tasks.length; index++) {
        const item = request.tasks[index];
        const cwd = item.cwd ? path.resolve(baseCwd, item.cwd) : baseCwd;
        fleet.set(`${runId}:${index}`, {
          id: `${runId}:${index}`, index, task: item.task, cwd, status: "starting", startedAt: Date.now(), activity: "Waiting for a concurrency slot", output: "", stderr: "",
        });
      }
      emitUpdate();
      const childSignal = signal ?? new AbortController().signal;
      const completed = await mapWithConcurrency(request.tasks, request.maxConcurrency, async (item, index) => {
        const childCwd = item.cwd ? path.resolve(baseCwd, item.cwd) : baseCwd;
        const fleetId = `${runId}:${index}`;
        const child = fleet.get(fleetId)!;
        child.status = "running";
        child.activity = "Starting Pi child session";
        emitUpdate();
        const result = await runChild(index, item.task, childCwd, request.model ?? parentModel, childSignal, (progress) => {
          if (progress.output !== undefined) child.output = progress.output;
          if (progress.activity !== undefined) child.activity = progress.activity;
          emitUpdate();
        });
        child.status = result.status;
        child.output = result.output;
        child.stderr = result.stderr;
        child.activity = result.status === "completed" ? "Finished" : result.status;
        results[index] = result;
        emitUpdate();
        return result;
      });

      const details: DelegateDetails = { children: completed };
      const failed = completed.some((result) => result.status !== "completed");
      return {
        content: [{ type: "text", text: formatResults(completed) }],
        details,
        ...(failed ? { isError: true } : {}),
      };
    },
  });
}

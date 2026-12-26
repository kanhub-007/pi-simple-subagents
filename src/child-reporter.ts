import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const CHILD_ENV = "PI_GENERIC_SUBAGENT_CHILD";
export const ARTIFACT_ENV = "PI_GENERIC_SUBAGENT_ARTIFACT";

interface ChildArtifact {
  label: string;
  status: "running" | "completed" | "aborted";
  activity: string;
  output: string;
  completionId: number;
  updatedAt: number;
}

function assistantText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return undefined;
  const text = candidate.content.flatMap((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text"
    ? [(part as { text?: unknown }).text] : []).filter((value): value is string => typeof value === "string").join("\n");
  return text || undefined;
}

function writeArtifact(file: string, value: ChildArtifact): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), "utf8");
  fs.renameSync(temporary, file);
}

export function registerChildReporter(pi: ExtensionAPI): void {
  const artifactFile = process.env[ARTIFACT_ENV];
  if (!artifactFile) return;
  const state: ChildArtifact = {
    label: process.env.PI_GENERIC_SUBAGENT_LABEL ?? "Terminal child",
    status: "running",
    activity: "Starting Pi session",
    output: "",
    completionId: 0,
    updatedAt: Date.now(),
  };
  const publish = () => {
    state.updatedAt = Date.now();
    try {
      fs.mkdirSync(path.dirname(artifactFile), { recursive: true });
      writeArtifact(artifactFile, state);
    } catch {
      // Monitoring must not prevent the interactive child from working.
    }
  };

  publish();
  pi.on("agent_start", () => { state.status = "running"; state.activity = "Thinking"; publish(); });
  pi.on("tool_execution_start", (event) => { state.activity = `Using ${event.toolName}`; publish(); });
  pi.on("message_end", (event) => {
    const text = assistantText(event.message);
    if (text) { state.output = text; state.activity = `Report: ${text.replace(/\s+/g, " ").slice(0, 100)}`; publish(); }
  });
  pi.on("agent_settled", (event) => {
    state.completionId++;
    state.status = event.aborted ? "aborted" : "completed";
    state.activity = event.aborted ? "Aborted" : "Finished (terminal remains open for follow-up)";
    publish();
  });
}

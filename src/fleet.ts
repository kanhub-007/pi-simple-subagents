import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type FleetStatus = "starting" | "running" | "completed" | "failed" | "aborted";

export interface FleetChild {
  id: string;
  index: number;
  task: string;
  label: string;
  cwd: string;
  status: FleetStatus;
  mode: "headless" | "terminal";
  sessionId?: string;
  artifactFile?: string;
  startedAt: number;
  activity: string;
  output: string;
  stderr: string;
}

const displayStatus = (status: FleetStatus): string => ({
  starting: "● starting",
  running: "● running",
  completed: "✓ completed",
  failed: "✗ failed",
  aborted: "■ aborted",
})[status];

const statusColor = (status: FleetStatus): "accent" | "success" | "error" | "muted" => {
  if (status === "completed") return "success";
  if (status === "failed") return "error";
  if (status === "aborted") return "muted";
  return "accent";
};

function oneLine(text: string, limit = 100): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line || "(no activity yet)";
}

export function updateFleetWidget(ctx: ExtensionContext, children: Iterable<FleetChild>): void {
  if (!ctx.hasUI) return;
  const all = [...children];
  const running = all.filter((child) => child.status === "running");
  const queued = all.filter((child) => child.status === "starting");
  const active = [...running, ...queued];
  if (active.length === 0) {
    ctx.ui.setWidget("generic-subagents-fleet", undefined);
    return;
  }
  const summary = [`${running.length} active`, ...(queued.length > 0 ? [`${queued.length} queued`] : [])].join(" · ");
  const lines = [ctx.ui.theme.fg("accent", `Delegates · ${summary}`), ...active.slice(0, 4).map((child) => {
    const task = oneLine(child.label, 72);
    return `${ctx.ui.theme.fg("accent", "●")} ${task} ${ctx.ui.theme.fg("dim", `— ${oneLine(child.activity, 52)}`)}`;
  })];
  if (active.length > 4) lines.push(ctx.ui.theme.fg("dim", `+${active.length - 4} more`));
  lines.push(ctx.ui.theme.fg("dim", "Run /delegates to inspect · Esc returns to main Pi"));
  ctx.ui.setWidget("generic-subagents-fleet", lines);
}

export async function showFleet(
  ctx: ExtensionContext,
  children: () => FleetChild[],
  subscribe: (listener: () => void) => () => void,
): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("/delegates requires Pi's interactive TUI.", "warning");
    return;
  }

  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    let selected = 0;
    let detail = false;
    let cachedWidth: number | undefined;
    let cachedLines: string[] | undefined;

    const invalidate = () => {
      cachedWidth = undefined;
      cachedLines = undefined;
    };
    const current = () => children();
    const selectedChild = () => current()[Math.min(selected, Math.max(0, current().length - 1))];
    const unsubscribe = subscribe(() => {
      invalidate();
      tui.requestRender();
    });
    const finish = () => {
      unsubscribe();
      done();
    };

    return {
      render(width: number): string[] {
        if (cachedLines && cachedWidth === width) return cachedLines;
        cachedWidth = width;
        const list = current();
        selected = Math.min(selected, Math.max(0, list.length - 1));
        const lines: string[] = [];
        const add = (text: string) => lines.push(...wrapTextWithAnsi(text, Math.max(1, width)));

        if (!detail) {
          add(theme.fg("accent", theme.bold(`Delegate Fleet · ${list.length} child${list.length === 1 ? "" : "ren"}`)));
          lines.push("");
          if (list.length === 0) {
            add(theme.fg("muted", "No delegated children in this session."));
          } else {
            for (let index = 0; index < list.length; index++) {
              const child = list[index];
              const marker = index === selected ? theme.fg("accent", "> ") : "  ";
              add(`${marker}${theme.fg(statusColor(child.status), displayStatus(child.status))}  ${oneLine(child.label, 90)}`);
              add(`    ${theme.fg("dim", oneLine(child.activity, 110))}`);
            }
          }
          lines.push("");
          add(theme.fg("dim", "↑↓ select · Enter inspect child · Esc return to main Pi"));
        } else {
          const child = selectedChild();
          if (!child) {
            add(theme.fg("muted", "No delegated children in this session."));
            cachedLines = lines.map((line) => truncateToWidth(line, width));
            return cachedLines;
          }
          add(theme.fg("accent", theme.bold(`${child.label} · ${displayStatus(child.status)}`)));
          lines.push("");
          add(`${theme.fg("muted", "Task: ")}${child.task}`);
          add(`${theme.fg("muted", "Directory: ")}${child.cwd}`);
          add(`${theme.fg("muted", "Mode: ")}${child.mode}`);
          if (child.sessionId) add(`${theme.fg("muted", "Session ID: ")}${child.sessionId}`);
          add(`${theme.fg("muted", "Current activity: ")}${child.activity}`);
          if (child.output) {
            lines.push("");
            add(theme.fg("muted", "Latest report:"));
            add(child.output);
          }
          if (child.stderr) {
            lines.push("");
            add(theme.fg("error", `stderr: ${child.stderr}`));
          }
          lines.push("");
          add(theme.fg("dim", "Esc returns to fleet · Enter returns to fleet"));
        }

        cachedLines = lines.map((line) => truncateToWidth(line, width));
        return cachedLines;
      },
      handleInput(data: string): void {
        const list = current();
        if (detail) {
          if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
            detail = false;
            invalidate();
            tui.requestRender();
          }
          return;
        }
        if (keybindings.matches(data, "tui.select.up")) {
          selected = (selected - 1 + Math.max(1, list.length)) % Math.max(1, list.length);
        } else if (keybindings.matches(data, "tui.select.down")) {
          selected = (selected + 1) % Math.max(1, list.length);
        } else if (keybindings.matches(data, "tui.select.confirm") && list.length > 0) {
          detail = true;
        } else if (keybindings.matches(data, "tui.select.cancel")) {
          finish();
          return;
        } else {
          return;
        }
        invalidate();
        tui.requestRender();
      },
      invalidate,
    };
  });
}

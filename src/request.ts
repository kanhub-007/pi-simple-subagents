export const DEFAULT_MAX_CONCURRENCY = 4;
export const MAX_TASKS = 8;

export type DelegateMode = "headless" | "terminal";

export interface DelegateTask {
  task: string;
  cwd?: string;
  label?: string;
}

export interface DelegateRequest {
  task?: string;
  tasks?: DelegateTask[];
  cwd?: string;
  model?: string;
  maxConcurrency?: number;
  mode?: DelegateMode;
  label?: string;
}

export interface NormalizedDelegateRequest {
  tasks: DelegateTask[];
  cwd?: string;
  model?: string;
  maxConcurrency: number;
  mode: DelegateMode;
}

export function normalizeRequest(input: DelegateRequest): NormalizedDelegateRequest {
  const hasSingle = typeof input.task === "string" && input.task.trim().length > 0;
  const hasMany = Array.isArray(input.tasks) && input.tasks.length > 0;
  if (hasSingle === hasMany) throw new Error("delegate: provide exactly one of task or tasks.");

  const tasks = hasSingle ? [{ task: input.task!.trim(), ...(input.label ? { label: input.label } : {}) }] : input.tasks!;
  if (tasks.length > MAX_TASKS) throw new Error(`delegate: at most ${MAX_TASKS} tasks may run in one call.`);
  if (tasks.some((item) => typeof item.task !== "string" || item.task.trim().length === 0)) {
    throw new Error("delegate: every task must be a non-empty string.");
  }
  if (tasks.some((item) => item.label !== undefined && item.label.trim().length === 0)) {
    throw new Error("delegate: labels must not be empty.");
  }

  const requestedConcurrency = input.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  if (!Number.isInteger(requestedConcurrency) || requestedConcurrency < 1 || requestedConcurrency > MAX_TASKS) {
    throw new Error(`delegate: maxConcurrency must be an integer from 1 to ${MAX_TASKS}.`);
  }
  if (input.mode !== undefined && input.mode !== "headless" && input.mode !== "terminal") {
    throw new Error("delegate: mode must be headless or terminal.");
  }

  return {
    tasks: tasks.map((item) => ({ ...item, task: item.task.trim(), ...(item.label ? { label: item.label.trim() } : {}) })),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.model ? { model: input.model } : {}),
    maxConcurrency: Math.min(requestedConcurrency, tasks.length),
    mode: input.mode ?? "headless",
  };
}

export async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

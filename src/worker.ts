import { setTimeout as sleep } from "node:timers/promises";
import { logError } from "./log.ts";

export interface Task {
  name: string;
  run: () => Promise<unknown>;
}

/** Runs the tasks in order, forever. A pass never overlaps the previous one. */
export function startWorker(tasks: Task[], intervalMs: number) {
  const stopping = new AbortController();
  const { signal } = stopping;

  const loop = (async () => {
    while (!signal.aborted) {
      for (const { name, run } of tasks) {
        if (signal.aborted) return;
        // One failing service must not stop the others; the next pass tries again.
        await run().catch((error: unknown) => logError(`Task "${name}" failed`, error));
      }
      await sleep(intervalMs, undefined, { signal }).catch(() => {});
    }
  })();

  return {
    /** Waits for the current task, so nothing is cut halfway. */
    stop: async () => {
      stopping.abort();
      await loop;
    },
  };
}

import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import type { JobConflict, JobDone, JobProgress } from "./api";

export interface JobView {
  id: number;
  label: string;
  progress?: JobProgress;
}

/** Running copy / move jobs and the clashes waiting for an answer. */
export const useJobs = create<{ jobs: Record<number, JobView>; conflicts: JobConflict[] }>(() => ({ jobs: {}, conflicts: [] }));

const waiters = new Map<number, (d: JobDone) => void>();
const early = new Map<number, JobDone>();
let listening: Promise<unknown> | null = null;

function ensureListening() {
  listening ??= Promise.all([
    listen<JobProgress>("job-progress", (e) =>
      useJobs.setState((s) => (s.jobs[e.payload.id] ? { jobs: { ...s.jobs, [e.payload.id]: { ...s.jobs[e.payload.id], progress: e.payload } } } : s)),
    ),
    listen<JobConflict>("job-conflict", (e) => useJobs.setState((s) => ({ conflicts: [...s.conflicts, e.payload] }))),
    listen<JobDone>("job-done", (e) => {
      const d = e.payload;
      useJobs.setState((s) => {
        const jobs = { ...s.jobs };
        delete jobs[d.id];
        return { jobs, conflicts: s.conflicts.filter((c) => c.id !== d.id) };
      });
      const w = waiters.get(d.id);
      if (w) {
        waiters.delete(d.id);
        w(d);
      } else early.set(d.id, d);
    }),
  ]);
  return listening;
}

/** Starts a job and resolves when it has finished (or was cancelled / failed). */
export async function runJob(label: string, start: () => Promise<number>): Promise<JobDone> {
  await ensureListening();
  const id = await start();
  const done = early.get(id);
  if (done) {
    early.delete(id);
    return done;
  }
  useJobs.setState((s) => ({ jobs: { ...s.jobs, [id]: { id, label } } }));
  return new Promise((resolve) => waiters.set(id, resolve));
}

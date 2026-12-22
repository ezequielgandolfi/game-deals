// What the running service is doing, for the sync progress and logs views. Kept in memory: it's about this process.

export const STEPS = ['deals', 'steam', 'scan', 'prices', 'search', 'stats'] as const;
export type Step = (typeof STEPS)[number];

export interface StepProgress {
  state: 'pending' | 'running' | 'done';
  done: number;
  total: number | null;
}

export interface SyncProgress {
  running: boolean;
  // Whether this round checks GG.deals too.
  tracking: boolean;
  rescanDays: number | null;
  startedAt: string | null;
  steps: Record<Step, StepProgress>;
  nextAt: string | null;
}

const idle = () =>
  Object.fromEntries(STEPS.map((s) => [s, { state: 'pending', done: 0, total: null }])) as Record<Step, StepProgress>;

const progress: SyncProgress = { running: false, tracking: false, rescanDays: null, startedAt: null, steps: idle(), nextAt: null };

export const syncProgress = {
  start(rescanDays: number | null, tracking: boolean) {
    Object.assign(progress, { running: true, tracking, rescanDays, startedAt: new Date().toISOString(), steps: idle(), nextAt: null });
  },
  step(step: Step, total: number | null) {
    for (const s of STEPS.slice(0, STEPS.indexOf(step))) progress.steps[s].state = 'done';
    progress.steps[step] = { state: 'running', done: 0, total };
  },
  advance(step: Step, done: number, total?: number) {
    const s = progress.steps[step];
    s.done = done;
    if (total !== undefined) s.total = total;
  },
  finish() {
    progress.running = false;
    for (const s of STEPS) if (progress.steps[s].state === 'running') progress.steps[s].state = 'done';
  },
  scheduled(at: Date) {
    progress.nextAt = at.toISOString();
  },
  snapshot(): SyncProgress {
    return structuredClone(progress);
  },
};

const MAX_LINES = 200;
const lines: { at: string; level: 'info' | 'warn' | 'error'; text: string }[] = [];

// Keeps a copy of everything the app logs, so the pages can show the latest lines without reading the journal.
export function captureLogs() {
  for (const [method, level] of [
    ['log', 'info'],
    ['warn', 'warn'],
    ['error', 'error'],
  ] as const) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      original(...args);
      const text = args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : typeof a === 'string' ? a : JSON.stringify(a)));
      lines.push({ at: new Date().toISOString(), level, text: text.join(' ') });
      if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    };
  }
}

export const recentLogs = (count: number) => lines.slice(-count);

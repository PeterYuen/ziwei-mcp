/**
 * ziwei-mcp — ziwei_batch_stats compute driver (subprocess).
 *
 * Spawned by tools.ts via execFileSync(vendor node + tsx loader, [this file, JSON args]).
 * Parallelises the deterministic day×hour enumeration across worker_threads
 * (node:worker_threads, stdlib only). No randomness, no LLM, no state.
 * Aggregation happens here; per-slice chart math lives in batch-stats-job.mts.
 *
 * args JSON: { y1, y2, gender, hours, startDayOffset, dayCount, stride }
 *   Enumerates dayCount days × hours.length hour-branches as a flattened
 *   slot space, stepping by `stride`; one chart per slot. This driver now owns
 *   ALL engine resource governance: it sizes its own worker pool and reads the
 *   ZIWEI_MCP_BATCH_TIMEOUT_MS budget dial from the environment (tools.ts no
 *   longer sizes the pool, prices the census, or passes `workers`). Prints one
 *   JSON object to stdout: { ok: true, ... } on success, { ok: false, error }
 *   for a budget refusal or timeout (both exit 0; tools.ts maps ok:false to an
 *   isError tool result).
 */
import { Worker } from 'node:worker_threads';
import { availableParallelism, freemem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { writeSync } from 'node:fs';

const args = JSON.parse(process.argv[2] ?? '{}');
const { y1, y2, gender, hours, startDayOffset, dayCount, stride } = args;

// Engine cost model + budget dial — moved out of tools.ts so the process that
// pays the engine's cost owns the arithmetic. 200 is the measured 165-180 ms/
// chart CPU range rounded up with ~10% headroom (see CHANGES.md 2026-12-14/18).
const BATCH_CPU_MS_PER_CHART = 200;
const BATCH_TIMEOUT_MS_DEFAULT = 300000;
const BATCH_TIMEOUT_MS_MIN = 1000;
const BATCH_TIMEOUT_MS_MAX = 3_600_000; // one hour: past that it's a batch job.
function budgetFromEnv(): { ms: number; invalid: string | null } {
  const raw = process.env.ZIWEI_MCP_BATCH_TIMEOUT_MS;
  if (raw === undefined || raw === '') return { ms: BATCH_TIMEOUT_MS_DEFAULT, invalid: null };
  const v = Number(raw);
  if (!Number.isFinite(v) || v < BATCH_TIMEOUT_MS_MIN || v > BATCH_TIMEOUT_MS_MAX) {
    return {
      ms: BATCH_TIMEOUT_MS_DEFAULT,
      invalid: `ZIWEI_MCP_BATCH_TIMEOUT_MS=${JSON.stringify(raw)} is not a number in `
        + `[${BATCH_TIMEOUT_MS_MIN}, ${BATCH_TIMEOUT_MS_MAX}] ms — refusing to guess the budget`,
    };
  }
  return { ms: Math.floor(v), invalid: null };
}
// Refusals and budget timeouts are reported on stdout (exit 0) so tools.ts can
// map them to an isError tool result carrying the real arithmetic, instead of
// surfacing a bare non-zero exit. writeSync guarantees the payload flushes
// before process.exit.
function refuse(message: string): never {
  writeSync(1, JSON.stringify({ ok: false, error: { message } }));
  process.exit(0);
}
const budget = budgetFromEnv();
if (budget.invalid) refuse(budget.invalid);

// OOM guard (2026-11-11): each worker loads the engine + lunar tables, so on
// a memory-tight box 12 workers get oom-killed (exit 137) and the whole batch
// dies. This is now the SOLE pool sizer (tools.ts no longer computes one): 12
// cap, CPU parallelism, ~512 MB/worker free-memory bound.
const cores = availableParallelism ? availableParallelism() : 8;
const memCap = Math.max(1, Math.floor(freemem() / (512 * 1024 * 1024)));
const nw = Math.max(1, Math.min(12, cores, memCap));
if (nw < 12) {
  const reason = memCap < cores
    ? `free memory ${Math.round(freemem() / (1024 * 1024))} MB (~512 MB/worker)`
    : `CPU parallelism (${cores} cores)`;
  process.stderr.write(`[batch-stats] worker pool clamped to ${nw} by ${reason}\n`);
}
const t0 = Date.now();
const slots = dayCount * hours.length;

// Feasibility guard — moved out of tools.ts. Refuse BEFORE creating any Worker
// so an impossible census errors with its own arithmetic instead of dying
// mid-run; no engine heaps are spun up for a census that cannot fit.
const charts = Math.ceil(slots / stride);
const perChartMs = Math.ceil(BATCH_CPU_MS_PER_CHART / nw);
const estMs = charts * perChartMs;
if (estMs > budget.ms) {
  const fits = Math.floor(budget.ms / perChartMs);
  refuse(
    `ziwei_batch_stats: ${slots} slots / stride ${stride} = ${charts} charts ` +
    `needs ~${Math.round(estMs / 1000)} s at ${nw} worker${nw === 1 ? '' : 's'} ` +
    `(~${perChartMs} ms/chart), over the ${Math.round(budget.ms / 1000)} s budget. ` +
    `Lower maxCharts to <= ${fits} or raise ` +
    `ZIWEI_MCP_BATCH_TIMEOUT_MS (> ${Math.round(estMs)}).`,
  );
}
const chunks: number[][][] = Array.from({ length: nw }, () => []);
let k = 0;
for (let s = 0; s < slots; s += stride) {
  chunks[k++ % nw].push([startDayOffset + Math.floor(s / hours.length), hours[s % hours.length]]);
}

const jobFile = fileURLToPath(new URL('./batch-stats-job.mts', import.meta.url));
// Windows fix: the job file self-registers tsx ESM hooks (see batch-stats-job.mts).
//
// Promise.allSettled rather than Promise.all: with .all, one worker rejecting
// rejects the batch while its siblings keep computing to completion, so the
// process lingers holding nw engine heaps after the caller already got its
// error. Settling first lets us tear every worker down before propagating.
const workers = chunks.map(chunk => {
  const w = new Worker(jobFile, { workerData: { items: chunk, gender } });
  const p = new Promise<any>((resolve, reject) => {
    w.on('message', resolve);
    w.on('error', reject);
    w.on('exit', code => { if (code !== 0) reject(new Error(`worker exit ${code}`)); });
  });
  return { w, p };
});
// Internal budget enforcement: if a slow host over-runs the priced estimate,
// tear the workers down and report a clean budget timeout rather than letting
// tools.ts's hard-kill reaper fire.
let overran = false;
const budgetTimer = setTimeout(() => { overran = true; for (const x of workers) x.w.terminate(); }, budget.ms);
const settled = await Promise.allSettled(workers.map(x => x.p));
clearTimeout(budgetTimer);
const firstError = settled.find(s => s.status === 'rejected');
if (overran && firstError) {
  // The budget timer terminated the workers. Surface the underlying worker
  // error too, so a genuine failure that happened to coincide with the timer
  // firing is not mis-reported as a plain budget overrun.
  await Promise.allSettled(workers.map(x => x.w.terminate()));
  const underlying = (firstError as PromiseRejectedResult).reason?.message
    ?? String((firstError as PromiseRejectedResult).reason);
  refuse(`ziwei_batch_stats: census exceeded the ${Math.round(budget.ms / 1000)} s budget after ` +
    `~${Math.round((Date.now() - t0) / 1000)} s on ${nw} worker${nw === 1 ? '' : 's'} ` +
    `(last worker error: ${underlying}); raise ZIWEI_MCP_BATCH_TIMEOUT_MS or lower maxCharts.`);
}
if (firstError) {
  // Tear down siblings (and any still-alive worker) before rethrowing.
  await Promise.allSettled(workers.map(x => x.w.terminate()));
  throw (firstError as PromiseRejectedResult).reason;
}
// If the budget timer fired but every worker still fulfilled (overran true,
// no firstError), we fall through and report success: the census genuinely
// completed, even if elapsedMs nudged just past budgetMs. Killing finished work
// would be worse than reporting it — see CHANGES.md 2026-12-18.
const results = settled.map(s => (s as PromiseFulfilledResult<any>).value);

const total = results.reduce((a: number, r: any) => a + r.n, 0);
// Slots the engine threw on and the job dropped (see batch-stats-job.mts's
// catch). Surfaced instead of swallowed so chartsComputed is never silently
// short of the stride it was asked to walk. It must ride in the stdout
// payload below, not just stderr: the first cut aggregated it here but never
// emitted it, so tools.ts read a key that did not exist and chartsSkipped sat
// at 0 — a census that lost rows still reported "clean".
const skipped = results.reduce((a: number, r: any) => a + (r.skipped ?? 0), 0);
if (skipped > 0) process.stderr.write(`[batch-stats] ${skipped} of ${total + skipped} slots dropped by engine errors\n`);
const mingStar: Record<string, number> = {};
const ju: Record<string, number> = {};
const sihuaPalace: Record<string, Record<string, number>> = { 禄: {}, 权: {}, 科: {}, 忌: {} };
const merge = (dst: Record<string, number>, src: Record<string, number>) => {
  for (const [k2, v] of Object.entries(src)) dst[k2] = (dst[k2] ?? 0) + (v as number);
};
for (const r of results) {
  for (const key of ['禄', '权', '科', '忌'] as const) merge(sihuaPalace[key], r.sihuaPalace[key]);
  merge(mingStar, r.mingStar);
  merge(ju, r.ju);
}

process.stdout.write(JSON.stringify({
  ok: true,
  computedCharts: total,
  chartsSkipped: skipped,
  requestedRange: [y1, y2],
  ms: Date.now() - t0,
  workers: nw,
  budgetMs: budget.ms,
  mingStar, ju, sihuaPalace,
}));

/**
 * ziwei-mcp — ziwei_batch_stats compute driver (subprocess).
 *
 * Spawned by tools.ts via execFileSync(vendor node + tsx loader, [this file, JSON args]).
 * Parallelises the deterministic day×hour enumeration across worker_threads
 * (node:worker_threads, stdlib only). No randomness, no LLM, no state.
 * Aggregation happens here; per-slice chart math lives in batch-stats-job.mts.
 *
 * args JSON: { y1, y2, gender, hours, startDayOffset, dayCount, stride, workers }
 *   Enumerates dayCount days × hours.length hour-branches as a flattened
 *   slot space, stepping by `stride`; one chart per slot. `workers` is the
 *   pool size tools.ts priced the census at; the clamp below can only
 *   reduce it (memory), never exceed it. Prints one JSON object to stdout.
 */
import { Worker } from 'node:worker_threads';
import { availableParallelism, freemem } from 'node:os';
import { fileURLToPath } from 'node:url';

const args = JSON.parse(process.argv[2] ?? '{}');
const { y1, y2, gender, hours, startDayOffset, dayCount, stride } = args;

// OOM guard (2026-11-11): each worker loads the engine + lunar tables, so on
// a memory-tight box 12 workers get oom-killed (exit 137) and the whole batch
// dies. Clamp worker count to available free memory (~512 MB per worker).
const memCap = Math.max(1, Math.floor(freemem() / (512 * 1024 * 1024)));
const nw = Math.max(1, Math.min(args.workers ?? 12, availableParallelism ? availableParallelism() : 8, memCap));
if (nw < (args.workers ?? 12)) {
  process.stderr.write(`[batch-stats] workers clamped to ${nw} (free memory ${Math.round(freemem() / (1024 * 1024))} MB)\n`);
}
const t0 = Date.now();
const slots = dayCount * hours.length;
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
const settled = await Promise.allSettled(workers.map(x => x.p));
const firstError = settled.find(s => s.status === 'rejected');
if (firstError) {
  // Tear down siblings (and any still-alive worker) before rethrowing.
  await Promise.allSettled(workers.map(x => x.w.terminate()));
  throw (firstError as PromiseRejectedResult).reason;
}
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
  mingStar, ju, sihuaPalace,
}));

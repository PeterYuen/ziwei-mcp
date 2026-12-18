# Changelog — ziwei-mcp

All notable changes to this service are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); dates and
versions newest first. Version numbers apply to both transports (stdio and
Streamable HTTP) unless noted.

## 2026-12-18 — v0.4.1 (engine resource governance moved out of the MCP layer)

**The principle: MCP is MCP.** `tools.ts` is a protocol adapter — it parses
arguments, spawns the compute child, reaps it, validates the returned payload,
and maps it to a tool result. It is *not* the place to size a worker pool, model
the engine's per-chart cost, or decide whether a census fits the budget: that is
the engine's appetite, and the process that actually loads the engine and pays
its cost is `batch-stats-worker.mts`. The 2026-12-14 change had put that logic in
`tools.ts` simply because the spawn lived there. It is now where it belongs.

### Changed
- **Relocated to `batch-stats-worker.mts`:** the worker-pool sizing (`min(12,
  availableParallelism, freemem/512 MB)` — now the *sole* sizer), the
  `BATCH_CPU_MS_PER_CHART = 200` cost model, the `ZIWEI_MCP_BATCH_TIMEOUT_MS` dial
  and its range validation, the feasibility guard (before any Worker), and an internal
  wall-clock timer that tears the workers down and reports a clean budget timeout
  if a slow host over-runs the priced estimate. The child refuses *before creating
  any `Worker`*, so an impossible census still fails fast and clear — no engine
  heaps are spun up.
- **`tools.ts` keeps only:** argument parsing, `spawn`, a fixed last-resort
  hard-kill reaper (`BATCH_HARD_KILL_MS = 3_660_000` — max soft budget + 60 s, so
  the child always self-reports first), the `chartsSkipped` payload check, and
  result mapping. `budgetMs`/`workers` in the result are now sourced from the
  child's payload, not recomputed in the MCP layer.
- **Child↔parent contract:** the child now always writes a JSON object to stdout —
  `{ ok: true, … }` on success, `{ ok: false, error: { message } }` for a budget
  refusal or timeout (both exit 0); `tools.ts` maps `ok:false` to an `isError`
  tool result carrying the real arithmetic. Genuine crashes still exit non-zero.

### Why the user-facing behaviour is unchanged
The refusal text, the `budgetMs`/`workers` echoes, the dial's accepted range, and
the accept/refuse boundary are all byte-identical to 2026-12-17 — the arithmetic
just moved. The one observable difference: an impossible request now boots one
lightweight child (~1-2 s) before refusing, instead of refusing in-process; no
engine Workers are created, so it still fails fast.

### Side benefit
The old design had the parent *and* the child each read `freemem()` to size the
pool, which could disagree and let the SIGKILL fire instead of the guard. With a
single sizer in the child, that race is gone by construction.

### Behaviour deltas this relocation surfaced (found in review, not by the suites)
Three narrow cases differ from 2026-12-17. None changes the accept/refuse
boundary, but each is worth stating so the "arithmetic just moved" claim above
stays honest:
- **A child that hangs during *boot* is now reaped at the hard ceiling, not the
  budget.** The child's own budget timer is registered after `tsx` resolves the
  module graph; if it wedges during startup (a bad resolution, a stuck engine
  import) that timer never arms, so the fixed `BATCH_HARD_KILL_MS` reaper fires
  instead of the old budget-driven kill. This is bounded (≤ 1 h + 60 s vs the
  census's own projection) and only affects the one failure class the reaper is
  explicitly the last resort for — a census that *starts* normally is still
  bounded by the child's budget timer exactly as before.
- **An overrun now names the worker error.** If the budget timer fires *and* a
  worker had genuinely failed (e.g. an engine import error that happened to
  coincide with the timer), the message used to read as a plain budget overrun.
  It now appends `(last worker error: …)` so a real fault is not masked by the
  timer.
- **A census that finishes inside the race window reports success even if
  `elapsedMs` nudges past `budgetMs`.** When the timer fires at the same moment
  every worker has already fulfilled, the work is genuinely done; tearing it
  down to honour a ceiling it already met would be worse than reporting it. The
  old code would have SIGKILLed here. The result is correct, only the
  `elapsedMs`/`budgetMs` ratio can read slightly over 1.
- The clamp log now names the *binding* constraint (`CPU parallelism (N cores)`
  vs `free memory … (~512 MB/worker)`) instead of always blaming free memory,
  which was misleading on an ordinary 4-core box where cores, not RAM, bound it.

### Tests
Unchanged: stdio **17/17**, HTTP **46/46** (section H's census echo + refusal and
H2's dial validation now flow through the child), `tsc --noEmit` parity with the
baseline (same 13 pre-existing errors, none new).

## 2026-12-17 — v0.4.1 (batch guard: honest cost model + chartsSkipped actually plumbed)

Pre-merge source review of the 2026-12-14 budget hardening (one pass here, one
independent pass by the `pi` agent) found two real defects in that change. Both
were caught by review, not by the suites — the suites passed vacuously or never
got far enough to notice.

### Fixed
- **The guard's 2× safety factor refused feasible work.** `BATCH_CPU_MS_PER_CHART`
  was 330 — the back-solved 165 ms/chart doubled for safety — and the guard
  divides it by the expected worker pool. On a 4-worker host (a GitHub-class
  runner) the 4380-chart census projected 364 s against the 300 s budget and was
  refused pre-spawn although the honest projection is 219 s — inside budget; the
  DEFAULT ~4968-chart call (1950–2000, `maxCharts: 5000`) projected 412 s and died
  the same way, so the tool's own default was unusable on ≤4-core machines. This is
  what turned CI red.
  The constant is now **200**: the measured 165–180 ms/chart CPU range rounded up
  with ~10% headroom, so the projection is the honest wall-clock estimate and
  refusals begin at the cliff. The 2026-12-14 "Changed" note above describes the
  330/2× design as shipped that day — that is history, not current behaviour. A
  host slower than the measurement box can still out-run the projection into the
  kill timer; that is what `ZIWEI_MCP_BATCH_TIMEOUT_MS` is for, and the refusal
  message names it.
- **`chartsSkipped` was decorative.** The job counted engine-thrown slots and the
  worker aggregated them to stderr, but the worker's stdout payload never carried
  the number; `tools.ts` read a key that did not exist (`agg.chartsSkipped ?? 0`),
  so the field sat at 0 — a census that lost rows still reported "clean", and both
  suites' `chartsSkipped === 0` assertions passed vacuously. The payload now
  carries `chartsSkipped`, and the parent validates it is a number instead of
  defaulting, so a payload regression fails loudly.

### Changed
- Test hygiene, because the suite was measuring runner speed instead of behaviour:
  section H's census now runs with the budget dial **pinned** (900 s) so success is
  hardware-independent, while its refusal half runs under the **default** budget
  where 18408 charts are refused at every worker count (even 12 workers project
  313 s > 300 s) — H is now core-count independent in both directions. The CI
  HTTP daemon pins `ZIWEI_MCP_BATCH_TIMEOUT_MS=600000` because its non-blocking
  test (16) fires the full-range default census, which needs ~4–5 min on a 4-vCPU
  runner; 600 s keeps 14b's refusal intact (it projects ~920 s at 4 workers).
- Tool description, README and CONNECTING examples updated to the 200 ms model
  (refusal example at 12 workers: ~17 ms/chart, fits-limit 17647).

### Tests
Counts unchanged: stdio **17/17** (section H is one assertion covering both the
pinned-budget census and the default-budget refusal), HTTP **46/46**. Typecheck:
**parity, not cleanliness** — the same `tsc --noEmit --strict` invocation over the
five source files reports the same 13 pre-existing errors before and after this
change (three engine-file `lunar-javascript` declaration gaps, one in `tools.ts`,
six implicit-`any` parameters, three possibly-`undefined` in `ziwei_render`'s
helpers). Those pre-date this branch and stem largely from local engine drift:
the working `vendor/ziwei-doushu` now sits at `51899f9`, not the `80526a9` the
2026-12-14 entry recorded, so that entry's "tsc clean" claim no longer reproduces
locally. Aligning the local engine with the CI pin (`906bd93`) remains the open
item it already is.

## 2026-12-14 — v0.4.0 follow-up (full source review round + batch budget hardening)

A second, independent review of the whole tree (one pass here, one by the `pi`
agent) turned up the defects below. All of them are in this service; the vendored
engine was not touched.

### Fixed
- **`ZIWEI_MCP_BATCH_TIMEOUT_MS` is validated, not silently defaulted.** An
  unparseable or out-of-range value used to fall back to 300 s without saying so.
  `300000000` — one stray zero — therefore *disabled* the guard while the output
  still echoed `budgetMs: 300000`, i.e. it looked like a working ceiling. Values
  outside 1000–3600000 ms now error with the accepted range.
- **The pre-spawn guard's `Lower maxCharts to <= N` advice was computed with a
  tautological `Math.min(maxCharts, fits)`.** The guard only fires when
  `charts > fits` and `charts <= maxCharts`, so `maxCharts > fits` always holds
  and the `min` could only ever return `fits`. Replaced with `fits` and documented.
- **The worker pool is now handed to the child instead of re-derived.** The guard
  and `batch-stats-worker.mts` each read `freemem()` separately; if memory dropped
  in between, the child could pick *more* workers than the estimate priced and the
  SIGKILL would fire instead of the clean refusal. The estimate is passed as
  `workers`, so the child's own clamp is now a ceiling, never a floor.
- **`batch-stats-job.mts` swallowed engine failures.** `catch { continue }` dropped
  the slot silently, so `chartsComputed` could understate the census with no
  signal. Failures are counted and surfaced as `chartsSkipped`, plus a stderr line
  on a nonzero count.
- **One failing batch worker left its siblings running.** `Promise.all` rejects as
  soon as one worker errors, but the others kept computing and holding engine
  heaps after the caller already had its error. Now `allSettled` + `terminate()`.
- **Seven `chart.palaces.find(...)!` non-null assertions** became a
  `requirePalace()` helper. On engine drift they threw a raw `TypeError`, which
  `dispatch` renders as `internal error: <stack trace>` rather than a readable
  `isError`.
- **A non-object JSON-RPC body** (bare scalar or `null`) reached `req.id` and threw
  a `TypeError`, so both transports answered `-32603 internal error` for what is a
  malformed *request*. Now `-32600 invalid request` naming what arrived.
- **`matchedVia: 'cities.ts'` lied** when an explicit `longitude` overrode the city
  lookup: it described a coordinate the chart never used. Reports
  `cities.ts (overridden by explicit longitude)`.
- **Version constants were duplicated.** `http.ts` carried its own `'0.4.0'`
  literal next to `tools.ts`'s; only the hardcoded greps in both suites kept them
  aligned. `http.ts` now imports `SERVER_VERSION`.
- Comments and docs that contradicted the code: the header claimed stdio reports
  `0.1.0` and HTTP overrides to `0.2.0` (both are 0.4.0); the `ziwei_sihua_layers`
  description said month-only straddles return "the LATER segment's stem", which
  the unified mid-month rule implemented two revisions earlier does not do; the
  palace-name comment claimed a `宮` suffix (verified: all twelve names are bare,
  `命宫` is `U+5BAB`); `http.ts` still described "up to 120 s" of event-loop
  blocking; `CONTRIBUTING.md` said "A–K / ten tools"; and the batch description
  promised `<60 s` and `~370 k slots` against a measured 65–120 s and ~224 k.
- Dead code: unused `Lunar` import removed from `tools.ts`.
- Test hygiene: `http-tests.sh` labelled a `meta.rawInput` assertion "echoes day
  12 / hour 23" while asserting `day === 8`.

### Changed
- The budget projection's ~2× safety factor is now stated explicitly rather than
  left implicit: the 4380-chart census measures 65.7 s against a 131 s projection,
  so refusals begin slightly *before* the real cliff. That is the intended trade —
  tuning to the measured mean would move refusals to just past it, making the
  caller pay the whole budget before hearing "no".

### Tests
`run-tests.sh` 15 → **17** (new **H2**: the dial is honoured at 5 s, and rejected
out of range), `http-tests.sh` 44 → **46** (new: `-32600` for a malformed body,
`chartsSkipped` on a clean census). Both suites green: 17/17 and 46/46, and
`tsc --noEmit` is clean for the first time across all five source files including
the two batch workers.

### Open, not fixed here
- **The local `vendor/ziwei-doushu` is not the pinned engine.** CI fetches
  `906bd93`; the local clone sits at `80526a9` and does not contain the pinned
  commit at all, so every local "verified" claim is made against newer bytes than
  CI builds. Checked file by file: every engine module this service imports is
  byte-identical across the two commits — `sihua.ts`, `dst-cn.ts`,
  `clock-adjust.ts`, `constants.ts`, `cities.ts`, `lunar-solar.ts`,
  `heming-knowledge.ts`, `yunxian-context.ts`, `school-config.ts`,
  `patterns.ts` — with `algorithm.ts` the sole exception, where the delta is the
  `generateChart` → `birthInfo.longitude` block that is inert for us because we
  never set `origInput` (we apply the correction ourselves in `resolveBirth`).
  So nothing is broken today; aligning the two pins is still worth doing before
  0.5.0 so CI and dev stop testing different trees.
- `ziwei_render`'s `flowYear` defaults to `new Date().getFullYear()`, so the
  `liunian` overlay is not deterministic even though the natal chart is. Changing
  the default is a behaviour change, deferred.
- `initialize` sent as a notification still gets a response (`id ?? 0`), so an
  HTTP notification-only POST returns 200 + body instead of 202.
- `dispatch` echoes back any requested `protocolVersion` without validating it.

## 2026-12-09 — v0.4.0 (China DST awareness + flying-star 四化)


### Context — everything here is engine capability, not new logic

Both features delegate to the vendored engine at the `906bd93` pin. No vendor
edits, no new tables, no LLM: `dst-cn.ts` decides the DST window,
`clock-adjust.ts` moves the clock, `sihua.ts` supplies every flying-star answer.
This service only validates arguments, chooses the policy and assembles output.

### Added
- **中国大陆夏令时 (PRC DST, 1935–1991)** — `dst-cn.ts` was vendored but consumed
  by nobody, so every birth inside a DST window was computed from a clock reading
  1 h ahead of standard time. 时辰 bands are 2 h wide, so a birth near a band
  edge silently landed in a different 时辰 and swapped 命宮 / 身宮 / 大限 — a
  larger error than the ≤17 min longitude correction this service already
  applies. `CONNECTING.md` had it listed as a known limitation.
  - `meta.chinaDST` on every birth-taking tool:
    `{mode, detected, applied, span?, clockBefore?, clockAfter?, note}`.
  - `dst` argument (`warn` | `subtract` | `off`, default `warn`) on `ziwei_chart`,
    `ziwei_patterns`, `ziwei_from_city`, `ziwei_sihua_layers`,
    `ziwei_compatibility`, `ziwei_school_compare`, `ziwei_render`,
    `ziwei_flying_sihua`.
  - `subtract` shifts through the engine's `clockToStandardDelta` + `shiftClock`
    (so the direction/sign stays in engine hands) and **refuses** a
    midnight-crossing result instead of inventing a day roll — `clock-adjust.ts`
    is explicit that the engine never changes the date (农历 month length, 闰月
    and late-子 day-shift interact).
  - Detection is date-only, exactly the engine's rule. Default `warn` keeps the
    engine's documented stance: we cannot tell a DST reading from an
    already-converted standard time, and silently subtracting would rewrite
    existing historical charts.
- **`ziwei_flying_sihua` (11th tool)** — 飞星四化 on the natal chart:
  `natalSihua` (生年四化 + landing palace + brightness), `selfSihua`
  (宫干自化), `laiYin` (来因宫), `flyingFrom` (four transforms flown out of one
  palace, default 命宮) and `flyingInto` (every other palace flying into the
  target), plus `counts` and bilingual notes. Optional `fromPalace` /
  `intoPalace` accept the chart's own palace names, the `宫`-suffixed spellings
  and `事业`/`交友`. Built entirely on `sihua.ts` `buildAllSelfSihua` /
  `findIncomingPalaces` / `getSiHuaByStem`. The engine declares
  `Palace.selfSihua` but never populates it (`algorithm.ts` keeps that import
  commented out), so 自化 / 来因宫 were invisible to clients before.
- **Tests** — `run-tests.sh` sections **L** (chinaDST) and **M**
  (flying-sihua), plus the batch-stats budget checks in **H**; 15 checks total
  (A–M). *(Superseded 2026-12-14: now 17 with the H2 budget-dial checks.)*

### Fixed
- **`ziwei_batch_stats` time budget was a cliff, not a margin.** The tool killed
  its worker at a hardcoded 120 s. Measured cost is ~15 ms/chart across 11
  workers (876 charts 14.1 s, 4380 charts 65.7 s) but the *same* 4380-chart census
  has been observed at ~108 s under load — a 1.6× spread that put the default
  `maxCharts: 5000` (~75–123 s) on the limit and made anything above ~8000 charts
  a guaranteed mid-run SIGKILL. The kill timer is now
  `ZIWEI_MCP_BATCH_TIMEOUT_MS` (default **300 s**; the spawn has been async since
  2026-11-05, so a longer cap costs no concurrency), and the census is checked
  **before** spawning so an impossible request errors with its own arithmetic
  instead of dying minutes later. Auto-shrinking the stride to fit was rejected:
  stride decides *which* slots are counted, so a load-dependent stride would make
  results machine-dependent and contradict the tool's "reproducible, NOT random
  sampling" promise. Results echo `budgetMs` next to `elapsedMs`.
- Test section **F**'s census is thinned to `maxCharts: 1000` (876 charts, ~14 s)
  because F asserts enumeration *shape*, not throughput; **H** keeps the full
  4380-chart run since that is the shape that originally exposed the OOM kill.

### Changed
- Version unified 0.3.2 → **0.4.0** (both transports; `tools/list` returns 11
  tools). The deferred v0.4.0 hardening from PR #7 was never released, so this
  feature batch takes the minor bump; that work now lands as 0.5.0.
- `ziwei_selftest` unchanged (17 checks) — its gold anchor birth (1986-12-08)
  falls outside the 1986 window (5/4–9/14), so no gold assertion moves.

### Known caveat closed
The batch-stats census timing that earlier looked like an environmental flake
(~108 s against a 120 s cap) was a real contract defect and is fixed above; see
`ZIWEI_MCP_BATCH_TIMEOUT_MS`.

### Test results

`run-tests.sh` (A–M): **17/17 PASS** 2026-12-14 — gold `ziwei_chart`
byte-identical to `tests/gold/chart-1986.json`, default render byte-identical to
`tests/gold/render-default-1986.svg` (sections B/F gates unchanged).

| Section | Result |
|---|---|
| A protocol (11 tools, v0.4.0) | PASS |
| B reference chart (gold) | PASS |
| C layers | PASS |
| D robustness | PASS |
| E new tools | PASS |
| F bugfix+feature regression | PASS |
| G deep-fix + four-path | PASS |
| H batch-stats memory resilience | PASS |
| I patterns | PASS |
| J school-compare | PASS |
| K leapMonth | PASS |
| L chinaDST | PASS |
| M flying-sihua | PASS |

## 2026-11-13 — v0.3.2 (CI + full test coverage + repo hygiene)

### Context — PR #7 closed without merge
`feat/hardening-v0.4.0` (PR #7: per-token rate limiting, batch concurrency
cap, HTTPS-via-tailscale docs, version bump to 0.4.0) was verified green in
CI but is **closed without merging** — the v0.4.0 hardening is deferred, so
this branch stays at **version 0.3.2** (patch bump — CI/coverage/hygiene only,
zero behavior change) and takes only two pieces from it:
the CI workflow (as it ran green in run 43050795148) and the `server-only`
stub fix (commit `1bbe77f`). No rate limiter, no concurrency cap, no version
bump, no HTTPS docs.

### Added
- **CI** — `.github/workflows/ci.yml`: on every push/PR, checks out this
  repo at `services/ziwei-mcp`, checks out the vendored engine pinned to
  `906bd93` (fetched by SHA — the pin is not a branch tip), installs engine
  deps, recreates the `server-only` no-op stub, then runs the stdio suite
  (`run-tests.sh`) and the HTTP suite (`http-tests.sh`) against a throwaway
  daemon on port 9879.
- **Full test coverage for all 10 tools** — three new sections in
  `run-tests.sh` close the last thin spots (see coverage table below):
  - **I — ziwei_patterns**: gold-birth general detectors (zero strict 卷一
    entries — documented anchor), both strict 《全书》定贵局 table fixtures
    (第11条 七杀朝斗, 第9条 坐贵向贵) with source/description format, 空宫
    借星 (`borrowedFrom` 迁移 太阳太阴), validation (missing args, bad
    leapMonth enum), leapMonth policy honored through the patterns path.
  - **J — ziwei_school_compare**: full 6-variant roster, zero-diff
    baselines, discriminating cases — late-zi birth separates lateZishi
    variants (incl. effectiveDate diff), 2023 leap-year birth separates
    prev-month/origin-month (命宮 + 五行局 shift, 木三局), non-leap birth
    collapses all leapMonth variants to zero, digest shape, validation.
  - **K — leapMonth parameter coverage across calendar-aware tools**:
    the full split/next-month/prev-month/origin-month/default policy table
    on the 2023-04-10 anchor (三月 天机天梁 水二局 vs 二月 天府 木三局),
    enum rejection, `ziwei_from_city` echoing `leapMonth` in `ignoredKeys`
    (schema has no leapMonth — chart must stay split-default), and
    `ziwei_solar_lunar` leap-flag round-trips both directions
    (闰二月十五 ↔ 2023-04-05, 闰二月初一 → 2023-03-22, non-leap 二月十五
    → 2023-03-06).
- **Repo hygiene files** — `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1),
  `CONTRIBUTING.md` (fork→branch→PR workflow; vendored-engine rule: pin
  906bd93 is part of the contract, iztro/lunar-javascript deps never
  touched; how to run tests + gold regression), `SECURITY.md` (private
  disclosure, stdlib-only / no npm publish, input-validation focus, no
  secrets in logs), and GitHub issue templates
  (`.github/ISSUE_TEMPLATE/{bug_report,feature_request}.yml`) — both
  templates force exact chart inputs: date, time, calendar type, leapMonth
  flag, expected vs actual.

### Changed
- **Version bump** 0.3.1 → **0.3.2** (both transports; `tools/list` and
  `GET /health` report the new version). Patch bump: CI, test coverage, and
  repo hygiene only — no behavior, schema, or output changes.

### Fixed
- `tests/http-tests.sh` now honors `BASE` from the environment (default
  `http://127.0.0.1:9878` unchanged) so CI can point it at the throwaway
  daemon instead of the live service.

### Tool coverage table (post-PR; stdio sections A–K + HTTP suite)

| Tool | Real coverage | Sections |
|---|---|---|
| ziwei_chart | gold byte-identity, true-solar, no-longitude inertness, robustness, rawInput/ignoredKeys, leapMonth policy table | A, B, D, F, G, K |
| ziwei_patterns | detectors, strict 定贵局 fixtures, 空宫借星, validation, leapMonth | **I** (new), A |
| ziwei_sihua_layers | liunian/liuyue/liuri/liushi/daxian, lichun + straddle rules, yearWindow, four-path agreement table, bounds | C, E, F, G, K |
| ziwei_batch_stats | census correctness, hours:all, memory clamp, OOM surfacing, pre-Worker time-budget guard | E, F, H |
| ziwei_flying_sihua | natalSihua landing palaces cross-checked against ziwei_chart, selfSihua, 来因宫, palace-name spellings, validation | **M** (new) |
| ziwei_compatibility | structure, mirror cross-check, jiFlags 夫妻, daXianCheck | E, F, G |
| ziwei_from_city | EN/zh city resolution, unknown-city suggestions, override, leapMonth ignoredKeys | E, K |
| ziwei_render | gold SVG byte-identity, 12 labels, liunian overlay | E, F |
| ziwei_school_compare | 6 variants × late-zi/leap-year/non-leap discrimination, digest shape | **J** (new), E |
| ziwei_selftest | built-in ≥13 gold anchors, deterministic | E, F, G |
| ziwei_solar_lunar | round-trips, leap flags both directions, 1900–2050 bounds | E, G, **K** (new) |

### Test results

`run-tests.sh` (A–K): 13/13 PASS locally 2026-11-12 — gold `ziwei_chart`
byte-identical to `tests/gold/chart-1986.json`, default render byte-identical
to `tests/gold/render-default-1986.svg` (sections B/F gates). HTTP suite
against a throwaway daemon: 38/38 PASS, 0 FAIL. Version strings were unchanged at 0.3.1 during this pass;
the 0.3.2 bump below followed after the coverage pass.

## 2026-11-11 — v0.3.1

### Fixed
- **batch-stats worker count clamped to free memory** — `ziwei_batch_stats`
  spawned up to 12 parallel workers, each loading the engine + lunar tables.
  On memory-tight hosts (~1.4 GB free) the kernel oom-killer took the child
  down (exit 137) and the tool masked it as `timed out after 120 s (killed)`.
  `batch-stats-worker.mts` now computes a memory cap from `freemem()`
  (~512 MB per worker) and clamps the worker count to
  min(workers, availableParallelism, memCap), logging one stderr line when
  clamped (stdout stays pure JSON).
- **OOM surfaced as an explicit error** — the `ziwei_batch_stats` handler in
  `tools.ts` records free memory at spawn and reports exit 137 / SIGKILL as
  `batch-stats worker killed by SIGKILL (likely OOM — free memory at spawn
  ~N MB; …)` instead of a timeout; other non-zero exits now append the signal
  name when present.
- **Version bump** 0.3.0 → **0.3.1** (both transports; `tools/list` and
  `GET /health` unchanged otherwise).

### Test results

Suite `tests/run-tests.sh` (A–H) run 2026-11-11 on the production box
(`free -m` at run time: available ≈ 1388 MB — i.e. under the memory pressure
that used to trigger the OOM):

| Section | Result |
|---|---|
| A protocol | PASS |
| B reference chart (gold) | PASS |
| C layers | PASS |
| D robustness | PASS |
| E new tools | PASS |
| F bugfix+feature regression | PASS |
| G deep-fix regression | PASS |
| H batch-stats memory resilience | PASS |

H specifics: `ziwei_batch_stats` (wuxingJu-distribution, male, 1950,
hours=all) computed 4380 charts with `workers=2` (free-memory clamp active,
512 MB/worker divisor unchanged), sum(distribution)==chartsComputed, no
isError. Standalone probe of the same call: 4380 charts, workers=2, ≈55 s,
clean. Gold `ziwei_chart` output byte-identical to pre-change (section B).

## 2026-11-10 — v0.3.0

### Added
- **`ziwei_patterns` tool** — dedicated 格局 detection + 命宮 summary over the
  internally-generated natal chart, exposing the engine's `detectPatterns` /
  `getMingGongSummary`. `patterns[].strict` distinguishes the strict
  《紫微斗数全书》卷一 tables (定贵局 27 / 定富局 6 / 定贫贱局 8; original-book
  item numbers in `source`, 原书注文 as `description`) from the 41 general
  detectors (layered `required`/`bonus`/`breaking` conditions). `mingGong`
  carries main stars, nature, keywords, and `borrowedFrom` for empty palaces
  (空宫借星). `ziwei_chart`'s output shape is unchanged — existing consumers
  see no shape change (gold-chart output verified byte-identical).
- **`leapMonth` parameter** on `ziwei_chart` and `ziwei_patterns`: optional
  闰月 policy `split` (default) | `next-month` | `prev-month` | `origin-month`,
  threaded to the engine; omitted, the engine default keeps output byte-exact
  to previous releases.
- **Selftest pattern anchors** (checks 14–17, total 17): gold-chart detected-
  pattern list, a 四化-bonus negative control, and two strict 卷一 table
  fixtures (1978-07-01 11:00 male → 七杀朝斗 定贵局第11条 + 杀破狼 化禄/化权
  bonus; 1990-05-20 08:00 female → 坐贵向贵 定贵局第9条). The gold anchor
  itself fires zero strict entries.

### Changed
- Version unified: stdio `0.1.0` + HTTP `0.2.0` → **`0.3.0`** (both transports
  now carry the same version string; `tools/list` returns 10 tools).
- Engine pin `495b79e` → **`906bd93`** (engine @ upstream `21114e3` + our
  true-solar longitude fix), which adds the strict 卷一 tables and the fixed
  四化 bonus logic (`palaceHasSiHua` / `sanFangHasSiHua`). No vendor changes
  in this release — the pin update records the engine state being consumed.
- `ziwei_selftest` check count 13 → 17.

### Fixed
- Invalid `leapMonth` values surface as a clean `ToolError` naming the
  accepted values (the engine throws `RangeError` — upstream #71 — this
  wrapper no longer lets it escape as an internal error).

## 2026-11-05 — v0.2.0

### Added
- **Open-source release** (public repository): 9 tools — `ziwei_chart`,
  `ziwei_sihua_layers`, `ziwei_from_city`, `ziwei_solar_lunar`,
  `ziwei_selftest`, `ziwei_compatibility`, `ziwei_batch_stats`,
  `ziwei_school_compare`, `ziwei_render` — over both transports
  (newline-delimited JSON-RPC stdio; Streamable HTTP daemon with JSON POST +
  SSE stream mode, bearer-token auth).
- Deterministic regression suite: `ziwei_selftest` (13 checks), in-repo gold
  anchors built on a **synthetic** anchor birth, stdio suites A–G and HTTP
  assertions.
- Traditional-Chinese README (2026-11-05) and Simplified-Chinese README with
  cross-links (locale file naming corrected the same day).
- Engine dependency vendored separately per the README Install section; not
  redistributed with this repository.

### Fixed
- `ziwei_batch_stats` worker spawn: use `node` + the tsx CLI entry instead of
  the POSIX-only `.bin/tsx` shim (win32 `ENOENT`); tsx ESM hooks registered
  inside the worker with dynamic-import CJS interop.

### Changed
- PII sanitisation: the gold/anchor births shipped in the repository are
  synthetic, non-person dates; no internal hostnames or paths in the public
  surface.

## 2026-11-01 — v0.1.0 (private)

### Added
- Initial service: Phase 1 stdio transport (newline-delimited JSON-RPC 2.0,
  stdlib only) and Phase 2 Streamable HTTP daemon, delivered 2026-11-01 per
  this repository's own README phase notes. Private until the 2026-11-05
  open-source release above.

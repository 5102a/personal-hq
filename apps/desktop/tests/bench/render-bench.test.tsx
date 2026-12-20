/**
 * M2-05 component-level render bench harness.
 *
 * This file is NOT a correctness test: it is the measurement body that
 * `scripts/bench-render.mjs` drives. It is skipped unless
 * `PERSONAL_HQ_M2_05_BENCH=1`, so `pnpm run test` collects it and pays only
 * the collection cost.
 *
 * Disclosure: measurements are component-level synthetic renders under
 * vitest + jsdom. They are NOT real WebView2 frame timings: there is no
 * compositor, no GPU and no window message loop, so dropped frames cannot be
 * observed and are reported as `null` by the CLI.
 *
 * Rules enforced here:
 * - every run is recorded, including failed and timed-out runs (censored at
 *   the pre-registered timeout); nothing is dropped or retried;
 * - the dataset comes only from `createBenchViewSources` (bench-only
 *   injection point); production `DEFAULT_VIEW_SOURCES` is asserted untouched;
 * - no threshold is read here: the harness only measures.
 */
import { writeFileSync } from "node:fs";

import { fireEvent, render } from "@testing-library/react";
import { afterAll, describe, expect, it } from "vitest";

import { DEFAULT_VIEW_SOURCES } from "../../src/views/data/sources";
import type { ViewState } from "../../src/views/data/state";
import { BotDirectoryView } from "../../src/views/BotDirectoryView";
import { ProjectsView } from "../../src/views/ProjectsView";
import { SessionDetailView } from "../../src/views/SessionDetailView";
import { TraceListView } from "../../src/views/TraceListView";
import { VirtualizedLogsView } from "../../src/views/VirtualizedLogsView";
import {
  BENCH_S_STANDARD,
  benchScope,
  buildBenchDataset,
  createBenchViewSources,
  pipelinesForScope,
  sessionsForScope,
} from "./benchSources";

const ENABLED = process.env.PERSONAL_HQ_M2_05_BENCH === "1";
const RUNS = Number.parseInt(process.env.PERSONAL_HQ_M2_05_RUNS ?? "20", 10);
const TIMEOUT_MS = Number.parseInt(process.env.PERSONAL_HQ_M2_05_TIMEOUT_MS ?? "5000", 10);
const LONG_TASK_MS = Number.parseInt(process.env.PERSONAL_HQ_M2_05_LONG_TASK_MS ?? "50", 10);
const RAW_OUT = process.env.PERSONAL_HQ_M2_05_RAW_OUT ?? "";
const STREAM_EVENTS_PER_SECOND = 10;
const STREAM_BURSTS = 10;
const LOG_SCROLL_STEPS = 20;

interface Sample {
  readonly index: number;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly censored: boolean;
  readonly missedRenders: number;
  readonly longTasks: number;
  readonly error: string | null;
}

interface ScenarioResult {
  readonly id: string;
  readonly description: string;
  readonly samples: Sample[];
}

interface Measurement {
  readonly durationMs: number;
  readonly missedRenders: number;
  readonly longTasks: number;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function record(index: number, measure: () => Measurement): Sample {
  const started = performance.now();
  try {
    const result = measure();
    // `durationMs > 0` means the scenario measured a sub-step (a rerender, a
    // scroll step, a stream append); `0` means "measure the whole call".
    const elapsed = result.durationMs > 0 ? result.durationMs : performance.now() - started;
    // Single-step scenarios report `durationMs: 0` and are long tasks when the
    // whole call exceeds the threshold; multi-step scenarios count their own
    // sub-steps, so a long burst total is not double counted.
    const longTasks =
      result.longTasks + (result.durationMs === 0 && elapsed > LONG_TASK_MS ? 1 : 0);
    if (elapsed > TIMEOUT_MS) {
      return {
        index,
        durationMs: TIMEOUT_MS,
        ok: false,
        censored: true,
        missedRenders: result.missedRenders,
        longTasks,
        error: `exceeded pre-registered timeout ${TIMEOUT_MS}ms`,
      };
    }
    return {
      index,
      durationMs: Math.max(0.001, round3(elapsed)),
      ok: result.missedRenders === 0,
      censored: false,
      missedRenders: result.missedRenders,
      longTasks,
      error: result.missedRenders === 0 ? null : `${result.missedRenders} missed renders`,
    };
  } catch (error) {
    return {
      index,
      durationMs: TIMEOUT_MS,
      ok: false,
      censored: true,
      missedRenders: 0,
      longTasks: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function countMissed(actual: number, expected: number): number {
  return actual >= expected ? 0 : expected - actual;
}

describe.skipIf(!ENABLED)("M2-05 render bench harness", () => {
  it("production defaults stay unavailable before and after the bench injection", () => {
    const sources = createBenchViewSources(buildBenchDataset());
    for (const key of ["pipelines", "sessions", "logs", "traces", "bots"] as const) {
      expect(DEFAULT_VIEW_SOURCES[key].available).toBe(false);
      expect(DEFAULT_VIEW_SOURCES[key].unavailableReason).not.toBe("");
    }
    expect(sources.bots.available).toBe(true);
  });

  it("measures every pre-registered interaction", async () => {
    const dataset = buildBenchDataset();
    const sources = createBenchViewSources(dataset);
    const bots = await sources.bots.list();
    const projectsState: ViewState<typeof dataset.projects> = {
      status: "ok",
      data: dataset.projects,
    };
    const scopeA = benchScope(1);
    const scopeB = benchScope(2);
    const pipelinesA = await sources.pipelines.list({ scope: scopeA });
    const pipelinesB = pipelinesForScope(dataset, scopeB);
    const allSessions = await sources.sessions.list(null);
    const filteredSessions = sessionsForScope(dataset, scopeA);
    const detail = await sources.sessions.detail(allSessions[0].id);
    const traceSnapshot = await sources.traces.load({ scope: scopeA, afterSeq: null });
    const logSnapshot = await sources.logs.load({ sessionId: allSessions[0].id, afterSeq: null });

    const scenarios: ScenarioResult[] = [];

    const openBotDirectory: ScenarioResult = {
      id: "open-bot-directory",
      description: "挂载 Bot 目录视图（12 Bot）",
      samples: [],
    };
    for (let run = 1; run <= RUNS; run += 1) {
      openBotDirectory.samples.push(
        record(run, () => {
          const view = render(<BotDirectoryView state={{ status: "ok", data: bots }} />);
          const rows = view.container.querySelectorAll('[data-testid^="bot-row-"]').length;
          view.unmount();
          return { durationMs: 0, missedRenders: countMissed(rows, bots.length), longTasks: 0 };
        }),
      );
    }
    scenarios.push(openBotDirectory);

    const switchFactory: ScenarioResult = {
      id: "switch-factory",
      description: "切换工厂/项目作用域（50 项目目录 + 作用域流水线重渲染）",
      samples: [],
    };
    for (let run = 1; run <= RUNS; run += 1) {
      switchFactory.samples.push(
        record(run, () => {
          const view = render(
            <ProjectsView
              projectsState={projectsState}
              selectedScope={scopeA}
              onSelectProject={() => undefined}
              pipelinesState={{ status: "ok", data: pipelinesA }}
            />,
          );
          const started = performance.now();
          view.rerender(
            <ProjectsView
              projectsState={projectsState}
              selectedScope={scopeB}
              onSelectProject={() => undefined}
              pipelinesState={{ status: "ok", data: pipelinesB }}
            />,
          );
          const elapsed = performance.now() - started;
          const pressed = view.container.querySelectorAll('[aria-pressed="true"]').length;
          const pipelineRows = view.container.querySelectorAll('[data-testid^="pipeline-row-"]').length;
          view.unmount();
          return {
            durationMs: elapsed,
            missedRenders: countMissed(pressed, 1) + countMissed(pipelineRows, pipelinesB.length),
            longTasks: elapsed > LONG_TASK_MS ? 1 : 0,
          };
        }),
      );
    }
    scenarios.push(switchFactory);

    const filterWorkOrders: ScenarioResult = {
      id: "filter-workorders",
      description:
        "按作用域过滤 WorkOrder 列表后的重渲染（代理：生产 UI 目前没有筛选控件，见 docs）",
      samples: [],
    };
    for (let run = 1; run <= RUNS; run += 1) {
      filterWorkOrders.samples.push(
        record(run, () => {
          const view = render(
            <SessionDetailView
              sessionsState={{ status: "ok", data: allSessions }}
              selectedSessionId={allSessions[0].id}
              onSelectSession={() => undefined}
              detailState={{ status: "ok", data: detail }}
            />,
          );
          const started = performance.now();
          view.rerender(
            <SessionDetailView
              sessionsState={{ status: "ok", data: filteredSessions }}
              selectedSessionId={filteredSessions[0].id}
              onSelectSession={() => undefined}
              detailState={{ status: "ok", data: detail }}
            />,
          );
          const elapsed = performance.now() - started;
          const rows = view.container.querySelectorAll('[data-testid^="session-option-"]').length;
          view.unmount();
          return {
            durationMs: elapsed,
            missedRenders: countMissed(rows, filteredSessions.length),
            longTasks: elapsed > LONG_TASK_MS ? 1 : 0,
          };
        }),
      );
    }
    scenarios.push(filterWorkOrders);

    const openTrace: ScenarioResult = {
      id: "open-trace",
      description: "打开 Trace 视图并渲染全部 10000 条事件（生产视图未虚拟化）",
      samples: [],
    };
    for (let run = 1; run <= RUNS; run += 1) {
      openTrace.samples.push(
        record(run, () => {
          const view = render(
            <TraceListView
              state={{ status: "ok", data: traceSnapshot }}
              afterSeq={null}
              onResume={() => undefined}
            />,
          );
          const rows = view.container.querySelectorAll('[data-testid="trace-event-row"]').length;
          view.unmount();
          return {
            durationMs: 0,
            missedRenders: countMissed(rows, traceSnapshot.events.length),
            longTasks: 0,
          };
        }),
      );
    }
    scenarios.push(openTrace);

    const streamEvents: ScenarioResult = {
      id: "stream-10hz",
      description: `接收 ${STREAM_EVENTS_PER_SECOND} 次/秒增量事件，连续 ${STREAM_BURSTS} 次追加`,
      samples: [],
    };
    const streamBase = traceSnapshot.events.slice(0, 1000);
    for (let run = 1; run <= RUNS; run += 1) {
      streamEvents.samples.push(
        record(run, () => {
          let events = streamBase;
          const view = render(
            <TraceListView
              state={{ status: "ok", data: { events, gap: null, nextAfterSeq: events.length } }}
              afterSeq={null}
              onResume={() => undefined}
            />,
          );
          let total = 0;
          let longTasks = 0;
          let missed = 0;
          for (let burst = 0; burst < STREAM_BURSTS; burst += 1) {
            events = [...events, traceSnapshot.events[streamBase.length + burst]];
            const started = performance.now();
            view.rerender(
              <TraceListView
                state={{
                  status: "ok",
                  data: { events, gap: null, nextAfterSeq: events[events.length - 1].seq },
                }}
                afterSeq={null}
                onResume={() => undefined}
              />,
            );
            const elapsed = performance.now() - started;
            total += elapsed;
            if (elapsed > LONG_TASK_MS) {
              longTasks += 1;
            }
            const rows = view.container.querySelectorAll('[data-testid="trace-event-row"]').length;
            missed += countMissed(rows, events.length);
          }
          view.unmount();
          return { durationMs: total, missedRenders: missed, longTasks };
        }),
      );
    }
    scenarios.push(streamEvents);

    const scrollLogs: ScenarioResult = {
      id: "scroll-50k-logs",
      description: `50000 行日志虚拟列表连续 ${LOG_SCROLL_STEPS} 次滚动`,
      samples: [],
    };
    for (let run = 1; run <= RUNS; run += 1) {
      scrollLogs.samples.push(
        record(run, () => {
          const view = render(
            <VirtualizedLogsView
              sessionId={allSessions[0].id}
              state={{ status: "ok", data: logSnapshot }}
              onResume={() => undefined}
            />,
          );
          const list = view.container.querySelector('[data-testid="virtual-log-list"]');
          if (list === null) {
            view.unmount();
            return { durationMs: 0, missedRenders: 1, longTasks: 0 };
          }
          let total = 0;
          let longTasks = 0;
          let missed = 0;
          const maxOffset = logSnapshot.lines.length * 20 - 320;
          for (let step = 1; step <= LOG_SCROLL_STEPS; step += 1) {
            const offset = Math.max(0, Math.floor((maxOffset * step) / LOG_SCROLL_STEPS));
            const started = performance.now();
            (list as HTMLElement).scrollTop = offset;
            fireEvent.scroll(list);
            const elapsed = performance.now() - started;
            total += elapsed;
            if (elapsed > LONG_TASK_MS) {
              longTasks += 1;
            }
            const rows = view.container.querySelectorAll('[data-testid="virtual-log-row"]').length;
            if (rows === 0 || rows > 64) {
              missed += 1;
            }
          }
          view.unmount();
          return { durationMs: total, missedRenders: missed, longTasks };
        }),
      );
    }
    scenarios.push(scrollLogs);

    writeFileSync(
      RAW_OUT,
      `${JSON.stringify(
        {
          runs: RUNS,
          timeoutMs: TIMEOUT_MS,
          longTaskMs: LONG_TASK_MS,
          dataset: {
            name: BENCH_S_STANDARD.name,
            seed: BENCH_S_STANDARD.seed,
            counts: {
              bots: BENCH_S_STANDARD.bots,
              projects: BENCH_S_STANDARD.projects,
              workOrders: BENCH_S_STANDARD.workOrders,
              traceEvents: BENCH_S_STANDARD.traceEvents,
              logLines: BENCH_S_STANDARD.logLines,
            },
            digest: dataset.digest,
          },
          scenarios,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }, 1_800_000);

  afterAll(() => {
    for (const key of ["pipelines", "sessions", "logs", "traces", "bots"] as const) {
      expect(DEFAULT_VIEW_SOURCES[key].available).toBe(false);
    }
  });
});

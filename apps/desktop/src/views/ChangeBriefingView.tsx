import { StatePanel } from "../components/StatePanel";
import type {
  PaChangeBriefingDto,
  PaChangeBriefingEntryDto,
  PaChangeBriefingOriginDto,
  PaChangeBriefingRunDto,
  PaChangeBriefingSnapshotDto,
} from "../ipc";
import {
  CHANGE_BRIEFING_CHANGE_KINDS,
  readChangeBriefing,
} from "./changeBriefingModel";
import { gateOnHost, type ViewState } from "./data/state";
import { useHostConnection, usePaChangeBriefingQuery } from "./hooks/useRegisteredSources";

const ORIGIN_LABELS: Readonly<Record<PaChangeBriefingOriginDto, string>> = {
  synthetic: "合成数据",
  real: "真实数据",
  mixed: "合成与真实混合",
  unknown: "来源未知",
};

const SOURCE_KIND_LABELS: Readonly<Record<string, string>> = {
  outcome: "成果",
  deliverable: "交付物",
  acceptance: "验收",
  blocker: "阻塞",
};

const ENTRY_TYPE_LABELS: Readonly<Record<string, string>> = {
  new: "新增",
  changed: "发生变化",
  persistent_blocker: "未解除阻塞（持续）",
};

const CHANGE_LABELS: Readonly<Record<string, string>> = {
  status_changed: "状态变化",
  summary_changed: "摘要变化",
  owner_changed: "负责人变化",
  severity_worsened: "严重度升高",
  severity_improved: "严重度降低",
};

const SEND_STATUS_LABELS: Readonly<Record<string, string>> = {
  not_requested: "未请求外发",
  awaiting_separate_authorization: "等待单独授权",
  rejected: "已拒绝",
};

const COUNTS_KEYS = [
  "briefings",
  "sources",
  "rawEvents",
  "uniqueEvents",
  "duplicateEvents",
  "dedupeKeys",
  "coveredDedupeKeys",
  "newEntries",
  "changedEntries",
  "persistentBlockerEntries",
  "exceptions",
] as const;

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} 毫秒`;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分钟`);
  if (seconds > 0) parts.push(`${seconds} 秒`);
  return parts.length > 0 ? parts.join(" ") : `${ms} 毫秒`;
}

function SnapshotText({ snapshot }: { readonly snapshot: PaChangeBriefingSnapshotDto | null }) {
  if (snapshot === null) return <span>（此前无状态）</span>;
  return (
    <span>
      状态={snapshot.status} · 摘要={snapshot.summary} · 负责人={snapshot.owner} · 严重度=
      {snapshot.severity} · 事件={snapshot.eventId}#{snapshot.sequence} @{snapshot.observedAt}
    </span>
  );
}

function EntryCard({
  runId,
  entry,
}: {
  readonly runId: string;
  readonly entry: PaChangeBriefingEntryDto;
}) {
  const base = `pa-change-briefing-entry-${runId}-${entry.sourceId}`;
  return (
    <article className="hq-wb-card" data-testid={base}>
      <h4 className="hq-wb-card-title">
        <span data-testid={`${base}-type`}>{ENTRY_TYPE_LABELS[entry.entryType]}</span> ·{" "}
        {entry.sourceTitle}{" "}
        <span className="hq-wb-muted">
          （{SOURCE_KIND_LABELS[entry.sourceKind]} · {entry.sourceId}）
        </span>
      </h4>
      <p className="hq-wb-muted">
        负责人={entry.owner} · 发生时间={entry.occurredAt} · 定位=
        {entry.sourceLocator}
      </p>
      <p className="hq-wb-muted">来源内容哈希（SHA-256）：{entry.sourceSha256}</p>
      <div data-testid={`${base}-before`}>
        之前：
        <SnapshotText snapshot={entry.before} />
      </div>
      <div data-testid={`${base}-after`}>
        之后：
        <SnapshotText snapshot={entry.after} />
      </div>
      <p data-testid={`${base}-change-kinds`}>
        字段变化：
        {entry.changeKinds.length === 0
          ? "无字段变化"
          : entry.changeKinds.map((kind) => CHANGE_LABELS[kind] ?? kind).join("、")}
      </p>
      <div data-testid={`${base}-event-refs`}>
        依据事件：
        <ul className="hq-view-list">
          {entry.eventRefs.map((ref) => (
            <li key={`${ref.eventId}-${ref.sequence}`}>
              {ref.eventId}#{ref.sequence} @{ref.observedAt}
            </li>
          ))}
        </ul>
      </div>
      {entry.entryType === "persistent_blocker" && (
        <p className="hq-wb-muted">
          首次阻塞时间=<span data-testid={`${base}-first-seen`}>{entry.firstSeenAt ?? "未知"}</span>{" "}
          · 已持续=
          <span data-testid={`${base}-duration`}>
            {entry.durationMs === null ? "未知" : formatDuration(entry.durationMs)}
          </span>
          （{entry.durationMs ?? "null"} ms）
        </p>
      )}
      {entry.sourceKind === "blocker" && entry.entryType !== "persistent_blocker" && (
        <p className="hq-wb-muted">阻塞状态已变化或解除，不再标记持续时长。</p>
      )}
    </article>
  );
}

function BriefingRunCard({ run }: { readonly run: PaChangeBriefingRunDto }) {
  return (
    <section className="hq-wb-card" data-testid={`pa-change-briefing-run-${run.id}`}>
      <h4 className="hq-wb-card-title">
        简报 #{run.sequence} · {run.id}
      </h4>
      <p className="hq-wb-muted">
        asOf={run.asOf} · 项目={run.projectId} · 受众={run.audience} · 窗口起点=
        {run.windowStart ?? "不限"} · 过滤={run.filters.length > 0 ? run.filters.join("、") : "无"} ·
        条件指纹={run.conditionKey}
      </p>
      <p className="hq-wb-muted" data-testid={`pa-change-briefing-run-baseline-${run.id}`}>
        基线：事项 {run.baseline.items} · 阻塞 {run.baseline.blockers}
      </p>
      <p className="hq-wb-muted" data-testid={`pa-change-briefing-run-summary-${run.id}`}>
        本次：新增 {run.summary.newCount} · 变化 {run.summary.changedCount} · 未解除阻塞持续{" "}
        {run.summary.persistentBlockerCount} · 未变化 {run.summary.unchangedCount}
      </p>
      {run.entries.length === 0 ? (
        <p className="hq-wb-muted" data-testid={`pa-change-briefing-run-empty-${run.id}`}>
          本次没有新增成果、变化或未解除阻塞的持续项。
        </p>
      ) : (
        <div data-testid={`pa-change-briefing-run-entries-${run.id}`}>
          {run.entries.map((entry) => (
            <EntryCard key={entry.sourceId} runId={run.id} entry={entry} />
          ))}
        </div>
      )}
    </section>
  );
}

export function ChangeBriefingView({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaChangeBriefingDto>;
  readonly onRetry?: () => void;
}) {
  if (state.status !== "ok") {
    return (
      <section className="hq-view" data-testid="pa-change-briefing-view">
        <section className="hq-wb-card" data-testid="pa-change-briefing-card">
          <h3 className="hq-wb-card-title">按变化汇报（KR1.7 D3）</h3>
          <StatePanel testId="pa-change-briefing-state" state={state} onRetry={onRetry} />
        </section>
      </section>
    );
  }
  const view = readChangeBriefing(state.data);
  if (view === null) {
    return (
      <section className="hq-view" data-testid="pa-change-briefing-view">
        <section className="hq-wb-card" data-testid="pa-change-briefing-card">
          <h3 className="hq-wb-card-title">按变化汇报（KR1.7 D3）</h3>
          <div className="hq-view-error" data-testid="pa-change-briefing-invalid">
            <p className="hq-wb-error-title">PA 按变化汇报数据格式不合法，已 fail-closed。</p>
            <p className="hq-wb-muted">
              不渲染不可信或矛盾的简报、条目或外发授权；等待重新读取。
            </p>
            {onRetry !== undefined && (
              <button
                type="button"
                className="hq-wb-btn"
                data-testid="pa-change-briefing-invalid-retry"
                onClick={onRetry}
              >
                重试
              </button>
            )}
          </div>
        </section>
      </section>
    );
  }

  const send = view.externalSend;
  return (
    <section className="hq-view" data-testid="pa-change-briefing-view">
      <section className="hq-wb-card" data-testid="pa-change-briefing-card">
        <h3 className="hq-wb-card-title">按变化汇报（KR1.7 D3）</h3>
        <p className="hq-wb-muted" data-testid="pa-change-briefing-note">
          相同条件下对比前后两次简报：只报告新增成果、发生变化的项与仍未解除的阻塞持续项；未变化项不重复汇报。所有内容只读，时间与时长均来自记录本身。
        </p>
        <p className="hq-wb-muted" data-testid="pa-change-briefing-origin">
          数据来源：{ORIGIN_LABELS[view.origin]}（{view.origin}） · 项目范围=
          {view.scopeProjectId ?? "未指定"}
        </p>
        <dl className="hq-wb-kv" data-testid="pa-change-briefing-counts">
          {COUNTS_KEYS.map((key) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd data-testid={`pa-change-briefing-count-${key}`}>{view.counts[key]}</dd>
            </div>
          ))}
        </dl>
      </section>

      {view.blocked && (
        <section
          className="hq-wb-card hq-view-banner"
          data-testid="pa-change-briefing-blocked"
          role="status"
        >
          <h4 className="hq-wb-card-title">输入记录存在矛盾或缺失，已 fail-closed</h4>
          <p className="hq-wb-muted">
            不生成任何简报、条目或外发状态；下方仅列出被拒绝的原因。
          </p>
        </section>
      )}

      <section className="hq-wb-card" data-testid="pa-change-briefing-external-send">
        <h4 className="hq-wb-card-title">外发状态（默认不发送）</h4>
        {send === null ? (
          <p className="hq-wb-muted">已阻断：不存在可用外发状态。</p>
        ) : (
          <>
            <p data-testid="pa-change-briefing-external-send-status">
              状态：{SEND_STATUS_LABELS[send.status] ?? send.status}（{send.status}） · 已发送=
              {String(send.sent)}
            </p>
            <p className="hq-wb-muted" data-testid="pa-change-briefing-external-send-note">
              本页仅本地查看，不代表外发授权；决策匹配仅供参考，不代表已获单独授权；批准决定也不等于完成验收；未经单独授权不会发送任何内容。
            </p>
            {send.request !== null && (
              <p className="hq-wb-muted" data-testid="pa-change-briefing-external-send-request">
                请求 {send.requestId ?? "未知"} · 简报={send.briefingId ?? "未知"} · 对象=
                {send.request.object} · 目的={send.request.purpose} · 环境=
                {send.request.environment} · 权限={send.request.permissions.join("、")} · 风险=
                {send.request.risk} · 决定={send.decisionId ?? "未绑定"} · 决定状态=
                {send.decisionStatus ?? "未知"} · 匹配结果={send.matchOutcome ?? "未知"} · 动作=
                {send.matchAction ?? "未知"}
              </p>
            )}
          </>
        )}
      </section>

      {!view.blocked && (
        <>
          {view.briefings.length === 0 ? (
            <section className="hq-wb-card" data-testid="pa-change-briefing-empty">
              <p className="hq-wb-muted">还没有可展示的简报记录。</p>
            </section>
          ) : (
            view.briefings.map((run) => <BriefingRunCard key={run.id} run={run} />)
          )}

          <section className="hq-wb-card" data-testid="pa-change-briefing-dedupe">
            <h4 className="hq-wb-card-title">事件去重账本</h4>
            {view.dedupe.length === 0 ? (
              <p className="hq-wb-muted" data-testid="pa-change-briefing-dedupe-empty">
                暂无事件记录。
              </p>
            ) : (
              <ul className="hq-view-list">
                {view.dedupe.map((record) => (
                  <li key={record.dedupeKey} data-testid={`pa-change-briefing-dedupe-${record.dedupeKey}`}>
                    {record.dedupeKey}：规范事件={record.canonicalEventId} · 原始{" "}
                    {record.eventCount} 条 · 重复去重 {record.duplicateCount} 条 · 首见=
                    {record.firstSeenAt} · 覆盖简报=
                    {record.coveredByBriefingId === null
                      ? "未纳入任何简报"
                      : `${record.coveredByBriefingId}#${record.coveredBySequence}`}{" "}
                    · 重复事件={record.duplicateEventIds.length > 0 ? record.duplicateEventIds.join("、") : "无"}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <section className="hq-wb-card" data-testid="pa-change-briefing-exceptions">
        <h4 className="hq-wb-card-title">异常与阻断原因</h4>
        {view.exceptions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-change-briefing-exceptions-empty">
            无异常。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.exceptions.map((exception, index) => (
              <li key={`${exception.kind}-${index}`} data-testid={`pa-change-briefing-exception-${index}`}>
                {exception.kind} · {exception.identity}：{exception.message}
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="hq-wb-muted" data-testid="pa-change-briefing-change-kinds">
        可识别字段变化：
        {CHANGE_BRIEFING_CHANGE_KINDS.map((kind) => CHANGE_LABELS[kind] ?? kind).join("、")}
      </p>
    </section>
  );
}

export default function ChangeBriefingSection() {
  const host = useHostConnection();
  const query = usePaChangeBriefingQuery(host.connected);
  const state = gateOnHost(host.state, query);
  return <ChangeBriefingView state={state} onRetry={() => void query.refetch()} />;
}

import { StatePanel } from "../components/StatePanel";
import type { PaAcceptanceReworkDto, PaReworkItemDto } from "../ipc";
import {
  REWORK_FINAL_LABELS,
  REWORK_RECOVERY_LABELS,
  REWORK_STATUS_LABELS,
  readAcceptanceRework,
} from "./acceptanceReworkModel";
import type { ViewState } from "./data/state";

const ORIGIN_LABELS: Readonly<Record<PaAcceptanceReworkDto["origin"], string>> = {
  synthetic: "合成数据",
  real: "真实数据",
  mixed: "合成与真实混合",
  unknown: "来源未知",
};

const EVIDENCE_KIND_LABELS: Readonly<Record<string, string>> = {
  offline_test: "离线测试（机器证据）",
  real_device: "真机验证（机器证据）",
  screenshot: "截图（不作为通过证据）",
  manual: "人工判断（不作为通过证据）",
};

function ReworkItemCard({ item }: { readonly item: PaReworkItemDto }) {
  return (
    <article
      className="hq-wb-card"
      data-testid={`pa-acceptance-rework-item-${item.id}`}
    >
      <h4 className="hq-wb-card-title">
        {item.title}{" "}
        <span data-testid={`pa-acceptance-rework-status-${item.id}`}>
          {item.statusLabel}
        </span>{" "}
        <span data-testid={`pa-acceptance-rework-recovery-${item.id}`}>
          {item.recoveryLabel}
        </span>
      </h4>
      <p className="hq-wb-muted">
        id={item.id} · owner={item.owner} · goalId={item.goalId} · projectId={item.projectId} ·
        来源={ORIGIN_LABELS[item.origin]} · 打开时间={item.openedAt} · 复发恢复=
        {item.recoveryStatus} · 退回 {item.returnCount} 次 · 版本 {item.versionCount} 个 · 复测{" "}
        {item.retestCount} 次 · 失败复测 {item.failedRetestCount} 次 · 复发 {item.recurrenceCount}{" "}
        次 · 重新打开 {item.reopenCount} 次
      </p>

      {item.blocked && (
        <div
          className="hq-view-banner"
          data-testid={`pa-acceptance-rework-blocked-${item.id}`}
          role="status"
        >
          <p className="hq-wb-card-title">数据不可信，已 fail-closed（不判通过）</p>
          <p className="hq-wb-muted">
            该返工项存在缺失引用、序列断裂或矛盾记录；只展示原始记录，不给出通过结论。
          </p>
        </div>
      )}

      <section
        className="hq-wb-card"
        data-testid={`pa-acceptance-rework-standard-${item.id}`}
      >
        <h5 className="hq-wb-card-title">不可改写的原验收标准</h5>
        {item.boundStandard === null ? (
          <p className="hq-wb-muted">原验收标准缺失，无法确认返工边界。</p>
        ) : (
          <>
            <p>
              standardId={item.boundStandard.standardId} · 修订{" "}
              {item.boundStandard.revision} · 标题：{item.boundStandard.title}
            </p>
            <p>验收要求：{item.boundStandard.acceptance}</p>
            <ul className="hq-view-list">
              {item.boundStandard.criteria.map((criterion) => (
                <li key={criterion}>{criterion}</li>
              ))}
            </ul>
            <p className="hq-wb-muted">
              内容哈希（SHA-256）：{item.boundStandard.contentSha256}
            </p>
          </>
        )}
      </section>

      <section
        className="hq-wb-card"
        data-testid={`pa-acceptance-rework-sample-${item.id}`}
      >
        <h5 className="hq-wb-card-title">失败样本与相关回归</h5>
        {item.failedSample === null ? (
          <p className="hq-wb-muted">失败样本缺失，不能进入通过判定。</p>
        ) : (
          <>
            <p>
              反例：{item.failedSample.counterexampleRef} · 失败摘要：
              {item.failedSample.failureSummary} · 证据：
              {item.failedSample.evidenceRef} · 记录时间={item.failedSample.recordedAt}
            </p>
          </>
        )}
        <p className="hq-wb-muted">
          相关回归：{item.relatedRegressionRefs.join("、")}
        </p>
      </section>

      <section
        className="hq-wb-card"
        data-testid={`pa-acceptance-rework-history-${item.id}`}
      >
        <h5 className="hq-wb-card-title">退回、返工版本与复测</h5>
        <ul className="hq-view-list">
          {item.returns.map((entry) => (
            <li
              key={entry.id}
              data-testid={`pa-acceptance-rework-return-${item.id}-${entry.returnNumber}`}
            >
              退回 #{entry.returnNumber}：{entry.owner} · {entry.reason} · 原标准=
              {entry.standardId}@{entry.standardRevision} · 样本={entry.failedSampleId} ·
              退回人={entry.returnedBy} · {entry.returnedAt}
            </li>
          ))}
          {item.versions.map((entry) => (
            <li
              key={entry.id}
              data-testid={`pa-acceptance-rework-version-${item.id}-${entry.versionNumber}`}
            >
              版本 v{entry.versionNumber}：{entry.id} · 前序=
              {entry.previousVersionId ?? "无（首版）"} · 负责人={entry.owner} · 成果=
              {entry.artifactRef} · 证据={entry.evidenceRefs.join("、")} · {entry.submittedAt}
            </li>
          ))}
          {item.retests.map((entry) => (
            <li
              key={entry.id}
              data-testid={`pa-acceptance-rework-retest-${item.id}-${entry.attempt}`}
            >
              复测 #{entry.attempt}（版本 v{entry.versionNumber}）：反例{" "}
              {entry.counterexampleRef}={entry.counterexampleResult} · 回归：
              {entry.regressionRuns
                .map((run) => `${run.ref}=${run.result}`)
                .join("、")}{" "}
              · 机器证据={EVIDENCE_KIND_LABELS[entry.evidenceKind] ?? entry.evidenceKind}（
              {entry.evidenceStatus}）· {entry.evidenceRef} · 合格=
              {entry.qualified ? "是" : "否"} · {entry.retestedAt}
            </li>
          ))}
          {item.recurrences.map((entry) => (
            <li
              key={entry.id}
              data-testid={`pa-acceptance-rework-recurrence-${item.id}-${entry.recurrenceNumber}`}
            >
              复发 #{entry.recurrenceNumber}：版本 v{entry.versionNumber} 于复测 #
              {entry.afterAttempt} 后复发 · 样本={entry.failedSampleId} · 反例=
              {entry.counterexampleRef} · {entry.description} · 发现人={entry.detectedBy} ·{" "}
              {entry.detectedAt}
            </li>
          ))}
        </ul>
        <p className="hq-wb-muted">
          最新版本：{item.latestVersionId ?? "无"} · 最新复测尝试：
          {item.latestRetestAttempt ?? "无"} · 最新复测合格：
          {item.latestRetestQualified ? "是" : "否"} · 当前判定：{item.statusLabel}（
          {item.status}）
        </p>
      </section>
    </article>
  );
}

export function AcceptanceReworkView({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaAcceptanceReworkDto>;
  readonly onRetry?: () => void;
}) {
  if (state.status !== "ok") {
    return (
      <section className="hq-wb-card" data-testid="pa-acceptance-rework-view">
        <h3 className="hq-wb-card-title">返工与复发恢复（KR1.4 F2）</h3>
        <StatePanel testId="pa-acceptance-rework-state" state={state} onRetry={onRetry} />
      </section>
    );
  }
  const view = readAcceptanceRework(state.data);
  if (view === null) {
    return (
      <section className="hq-wb-card" data-testid="pa-acceptance-rework-view">
        <h3 className="hq-wb-card-title">返工与复发恢复（KR1.4 F2）</h3>
        <div className="hq-view-error" data-testid="pa-acceptance-rework-invalid">
          <p className="hq-wb-error-title">
            PA 返工与复发数据格式不合法或派生结果不一致，已 fail-closed。
          </p>
          <p className="hq-wb-muted">
            不渲染部分数据，也不把返工项或整体结论显示为通过；全部保持未知，等待重新读取。
          </p>
          {onRetry !== undefined && (
            <button
              type="button"
              className="hq-wb-btn"
              data-testid="pa-acceptance-rework-invalid-retry"
              onClick={onRetry}
            >
              重试
            </button>
          )}
        </div>
      </section>
    );
  }
  const verdict = view.finalResult.verdict;
  return (
    <section className="hq-wb-card" data-testid="pa-acceptance-rework-view">
      <h3 className="hq-wb-card-title">返工与复发恢复（KR1.4 F2）</h3>
      <p className="hq-wb-muted" data-testid="pa-acceptance-rework-note">
        失败验收项退回原负责人并保留不可改写的原验收标准与失败样本；返工新版本必须重跑同一反例与相关回归并附机器证据；
        复发会重新打开并单独跟踪恢复；新需求只能追加新标准修订，不能改写原验收标准。
      </p>
      <p className="hq-wb-muted" data-testid="pa-acceptance-rework-origin">
        数据来源：{ORIGIN_LABELS[view.origin]}（{view.origin}）
      </p>
      <dl className="hq-wb-kv" data-testid="pa-acceptance-rework-counts">
        <div>
          <dt>返工项</dt>
          <dd data-testid="pa-acceptance-rework-count-items">{view.counts.items}</dd>
        </div>
        <div>
          <dt>返工后通过 / 待返工 / 复发未恢复 / 未知</dt>
          <dd data-testid="pa-acceptance-rework-count-statuses">
            {view.counts.passed} / {view.counts.returned} / {view.counts.recurred} /{" "}
            {view.counts.unknown}
          </dd>
        </div>
        <div>
          <dt>标准修订 / 退回 / 版本 / 复测 / 失败复测 / 复发 / 重新打开</dt>
          <dd data-testid="pa-acceptance-rework-count-breakdown">
            {view.counts.standards} / {view.counts.returns} / {view.counts.versions} /{" "}
            {view.counts.retests} / {view.counts.failedRetests} / {view.counts.recurrences} /{" "}
            {view.counts.reopened}
          </dd>
        </div>
      </dl>

      <div
        className="hq-wb-card"
        data-testid="pa-acceptance-rework-final"
        role="status"
      >
        <h4 className="hq-wb-card-title">最终返工结论</h4>
        <p data-testid="pa-acceptance-rework-final-verdict">
          {view.finalResult.verdictLabel}（{verdict}） · 通过 {view.finalResult.numerator}/
          {view.finalResult.denominator} · 已阻断：
          {view.finalResult.blocked ? "是（存在不可信数据，不判通过）" : "否"} · 重新打开{" "}
          {view.finalResult.reopenedCount} 次
        </p>
        {verdict === "unknown" && (
          <p className="hq-wb-muted">
            存在异常记录或缺失数据时，整体结论固定为未知，不会显示为通过。
          </p>
        )}
      </div>

      <section className="hq-wb-card" data-testid="pa-acceptance-rework-standards">
        <h4 className="hq-wb-card-title">验收标准修订（原标准不可改写）</h4>
        {view.standards.length === 0 ? (
          <p className="hq-wb-muted">暂无验收标准记录。</p>
        ) : (
          <ul className="hq-view-list">
            {view.standards.map((standard) => (
              <li
                key={`${standard.standardId}@${standard.revision}`}
                data-testid={`pa-acceptance-rework-standard-${standard.standardId}-${standard.revision}`}
              >
                {standard.standardId}@{standard.revision}
                {standard.isOriginal ? "（原始标准）" : "（新需求修订）"} · {standard.title} ·
                验收要求：{standard.acceptance} · 判定项：{standard.criteria.join("、")} · 变更原因：
                {standard.changeReason} · 决策人={standard.decider} · 哈希=
                {standard.contentSha256} · {standard.recordedAt}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-acceptance-rework-items">
        <h4 className="hq-wb-card-title">返工项</h4>
        {view.items.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-acceptance-rework-empty">
            暂无返工项记录；无数据时不判定通过。
          </p>
        ) : (
          view.items.map((item) => <ReworkItemCard key={item.id} item={item} />)
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-acceptance-rework-exceptions">
        <h4 className="hq-wb-card-title">异常与阻断记录</h4>
        {view.exceptions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-acceptance-rework-exceptions-empty">
            无异常记录。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.exceptions.map((exception, index) => (
              <li
                key={`${exception.kind}-${exception.identity}-${index}`}
                data-testid={`pa-acceptance-rework-exception-${index}`}
              >
                {exception.kind} · {exception.identity} · {exception.message}
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

export { REWORK_FINAL_LABELS, REWORK_RECOVERY_LABELS, REWORK_STATUS_LABELS };

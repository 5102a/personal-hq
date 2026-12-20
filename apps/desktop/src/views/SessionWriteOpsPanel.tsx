import { useEffect, useState } from "react";
import {
  WRITE_ACTIONS,
  describeIpcError,
  sfWriteConfirm,
  sfWritePreflight,
  type IpcErrorPresentation,
  type WriteAction,
  type WriteConfirmDto,
  type WritePreflightDto,
} from "../ipc";
import { formatBooleanUnknown, formatUnknown, formatUnknownList } from "./format";
import {
  WRITE_ACTION_LABELS,
  buildConfirmArgs,
  confirmBlockers,
  gateForErrorKind,
  receiptStatusLabel,
  type WriteGate,
} from "./writeOps";

export interface SessionWriteOpsPanelProps {
  readonly sessionId: string | null;
  readonly factoryId: string | null;
  readonly projectId: string | null;
}

type WriteOutcome =
  | { readonly kind: "receipt"; readonly receipt: WriteConfirmDto }
  | { readonly kind: "error"; readonly presentation: IpcErrorPresentation };

function ErrorBlock({
  presentation,
  prefix,
}: {
  readonly presentation: IpcErrorPresentation;
  readonly prefix: string;
}) {
  // Preflight errors keep `<prefix>-error-*` ids; confirm errors use the
  // handoff-mandated `write-result-code|kind|detail` ids.
  const isResult = prefix === "write-result";
  return (
    <div className="hq-write-error" data-testid={`${prefix}-error`}>
      <p className="hq-write-error-title" data-testid={`${prefix}-error-title`}>
        {presentation.title}
      </p>
      <p
        className="hq-write-mono"
        data-testid={isResult ? "write-result-code" : `${prefix}-error-code`}
      >
        错误码：{presentation.code}
      </p>
      <p
        className="hq-write-muted"
        data-testid={isResult ? "write-result-kind" : `${prefix}-error-kind`}
      >
        分类：{presentation.kind} · 来源：{presentation.source} · 手动重试：
        {presentation.allowsManualRetry ? "可用" : "不提供"}
      </p>
      <p
        className="hq-write-muted"
        data-testid={isResult ? "write-result-detail" : `${prefix}-error-detail`}
      >
        {presentation.detail}
      </p>
    </div>
  );
}

function SnapshotFacts({ preflight }: { readonly preflight: WritePreflightDto }) {
  const snapshot = preflight.snapshot;
  const facts: readonly (readonly [string, string, string])[] = [
    ["status", "会话状态", formatUnknown(snapshot.status)],
    ["stage", "当前阶段", formatUnknown(snapshot.currentStage)],
    ["health", "健康状态", formatUnknown(snapshot.healthStatus)],
    ["health-reason", "健康原因", formatUnknown(snapshot.healthReason)],
    ["wait-reason", "等待原因", formatUnknown(snapshot.waitReason)],
    ["approval-id", "审批 ID", formatUnknown(snapshot.approvalId)],
    ["provenance", "审批来源", formatUnknown(snapshot.approvalProvenance)],
    ["actions-kind", "待处理动作", formatUnknown(snapshot.actionsKind)],
    ["next-action", "下一步动作", formatUnknown(snapshot.nextAction)],
    ["receipt-digest", "回执摘要", formatUnknown(snapshot.receiptDigest)],
    ["related-run", "关联 Run", formatUnknown(snapshot.relatedRunId)],
    ["error", "会话错误", formatUnknown(snapshot.error)],
    ["revision", "修订号", String(preflight.expectedRevision)],
    ["confirm-digest", "确认摘要", formatUnknown(preflight.confirmDigest)],
  ];
  return (
    <div className="hq-write-snapshot" data-testid="write-preflight-snapshot">
      <dl className="hq-wb-kv">
        {facts.map(([key, label, value]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd data-testid={`write-snapshot-${key}`}>{value}</dd>
          </div>
        ))}
      </dl>
      {preflight.blocked ? (
        <div className="hq-write-error" data-testid="write-block-reason">
          <p className="hq-write-mono" data-testid="write-block-reason-code">
            阻断码：{formatUnknown(preflight.blockReasonCode)}
          </p>
          <p className="hq-write-muted" data-testid="write-block-reason-detail">
            {formatUnknown(preflight.blockReason)}
          </p>
        </div>
      ) : null}
      {preflight.needsReconciliation ? (
        <p className="hq-write-warning" data-testid="write-needs-reconciliation">
          健康状态为 needs_reconciliation / unconfirmed：必须先对账，不能直接批准、拒绝、恢复或取消。
        </p>
      ) : null}
      {preflight.requiresGrantRef ? (
        <p className="hq-write-warning" data-testid="write-grant-ref-required">
          严格审批模式：批准/拒绝必须提供 64 位小写十六进制 grantRef。
        </p>
      ) : null}
    </div>
  );
}

function ReconcileFacts({ preflight }: { readonly preflight: WritePreflightDto }) {
  const reconcile = preflight.reconcile;
  if (reconcile === null) {
    return null;
  }
  return (
    <div className="hq-write-snapshot" data-testid="write-reconcile-preflight">
      <dl className="hq-wb-kv">
        <div>
          <dt>对账分类</dt>
          <dd data-testid="write-reconcile-classification">
            {formatUnknown(reconcile.classification)}
          </dd>
        </div>
        <div>
          <dt>可应用</dt>
          <dd data-testid="write-reconcile-can-apply">{formatBooleanUnknown(reconcile.canApply)}</dd>
        </div>
        <div>
          <dt>保持项</dt>
          <dd data-testid="write-reconcile-holds">{formatUnknownList(reconcile.holds)}</dd>
        </div>
        <div>
          <dt>原因</dt>
          <dd data-testid="write-reconcile-reason">{formatUnknown(reconcile.reason)}</dd>
        </div>
        <div>
          <dt>预期快照摘要</dt>
          <dd className="hq-write-mono" data-testid="write-reconcile-snapshot-digest">
            {formatUnknown(reconcile.snapshotDigest)}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function ReceiptFacts({ receipt }: { readonly receipt: WriteConfirmDto }) {
  return (
    <div className="hq-write-receipt" data-testid="write-confirm-receipt">
      <p className="hq-write-receipt-title">写操作回执</p>
      <dl className="hq-wb-kv">
        <div>
          <dt>结果</dt>
          <dd data-testid="write-receipt-outcome">{formatUnknown(receipt.outcome)}</dd>
        </div>
        <div>
          <dt>已应用</dt>
          <dd data-testid="write-receipt-applied">{formatBooleanUnknown(receipt.applied)}</dd>
        </div>
        <div>
          <dt>状态</dt>
          <dd data-testid="write-receipt-status">{receiptStatusLabel(receipt)}</dd>
        </div>
        <div>
          <dt>分类</dt>
          <dd data-testid="write-receipt-classification">
            {formatUnknown(receipt.classification)}
          </dd>
        </div>
        <div>
          <dt>原因</dt>
          <dd data-testid="write-receipt-reason">{formatUnknown(receipt.reason)}</dd>
        </div>
        <div>
          <dt>保持项</dt>
          <dd data-testid="write-receipt-holds">{formatUnknownList(receipt.holds)}</dd>
        </div>
        <div>
          <dt>HTTP 状态</dt>
          <dd data-testid="write-receipt-http-status">{String(receipt.httpStatus)}</dd>
        </div>
      </dl>
    </div>
  );
}

export function SessionWriteOpsPanel({
  sessionId,
  factoryId,
  projectId,
}: SessionWriteOpsPanelProps) {
  const [action, setAction] = useState<WriteAction>("approve");
  const [preflight, setPreflight] = useState<WritePreflightDto | null>(null);
  const [preflightError, setPreflightError] = useState<IpcErrorPresentation | null>(null);
  const [basis, setBasis] = useState("");
  const [grantRef, setGrantRef] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [pending, setPending] = useState<"preflight" | "confirm" | null>(null);
  const [outcome, setOutcome] = useState<WriteOutcome | null>(null);

  // Scope or action changes invalidate any preflight snapshot and receipt so a
  // confirmation digest from one session can never be applied to another.
  useEffect(() => {
    setPreflight(null);
    setPreflightError(null);
    setBasis("");
    setGrantRef("");
    setAcknowledged(false);
    setPending(null);
    setOutcome(null);
  }, [sessionId, factoryId, projectId, action]);

  const scopeReady =
    sessionId !== null &&
    sessionId.trim().length > 0 &&
    factoryId !== null &&
    factoryId.trim().length > 0;
  const activePreflight =
    preflight !== null &&
    preflight.action === action &&
    preflight.sessionId === sessionId &&
    preflight.factoryId === factoryId &&
    preflight.projectId === projectId
      ? preflight
      : null;
  const draft = { basis, grantRef, acknowledged };
  const blockers = confirmBlockers(activePreflight, action, draft);
  const confirmDisabled = pending !== null || activePreflight === null || blockers.length > 0;
  const preflightDisabled = pending !== null || !scopeReady;

  const gate: WriteGate =
    outcome?.kind === "error"
      ? gateForErrorKind(outcome.presentation.kind)
      : outcome?.kind === "receipt"
        ? "green"
        : preflightError !== null
          ? gateForErrorKind(preflightError.kind)
          : activePreflight?.blocked
            ? "red"
            : activePreflight?.needsReconciliation
              ? "yellow"
              : activePreflight?.requiresGrantRef
                ? "yellow"
                : "idle";

  async function runPreflight(): Promise<void> {
    if (!scopeReady || sessionId === null || factoryId === null || pending !== null) {
      return;
    }
    setPending("preflight");
    setPreflight(null);
    setPreflightError(null);
    setOutcome(null);
    setAcknowledged(false);
    try {
      const next = await sfWritePreflight({
        sessionId,
        action,
        factoryId,
        projectId: projectId ?? null,
      });
      if (!next.requiresGrantRef) {
        setGrantRef("");
      }
      setPreflight(next);
    } catch (error: unknown) {
      setPreflightError(describeIpcError(error));
    } finally {
      setPending(null);
    }
  }

  async function runConfirm(): Promise<void> {
    if (activePreflight === null || confirmDisabled) {
      return;
    }
    const args = buildConfirmArgs(activePreflight, action, { factoryId, projectId }, draft);
    setPending("confirm");
    setOutcome(null);
    setAcknowledged(false);
    setGrantRef("");
    try {
      const receipt = await sfWriteConfirm(args);
      // A completed write invalidates the preflight snapshot; any further
      // action must start from a fresh preflight.
      setPreflight(null);
      setOutcome({ kind: "receipt", receipt });
    } catch (error: unknown) {
      // Result may be unknown (e.g. 5xx). Never auto-replay; drop the snapshot
      // so the user must re-preflight before confirming again.
      setPreflight(null);
      setOutcome({ kind: "error", presentation: describeIpcError(error) });
    } finally {
      setPending(null);
    }
  }

  return (
    <section
      className="hq-wb-card hq-write-ops"
      data-testid="write-ops-panel"
      data-write-gate={gate}
      data-write-pending={pending ?? "idle"}
    >
      <header className="hq-write-header">
        <h3 className="hq-wb-card-title">受控写操作</h3>
        <span className="hq-write-badge">两步确认 · 预检 → 确认</span>
      </header>

      {!scopeReady ? (
        <p className="hq-wb-muted" data-testid="write-scope-missing">
          需要先选择工厂与会话，才能预检受控写操作。
        </p>
      ) : null}

      <div className="hq-write-actions" role="group" aria-label="写操作动作">
        {WRITE_ACTIONS.map((candidate) => (
          <button
            key={candidate}
            type="button"
            className={`hq-wb-btn${candidate === action ? " is-active" : ""}`}
            aria-pressed={candidate === action}
            data-testid={`write-action-${candidate}`}
            disabled={pending !== null}
            onClick={() => setAction(candidate)}
          >
            {WRITE_ACTION_LABELS[candidate]}
          </button>
        ))}
      </div>

      <div className="hq-write-row">
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="write-preflight-button"
          disabled={preflightDisabled}
          onClick={() => void runPreflight()}
        >
          {pending === "preflight" ? "预检中…" : "预检"}
        </button>
        <span className="hq-wb-muted" data-testid="write-scope-summary">
          会话={formatUnknown(sessionId)} · 工厂={formatUnknown(factoryId)} · 项目=
          {formatUnknown(projectId)}
        </span>
      </div>

      {preflightError !== null ? (
        <ErrorBlock presentation={preflightError} prefix="write-preflight" />
      ) : null}

      {activePreflight !== null ? (
        <>
          <SnapshotFacts preflight={activePreflight} />
          <ReconcileFacts preflight={activePreflight} />
          {action === "approve" || action === "reject" ? (
            <div className="hq-write-form">
              <label className="hq-write-label" htmlFor="write-basis-input">
                审批依据（必填）
              </label>
              <textarea
                id="write-basis-input"
                className="hq-write-textarea"
                data-testid="write-basis-input"
                rows={3}
                value={basis}
                disabled={pending !== null}
                onChange={(event) => setBasis(event.target.value)}
              />
              {activePreflight.requiresGrantRef ? (
                <>
                  <label className="hq-write-label" htmlFor="write-grant-ref-input">
                    授权引用 grantRef（严格模式必填，64 位小写十六进制；不回显）
                  </label>
                  <input
                    id="write-grant-ref-input"
                    className="hq-write-input"
                    data-testid="write-grant-ref-input"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={grantRef}
                    disabled={pending !== null}
                    onChange={(event) => setGrantRef(event.target.value)}
                  />
                </>
              ) : null}
            </div>
          ) : null}

          <label className="hq-write-ack">
            <input
              type="checkbox"
              data-testid="write-confirm-checkbox"
              checked={acknowledged}
              disabled={pending !== null || activePreflight.blocked}
              onChange={(event) => setAcknowledged(event.target.checked)}
            />
            我已核对预检快照与确认摘要，确认执行该写操作
          </label>

          {blockers.length > 0 ? (
            <ul className="hq-write-blockers" data-testid="write-confirm-blockers">
              {blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          ) : null}

          <button
            type="button"
            className="hq-wb-btn hq-write-confirm-btn"
            data-testid="write-confirm-button"
            disabled={confirmDisabled}
            onClick={() => void runConfirm()}
          >
            {pending === "confirm" ? "提交中…" : "确认执行"}
          </button>
        </>
      ) : null}

      {outcome?.kind === "receipt" ? <ReceiptFacts receipt={outcome.receipt} /> : null}
      {outcome?.kind === "error" ? (
        <ErrorBlock presentation={outcome.presentation} prefix="write-result" />
      ) : null}
    </section>
  );
}

export default SessionWriteOpsPanel;

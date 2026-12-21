import { useState, type ReactNode } from "react";
import { StatePanel } from "../components/StatePanel";
import {
  describeIpcError,
  paGoalDraft,
  paGoalProposalConfirm,
  paGoalProposalPreview,
  paGoalReviseConfirm,
  type DesktopSkeletonStatus,
  type IpcErrorPresentation,
  type PaGoalClarifyDto,
  type PaGoalDraftDto,
  type PaGoalProposalConfirmDto,
  type PaGoalProposalPreviewDto,
  type PaGoalReviseConfirmDto,
  type PaGoalWorkspaceGoalDto,
} from "../ipc";
import { gateOnHost, type ViewState } from "./data/state";
import { formatUnknown, formatUnknownList } from "./format";
import { usePaGoalWorkspaceQuery } from "./hooks/useRegisteredSources";

function errorPresentation(error: unknown): IpcErrorPresentation {
  return describeIpcError(error);
}

function randomUuid(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    const value = char === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

function shortGoalHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function makeIdempotencyKey(
  prefix: "a1" | "c1",
  goalId: string,
  baseRevision: number,
  uuid: string = randomUuid(),
): string {
  const suffix = `-${baseRevision}-${uuid}`;
  const maxGoalPart = IDEMPOTENCY_KEY_MAX_LENGTH - prefix.length - 1 - suffix.length;
  let goalPart = goalId;
  if (goalPart.length > maxGoalPart) {
    const hash = shortGoalHash(goalId);
    const keep = Math.max(1, maxGoalPart - hash.length - 1);
    goalPart = `${goalId.slice(0, keep)}-${hash}`;
  }
  return `${prefix}-${goalPart}${suffix}`;
}

function ErrorNote({
  testId,
  error,
}: {
  readonly testId: string;
  readonly error: IpcErrorPresentation;
}) {
  return (
    <div className="hq-view-error" data-testid={testId}>
      <p className="hq-wb-error-title">{error.title}</p>
      <p className="hq-wb-error-code" data-testid={`${testId}-code`}>
        {error.code}
      </p>
      <p className="hq-wb-muted">{error.detail}</p>
    </div>
  );
}

function ListBlock({
  testId,
  title,
  items,
  empty = "无",
}: {
  readonly testId: string;
  readonly title: string;
  readonly items: readonly string[];
  readonly empty?: string;
}) {
  return (
    <div data-testid={testId}>
      <dt>{title}</dt>
      <dd>
        {items.length === 0 ? (
          empty
        ) : (
          <ul className="hq-view-list">
            {items.map((item, index) => (
              <li key={`${item}-${index}`}>{item}</li>
            ))}
          </ul>
        )}
      </dd>
    </div>
  );
}

function GoalHistory({ goal }: { readonly goal: PaGoalWorkspaceGoalDto }) {
  return (
    <section className="hq-wb-card" data-testid="pa-goal-history">
      <h3 className="hq-wb-card-title">目标修订历史（append-only）</h3>
      <p className="hq-wb-muted" data-testid="pa-goal-current">
        当前 revision={formatUnknown(goal.revision)} · title={formatUnknown(goal.title)} · owner=
        {formatUnknown(goal.owner)} · acceptance={formatUnknown(goal.acceptance)} · priority=
        {formatUnknown(goal.priority)} · constraints={formatUnknownList(goal.constraints)}
        {goal.priorityNote ? ` · priorityNote=${goal.priorityNote}` : ""}
      </p>
      {goal.revisions.length === 0 ? (
        <p className="hq-wb-muted" data-testid="pa-goal-history-empty">
          暂无修订历史。
        </p>
      ) : (
        <ul className="hq-view-list" data-testid="pa-goal-revisions">
          {[...goal.revisions].reverse().map((revision) => (
            <li key={`${revision.id}-${revision.revision}`} data-testid={`pa-goal-revision-${revision.revision}`}>
              r{revision.revision}
              {revision.previousRevision !== null ? ` ← r${revision.previousRevision}` : ""} ·{" "}
              {formatUnknown(revision.title)} · owner={formatUnknown(revision.owner)} · acceptance=
              {formatUnknown(revision.acceptance)} · constraints={formatUnknownList(revision.constraints)}
              {revision.priorityNote ? ` · priorityNote=${revision.priorityNote}` : ""} · decider=
              {formatUnknown(revision.decider)} · source={formatUnknown(revision.source)} · recordedAt=
              {formatUnknown(revision.recordedAt)}
            </li>
          ))}
        </ul>
      )}
      {goal.adjustments.length === 0 ? (
        <p className="hq-wb-muted" data-testid="pa-goal-adjustments-empty">
          暂无已记录调整。
        </p>
      ) : (
        <ul className="hq-view-list" data-testid="pa-goal-adjustments">
          {goal.adjustments.map((adjustment, index) => (
            <li key={`${adjustment.kind}-${adjustment.createdAt}-${index}`}>
              {adjustment.kind} · r{adjustment.baseRevision} → r{adjustment.resultRevision} · decider=
              {formatUnknown(adjustment.decider)} · {formatUnknown(adjustment.createdAt)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface A1Pending {
  readonly result: PaGoalDraftDto;
  readonly text: string;
  readonly decider: string;
  readonly idempotencyKey: string;
}

function GoalRevisionPanel({
  goal,
  onConfirmed,
}: {
  readonly goal: PaGoalWorkspaceGoalDto;
  readonly onConfirmed: () => void;
}) {
  const [text, setText] = useState("");
  const [decider, setDecider] = useState("user");
  const [pending, setPending] = useState<A1Pending | null>(null);
  const [clarify, setClarify] = useState<PaGoalClarifyDto | null>(null);
  const [confirmed, setConfirmed] = useState<PaGoalReviseConfirmDto | null>(null);
  const [error, setError] = useState<IpcErrorPresentation | null>(null);
  const [busy, setBusy] = useState<"draft" | "confirm" | null>(null);

  async function handleDraft() {
    setBusy("draft");
    setError(null);
    setPending(null);
    setClarify(null);
    setConfirmed(null);
    try {
      const result = await paGoalDraft({ text, decider, goalId: goal.id });
      if (result.kind === "clarify") {
        setClarify(result);
        return;
      }
      setPending({
        result,
        text,
        decider,
        idempotencyKey: makeIdempotencyKey("a1", result.goalId, result.baseRevision),
      });
    } catch (caught: unknown) {
      setError(errorPresentation(caught));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirm() {
    if (pending === null) return;
    setBusy("confirm");
    setError(null);
    try {
      const result = await paGoalReviseConfirm({
        goalId: pending.result.goalId,
        text: pending.text,
        decider: pending.decider,
        idempotencyKey: pending.idempotencyKey,
        confirmDigest: pending.result.confirmDigest,
      });
      setConfirmed(result);
      setPending(null);
      setClarify(null);
      onConfirmed();
    } catch (caught: unknown) {
      setError(errorPresentation(caught));
    } finally {
      setBusy(null);
    }
  }

  function handleCancel() {
    setPending(null);
    setClarify(null);
    setConfirmed(null);
    setError(null);
  }

  return (
    <section className="hq-wb-card" data-testid="pa-a1-card">
      <h3 className="hq-wb-card-title">A1 目标修订（自然语言草案 → 显式确认）</h3>
      <p className="hq-wb-muted" data-testid="pa-a1-note">
        草案与 diff 只读、不落账；只有点击“确认修订”才会追加一条不可覆盖的修订，并记录决定人、来源与时间。
      </p>
      <label>
        目标修订文本
        <textarea
          data-testid="pa-a1-text"
          value={text}
          disabled={busy !== null}
          rows={3}
          placeholder="例如：再加一条限制：不要中断已经在制的任务"
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <label>
        决定人
        <input
          data-testid="pa-a1-decider"
          value={decider}
          disabled={busy !== null}
          onChange={(event) => setDecider(event.target.value)}
        />
      </label>
      <div>
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="pa-a1-draft-button"
          disabled={busy !== null || text.trim().length === 0}
          onClick={() => void handleDraft()}
        >
          生成草案
        </button>
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="pa-a1-confirm-button"
          disabled={pending === null || busy !== null}
          onClick={() => void handleConfirm()}
        >
          确认修订
        </button>
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="pa-a1-cancel-button"
          disabled={busy !== null}
          onClick={handleCancel}
        >
          取消
        </button>
      </div>

      {clarify !== null && (
        <div data-testid="pa-a1-clarify">
          <p className="hq-wb-error-title">{clarify.question}</p>
          <p className="hq-wb-muted">
            missing={formatUnknown(clarify.missing)} · 未写入任何修订。
          </p>
        </div>
      )}

      {pending !== null && (
        <div data-testid="pa-a1-draft">
          <dl className="hq-wb-kv">
            <div>
              <dt>目标</dt>
              <dd>{pending.result.goalId}</dd>
            </div>
            <div>
              <dt>修订</dt>
              <dd>
                r{pending.result.baseRevision} → r{pending.result.proposedRevision}
                {pending.result.noChange ? "（无变化）" : ""}
              </dd>
            </div>
            <div data-testid="pa-a1-draft-title">
              <dt>title</dt>
              <dd>{pending.result.draft.title}</dd>
            </div>
            <div>
              <dt>owner</dt>
              <dd>{pending.result.draft.owner}</dd>
            </div>
            <div>
              <dt>acceptance</dt>
              <dd>{pending.result.draft.acceptance}</dd>
            </div>
            <div>
              <dt>priority</dt>
              <dd>{pending.result.draft.priority}</dd>
            </div>
            <div>
              <dt>priorityNote</dt>
              <dd>{formatUnknown(pending.result.draft.priorityNote)}</dd>
            </div>
            <div data-testid="pa-a1-diff-lines">
              <dt>diff</dt>
              <dd>
                <ul className="hq-view-list">
                  {pending.result.diffLines.map((line, index) => (
                    <li key={`${line}-${index}`}>{line}</li>
                  ))}
                </ul>
              </dd>
            </div>
            <div data-testid="pa-a1-constraints">
              <dt>constraints</dt>
              <dd>
                {formatUnknownList(pending.result.diff.constraints.before)} →{" "}
                {formatUnknownList(pending.result.diff.constraints.after)}
              </dd>
            </div>
            <div>
              <dt>decider / source</dt>
              <dd>
                {pending.result.draft.decider} / {pending.result.draft.source}
              </dd>
            </div>
            <div data-testid="pa-a1-confirm-digest">
              <dt>confirmDigest</dt>
              <dd>{pending.result.confirmDigest}</dd>
            </div>
          </dl>
        </div>
      )}

      {confirmed !== null && (
        <div data-testid="pa-a1-confirm-result">
          <p>
            {confirmed.kind === "revised"
              ? `已写入 append-only 修订 r${confirmed.revision}（previous r${confirmed.previousRevision}）`
              : `无变化，已记录确认（当前 r${confirmed.revision}）`}
            {confirmed.replayed ? " · 幂等重放，未新增修订" : ""}
          </p>
          <dl className="hq-wb-kv">
            <div>
              <dt>adjustmentId</dt>
              <dd>{confirmed.adjustmentId}</dd>
            </div>
            <div>
              <dt>decider</dt>
              <dd>{confirmed.decider}</dd>
            </div>
            <div>
              <dt>recordedAt</dt>
              <dd>{confirmed.recordedAt}</dd>
            </div>
            <div>
              <dt>source</dt>
              <dd>{confirmed.source}</dd>
            </div>
          </dl>
        </div>
      )}

      {error !== null && <ErrorNote testId="pa-a1-error" error={error} />}
    </section>
  );
}

interface C1Pending {
  readonly preview: PaGoalProposalPreviewDto;
  readonly text: string;
  readonly decider: string;
  readonly acceptanceChange: string | null;
  readonly idempotencyKey: string;
}

function DirectionAdjustmentPanel({
  goal,
  onConfirmed,
}: {
  readonly goal: PaGoalWorkspaceGoalDto;
  readonly onConfirmed: () => void;
}) {
  const [text, setText] = useState("");
  const [decider, setDecider] = useState("user");
  const [acceptanceChange, setAcceptanceChange] = useState("");
  const [pending, setPending] = useState<C1Pending | null>(null);
  const [clarify, setClarify] = useState<PaGoalClarifyDto | null>(null);
  const [confirmed, setConfirmed] = useState<PaGoalProposalConfirmDto | null>(null);
  const [error, setError] = useState<IpcErrorPresentation | null>(null);
  const [backNote, setBackNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "confirm" | null>(null);

  async function handlePreview() {
    setBusy("preview");
    setError(null);
    setPending(null);
    setClarify(null);
    setConfirmed(null);
    setBackNote(null);
    const normalizedAcceptance = acceptanceChange.trim().length > 0 ? acceptanceChange.trim() : null;
    try {
      const result = await paGoalProposalPreview({
        goalId: goal.id,
        text,
        decider,
        proposalId: null,
        acceptanceChange: normalizedAcceptance,
      });
      if (result.kind === "clarify") {
        setClarify(result);
        return;
      }
      setPending({
        preview: result,
        text,
        decider,
        acceptanceChange: normalizedAcceptance,
        idempotencyKey: makeIdempotencyKey("c1", result.goalId, result.baseRevision),
      });
    } catch (caught: unknown) {
      setError(errorPresentation(caught));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirm() {
    if (pending === null) return;
    setBusy("confirm");
    setError(null);
    try {
      const result = await paGoalProposalConfirm({
        goalId: pending.preview.goalId,
        text: pending.text,
        decider: pending.decider,
        idempotencyKey: pending.idempotencyKey,
        confirmDigest: pending.preview.confirmDigest,
        proposalId: pending.preview.proposalId,
        acceptanceChange: pending.acceptanceChange,
      });
      setConfirmed(result);
      setPending(null);
      setClarify(null);
      setBackNote(null);
      onConfirmed();
    } catch (caught: unknown) {
      setError(errorPresentation(caught));
    } finally {
      setBusy(null);
    }
  }

  function handleBack() {
    setPending(null);
    setClarify(null);
    setConfirmed(null);
    setError(null);
    setBackNote("原计划保持不变，无修改");
  }

  return (
    <section className="hq-wb-card" data-testid="pa-c1-card">
      <h3 className="hq-wb-card-title">C1 方向调整（只读预览 → 确认落账）</h3>
      <p className="hq-wb-muted" data-testid="pa-c1-note">
        预览只读：保留原目标与验收、不改任务状态与顺序；确认后仅记录具体影响、决定人与确认时间。
      </p>
      <label>
        方向调整文本
        <textarea
          data-testid="pa-c1-text"
          value={text}
          disabled={busy !== null}
          rows={3}
          placeholder="例如：本地影音优先，AD 串流等待新版 AD"
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <label>
        决定人
        <input
          data-testid="pa-c1-decider"
          value={decider}
          disabled={busy !== null}
          onChange={(event) => setDecider(event.target.value)}
        />
      </label>
      <label>
        验收变更（可选；留空保留原验收）
        <input
          data-testid="pa-c1-acceptance-input"
          value={acceptanceChange}
          disabled={busy !== null}
          placeholder="留空 = 保留原验收"
          onChange={(event) => setAcceptanceChange(event.target.value)}
        />
      </label>
      <div>
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="pa-c1-preview-button"
          disabled={busy !== null || text.trim().length === 0}
          onClick={() => void handlePreview()}
        >
          预览方向调整
        </button>
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="pa-c1-confirm-button"
          disabled={pending === null || busy !== null}
          onClick={() => void handleConfirm()}
        >
          确认落账
        </button>
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="pa-c1-back-button"
          disabled={busy !== null}
          onClick={handleBack}
        >
          返回
        </button>
      </div>

      {clarify !== null && (
        <div data-testid="pa-c1-clarify">
          <p className="hq-wb-error-title">{clarify.question}</p>
          <p className="hq-wb-muted">
            missing={formatUnknown(clarify.missing)} · 未写入任何调整。
          </p>
        </div>
      )}

      {backNote !== null && (
        <p className="hq-wb-muted" data-testid="pa-c1-back-note">
          {backNote}
        </p>
      )}

      {pending !== null && (
        <div data-testid="pa-c1-preview">
          <dl className="hq-wb-kv">
            <div>
              <dt>proposalId / goalId</dt>
              <dd>
                {pending.preview.proposalId} / {pending.preview.goalId}
              </dd>
            </div>
            <div>
              <dt>决定人</dt>
              <dd>{pending.preview.decider}</dd>
            </div>
            <div>
              <dt>返回行为</dt>
              <dd>{pending.preview.onBack}</dd>
            </div>
            <ListBlock testId="pa-c1-continue" title="继续" items={pending.preview.continue} />
            <ListBlock testId="pa-c1-pause" title="暂缓" items={pending.preview.pause} />
            <ListBlock
              testId="pa-c1-keep-order"
              title="原单保留"
              items={pending.preview.keepOriginalOrder}
            />
            <ListBlock
              testId="pa-c1-resume"
              title="恢复条件"
              items={pending.preview.resumeCondition}
            />
            <div data-testid="pa-c1-preserved">
              <dt>保留</dt>
              <dd>
                {pending.preview.preserved.core}
                <br />
                原验收：{pending.preview.preserved.originalAcceptance}（引用{" "}
                {pending.preview.preserved.originalAcceptanceRef}）
                <br />
                验收变化：
                {pending.preview.preserved.acceptance.changed
                  ? `${pending.preview.preserved.acceptance.original} → ${pending.preview.preserved.acceptance.proposed}`
                  : "未变化"}
              </dd>
            </div>
            <div data-testid="pa-c1-affected">
              <dt>受影响对象</dt>
              <dd>
                <ul className="hq-view-list">
                  {pending.preview.affected.map((item) => (
                    <li key={`${item.objectType}-${item.objectId}`}>
                      {item.objectType}:{item.objectId} · {item.effect} · {item.impact}
                    </li>
                  ))}
                </ul>
              </dd>
            </div>
            <ListBlock
              testId="pa-c1-unaffected"
              title="不受影响"
              items={pending.preview.unaffected}
            />
            {pending.preview.acceptanceChange !== null && (
              <div data-testid="pa-c1-acceptance-change">
                <dt>验收显式变更</dt>
                <dd>
                  {pending.preview.acceptanceChange.original} →{" "}
                  {pending.preview.acceptanceChange.proposed} · 原验收引用{" "}
                  {pending.preview.acceptanceChange.originalRef}
                </dd>
              </div>
            )}
            <div>
              <dt>confirmDigest</dt>
              <dd data-testid="pa-c1-confirm-digest">{pending.preview.confirmDigest}</dd>
            </div>
          </dl>
        </div>
      )}

      {confirmed !== null && (
        <div data-testid="pa-c1-confirm-result">
          <p>
            {confirmed.kind === "recorded"
              ? `已落账方向调整：r${confirmed.baseRevision} → r${confirmed.resultRevision}`
              : `无变化，已记录确认（r${confirmed.resultRevision}）`}
            {confirmed.replayed ? " · 幂等重放，未新增记录" : ""}
          </p>
          <dl className="hq-wb-kv">
            <div>
              <dt>adjustmentId / proposalId</dt>
              <dd>
                {confirmed.adjustmentId} / {confirmed.proposalId}
              </dd>
            </div>
            <div>
              <dt>决定人</dt>
              <dd>{confirmed.decider}</dd>
            </div>
            <div>
              <dt>确认时间</dt>
              <dd>{confirmed.decidedAt}</dd>
            </div>
            <div data-testid="pa-c1-recorded">
              <dt>记录内容</dt>
              <dd>{formatUnknownList(confirmed.recorded)}</dd>
            </div>
            <ListBlock testId="pa-c1-result-affected" title="影响" items={confirmed.affected.map((item) => `${item.objectType}:${item.objectId} · ${item.effect} · ${item.impact}`)} />
            <ListBlock
              testId="pa-c1-result-unaffected"
              title="不受影响"
              items={confirmed.unaffected}
            />
            <div>
              <dt>原验收引用</dt>
              <dd>{confirmed.originalAcceptanceRef}</dd>
            </div>
            <div>
              <dt>revision</dt>
              <dd>
                r{confirmed.revision.revision} · title={confirmed.revision.title} · acceptance=
                {confirmed.revision.acceptance}
              </dd>
            </div>
          </dl>
        </div>
      )}

      {error !== null && <ErrorNote testId="pa-c1-error" error={error} />}
    </section>
  );
}

export interface PaGoalPanelsProps {
  readonly hostState: ViewState<DesktopSkeletonStatus>;
  readonly enabled: boolean;
}

/**
 * A1/C1 UI mounted inside the PA reconciliation view. The workspace query is
 * gated on host connectivity; draft/preview never write, and confirmation
 * buttons send the preview's digest only after an explicit click.
 */
export function PaGoalPanels({ hostState, enabled }: PaGoalPanelsProps) {
  const query = usePaGoalWorkspaceQuery(enabled);
  const state = gateOnHost(hostState, query);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);

  if (state.status !== "ok") {
    return (
      <section className="hq-wb-card" data-testid="pa-goal-panels">
        <h3 className="hq-wb-card-title">目标修订与方向调整</h3>
        <StatePanel
          testId="pa-goal-workspace-state"
          state={state}
          onRetry={() => void query.refetch()}
        />
      </section>
    );
  }

  if (state.data.goals.length === 0) {
    return (
      <section className="hq-wb-card" data-testid="pa-goal-panels">
        <h3 className="hq-wb-card-title">目标修订与方向调整</h3>
        <p className="hq-wb-muted" data-testid="pa-goal-workspace-empty">
          暂无 PA 目标，无法生成草案或方向调整。
        </p>
      </section>
    );
  }

  const activeGoal =
    state.data.goals.find((goal) => goal.id === selectedGoalId) ?? state.data.goals[0];
  const refresh = () => {
    void query.refetch();
  };

  let content: ReactNode = null;
  if (activeGoal !== undefined) {
    content = (
      <>
        <section className="hq-wb-card" data-testid="pa-goal-selector-card">
          <label>
            当前目标
            <select
              data-testid="pa-goal-select"
              value={activeGoal.id}
              onChange={(event) => setSelectedGoalId(event.target.value)}
            >
              {state.data.goals.map((goal) => (
                <option key={goal.id} value={goal.id}>
                  {goal.id} · {goal.title}
                </option>
              ))}
            </select>
          </label>
          <GoalHistory goal={activeGoal} />
        </section>
        <GoalRevisionPanel key={`a1-${activeGoal.id}`} goal={activeGoal} onConfirmed={refresh} />
        <DirectionAdjustmentPanel
          key={`c1-${activeGoal.id}`}
          goal={activeGoal}
          onConfirmed={refresh}
        />
      </>
    );
  }

  return (
    <section className="hq-wb-card" data-testid="pa-goal-panels">
      <h3 className="hq-wb-card-title">目标修订与方向调整</h3>
      {content}
    </section>
  );
}

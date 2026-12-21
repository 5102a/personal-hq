import { StatePanel } from "../components/StatePanel";
import type {
  PaAcceptanceReworkDto,
  PaDeliverableDto,
  PaDeliveryAcceptanceDto,
  PaDeliveryAcceptanceOriginDto,
  PaDeliveryArtifactDto,
  PaDeliveryAestheticDto,
  PaDeliveryCountsDto,
  PaDeliveryCriterionResultDto,
  PaDeliveryEvidenceDto,
  PaDeliveryEvidenceKindDto,
  PaDeliveryEvidenceStatusDto,
  PaDeliveryExceptionDto,
  PaDeliveryExceptionKindDto,
  PaDeliveryItemDto,
  PaDeliveryMissingItemDto,
  PaDeliveryReasonDto,
  PaDeliveryTechnicalDto,
  PaDeliveryToolEvidenceDto,
  PaDeliveryToolReceiptDto,
  PaDeliveryVerdictDto,
  PaDeliverableOriginDto,
} from "../ipc";
import { AcceptanceReworkView } from "./AcceptanceReworkView";
import { gateOnHost, type ViewState } from "./data/state";
import {
  useHostConnection,
  usePaAcceptanceReworkQuery,
  usePaDeliveryAcceptanceQuery,
} from "./hooks/useRegisteredSources";

const VIEW_ORIGINS: readonly PaDeliveryAcceptanceOriginDto[] = [
  "synthetic",
  "real",
  "mixed",
  "unknown",
];
const RECORD_ORIGINS: readonly PaDeliverableOriginDto[] = ["synthetic", "real", "unknown"];
const VERDICTS: readonly PaDeliveryVerdictDto[] = ["passed", "rejected", "pending_verification"];
const CRITERION_RESULTS: readonly PaDeliveryCriterionResultDto[] = [
  "passed",
  "failed",
  "pending_verification",
  "pending_user",
  "platform_limited_justified",
];
const EVIDENCE_KINDS: readonly PaDeliveryEvidenceKindDto[] = [
  "dev_complete",
  "offline_test",
  "real_device",
  "screenshot",
  "manual",
  "platform_limit",
  "none",
];
const REASONS: readonly PaDeliveryReasonDto[] = [
  "screenshot_not_real_run",
  "manual_requires_user",
  "evidence_missing",
  "platform_limit_unjustified",
  "criterion_missing",
];
const EVIDENCE_STATUSES: readonly PaDeliveryEvidenceStatusDto[] = ["passed", "failed", "unknown"];
const EXCEPTION_KINDS: readonly PaDeliveryExceptionKindDto[] = [
  "unknown_deliverable",
  "invalid_tool_receipt",
];
const OPEN_MODES = ["synthetic_preview", "read_only_locator", "unavailable"] as const;
const ARTIFACT_REASONS = [
  "unsafe_artifact_locator",
  "missing_artifact_metadata",
  "synthetic_artifact_not_materialized",
  "artifact_out_of_root",
  "artifact_unreachable",
] as const;

const VERDICT_LABELS: Readonly<Record<PaDeliveryVerdictDto, string>> = {
  passed: "通过",
  rejected: "退回缺项（未通过）",
  pending_verification: "待验证",
};

const RESULT_LABELS: Readonly<Record<PaDeliveryCriterionResultDto, string>> = {
  passed: "通过",
  failed: "未通过",
  pending_verification: "待验证",
  pending_user: "待用户",
  platform_limited_justified: "有依据的平台受限",
};

const EVIDENCE_KIND_LABELS: Readonly<Record<PaDeliveryEvidenceKindDto, string>> = {
  dev_complete: "开发完成",
  offline_test: "离线测试",
  real_device: "真机验证",
  screenshot: "截图",
  manual: "人工判断",
  platform_limit: "平台限制",
  none: "无证据",
};

const ORIGIN_LABELS: Readonly<Record<PaDeliveryAcceptanceOriginDto, string>> = {
  synthetic: "合成数据",
  real: "真实数据",
  mixed: "合成与真实混合",
  unknown: "来源未知",
};

const ARTIFACT_REASON_LABELS: Readonly<Record<string, string>> = {
  unsafe_artifact_locator: "成果位置不在允许的只读白名单内",
  missing_artifact_metadata: "缺少成果类型或摘要元数据",
  synthetic_artifact_not_materialized: "合成定位未落盘，不能冒充真实可读成果",
  artifact_out_of_root: "成果位置越出固定只读根目录（含符号链接/联接逃逸）",
  artifact_unreachable: "成果文件不存在、不是普通文件或不可读",
};

function expectedEvidenceResult(
  status: PaDeliveryEvidenceStatusDto,
  kind: "dev_complete" | "offline_test" | "real_device",
  onlyScreenshot: boolean,
): PaDeliveryCriterionResultDto {
  if (kind === "real_device" && onlyScreenshot) return "pending_verification";
  if (status === "passed") return "passed";
  if (status === "failed") return kind === "dev_complete" ? "pending_verification" : "failed";
  return "pending_verification";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isString);
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isSafeArtifactLocator(value: string): boolean {
  if (value.length === 0) return false;
  if (value.startsWith("synthetic://")) {
    const rest = value.slice("synthetic://".length);
    return rest.length > 0 && !rest.includes("..") && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(rest);
  }
  if (value.includes("\\") || value.startsWith("/") || value.includes(":")) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (value.split("/").some((part) => part.length === 0 || part === "." || part === "..")) {
    return false;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value);
}

function readArtifact(value: unknown): value is PaDeliveryArtifactDto {
  if (!isRecord(value)) return false;
  if (
    !isString(value.ref) ||
    !isString(value.kind) ||
    !isString(value.summary) ||
    typeof value.openable !== "boolean" ||
    !isOneOf(value.openMode, OPEN_MODES) ||
    value.readOnly !== true
  ) {
    return false;
  }
  const safe = isSafeArtifactLocator(value.ref);
  const isSynthetic = value.ref.startsWith("synthetic://");
  const hasMetadata = value.kind.trim().length > 0 && value.summary.trim().length > 0;
  if (value.openable) {
    // Synthetic locators are never materialized files and can never be openable.
    return (
      safe &&
      !isSynthetic &&
      hasMetadata &&
      value.openMode === "read_only_locator" &&
      value.reason === null
    );
  }
  if (!isOneOf(value.reason, ARTIFACT_REASONS)) return false;
  switch (value.reason) {
    case "unsafe_artifact_locator":
      return value.openMode === "unavailable" && !safe;
    case "missing_artifact_metadata":
      return value.openMode === "unavailable" && safe && !hasMetadata;
    case "synthetic_artifact_not_materialized":
      return value.openMode === "synthetic_preview" && safe && isSynthetic && hasMetadata;
    case "artifact_out_of_root":
    case "artifact_unreachable":
      return value.openMode === "unavailable" && safe && !isSynthetic && hasMetadata;
  }
}

function readItem(value: unknown): value is PaDeliveryItemDto {
  if (!isRecord(value)) return false;
  if (
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.title) ||
    !isOneOf(value.result, CRITERION_RESULTS) ||
    value.label !== RESULT_LABELS[value.result] ||
    !isOneOf(value.evidenceKind, EVIDENCE_KINDS) ||
    !isOneOf(value.evidenceOrigin, RECORD_ORIGINS) ||
    !isNullableString(value.detail) ||
    !(value.reason === null || isOneOf(value.reason, REASONS)) ||
    !(value.source === "evidence" || value.source === "criterion")
  ) {
    return false;
  }
  if (
    value.result === "passed" &&
    (value.evidenceKind === "screenshot" ||
      value.evidenceKind === "manual" ||
      value.evidenceKind === "none" ||
      value.evidenceKind === "platform_limit")
  ) {
    return false;
  }
  if (
    value.result === "platform_limited_justified" &&
    !isNonEmptyString(value.detail)
  ) {
    return false;
  }
  return true;
}

function readMissingItem(value: unknown): value is PaDeliveryMissingItemDto {
  return (
    isRecord(value) &&
    isNonEmptyString(value.itemId) &&
    isNonEmptyString(value.title) &&
    isNullableString(value.detail)
  );
}

function readTechnical(value: unknown, verdict: PaDeliveryVerdictDto): value is PaDeliveryTechnicalDto {
  return (
    isRecord(value) &&
    value.verdict === verdict &&
    value.verdictLabel === VERDICT_LABELS[verdict] &&
    isNonEmptyString(value.note)
  );
}

function readAesthetic(value: unknown): value is PaDeliveryAestheticDto {
  return (
    isRecord(value) &&
    value.state === "pending_user" &&
    value.label === "待用户判断" &&
    value.decidedBy === null &&
    isNonEmptyString(value.note)
  );
}

function readEvidence(value: unknown): value is PaDeliveryEvidenceDto {
  return (
    isRecord(value) &&
    isOneOf(value.devComplete, EVIDENCE_STATUSES) &&
    isOneOf(value.offlineTests, EVIDENCE_STATUSES) &&
    isOneOf(value.realDeviceVerification, EVIDENCE_STATUSES) &&
    typeof value.onlyScreenshot === "boolean"
  );
}

function readDeliverable(value: unknown): value is PaDeliverableDto {
  if (!isRecord(value)) return false;
  if (
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.title) ||
    !isNonEmptyString(value.owner) ||
    !isNullableString(value.goalId) ||
    !isOneOf(value.origin, RECORD_ORIGINS) ||
    !readArtifact(value.artifact) ||
    !isOneOf(value.verdict, VERDICTS) ||
    value.verdictLabel !== VERDICT_LABELS[value.verdict] ||
    !isString(value.recordedAt) ||
    !readTechnical(value.technical, value.verdict) ||
    !readAesthetic(value.aesthetic) ||
    !readEvidence(value.evidence) ||
    !Array.isArray(value.items) ||
    value.items.length === 0 ||
    !Array.isArray(value.missingItems)
  ) {
    return false;
  }
  if (!value.items.every(readItem) || !value.missingItems.every(readMissingItem)) return false;
  if (value.evidence.onlyScreenshot && value.verdict === "passed") return false;
  const items = value.items as readonly PaDeliveryItemDto[];
  const evidenceItem = (id: "dev_complete" | "offline_test" | "real_device") => {
    const matches = items.filter((item) => item.source === "evidence" && item.id === id);
    return matches.length === 1 ? (matches[0] ?? null) : null;
  };
  const devCompleteItem = evidenceItem("dev_complete");
  const offlineTestItem = evidenceItem("offline_test");
  const realDeviceItem = evidenceItem("real_device");
  if (devCompleteItem === null || offlineTestItem === null || realDeviceItem === null) {
    return false;
  }
  if (
    devCompleteItem.evidenceKind !== "dev_complete" ||
    offlineTestItem.evidenceKind !== "offline_test" ||
    realDeviceItem.evidenceKind !==
      (value.evidence.onlyScreenshot ? "screenshot" : "real_device")
  ) {
    return false;
  }
  if (value.evidence.onlyScreenshot && realDeviceItem.result === "passed") return false;
  if (
    devCompleteItem.result !==
      expectedEvidenceResult(value.evidence.devComplete, "dev_complete", value.evidence.onlyScreenshot) ||
    offlineTestItem.result !==
      expectedEvidenceResult(value.evidence.offlineTests, "offline_test", value.evidence.onlyScreenshot) ||
    realDeviceItem.result !==
      expectedEvidenceResult(
        value.evidence.realDeviceVerification,
        "real_device",
        value.evidence.onlyScreenshot,
      )
  ) {
    return false;
  }
  const failedIds = items
    .filter((item) => item.result === "failed")
    .map((item) => item.id);
  const pendingCount = value.items.filter(
    (item) => item.result === "pending_verification" || item.result === "pending_user",
  ).length;
  if (value.missingItems.length !== failedIds.length) return false;
  if (!value.missingItems.every((missing, index) => missing.itemId === failedIds[index])) {
    return false;
  }
  switch (value.verdict) {
    case "rejected":
      return failedIds.length > 0 && value.missingItems.length > 0;
    case "passed":
      return failedIds.length === 0 && pendingCount === 0 && value.artifact.openable;
    case "pending_verification":
      return failedIds.length === 0 && (pendingCount > 0 || !value.artifact.openable);
  }
}

function readReceipt(value: unknown): value is PaDeliveryToolReceiptDto {
  if (!isRecord(value)) return false;
  if (
    !isNonEmptyString(value.id) ||
    !isNullableString(value.receiptId) ||
    !isOneOf(value.isolation, RECORD_ORIGINS) ||
    !(value.trials === null || (isNonNegativeInteger(value.trials) && value.trials >= 1)) ||
    typeof value.valid !== "boolean" ||
    !isStringArray(value.errors) ||
    !(value.graderIndependent === null || typeof value.graderIndependent === "boolean") ||
    !(value.manifestSha256 === null || isHex64(value.manifestSha256)) ||
    value.countedAsProductAcceptance !== false ||
    !isString(value.recordedAt)
  ) {
    return false;
  }
  if (value.valid !== (value.errors.length === 0)) return false;
  if (value.summary === null) return true;
  const summary: unknown = value.summary;
  if (!isRecord(summary)) return false;
  const keys = ["total", "passed", "failed", "timeout", "rollback", "error", "denominator"];
  if (!keys.every((key) => isNonNegativeInteger(summary[key]))) return false;
  const total = summary.total as number;
  const passed = summary.passed as number;
  const failed = summary.failed as number;
  const timeout = summary.timeout as number;
  const rollback = summary.rollback as number;
  const error = summary.error as number;
  return total === passed + failed + timeout + rollback + error;
}

function readToolEvidence(value: unknown): value is PaDeliveryToolEvidenceDto {
  return (
    isRecord(value) &&
    value.role === "tool_evidence" &&
    value.countedAsProductAcceptance === false &&
    isNonEmptyString(value.note) &&
    Array.isArray(value.receipts) &&
    value.receipts.every(readReceipt)
  );
}

function readException(value: unknown): value is PaDeliveryExceptionDto {
  return (
    isRecord(value) &&
    isOneOf(value.kind, EXCEPTION_KINDS) &&
    isNonEmptyString(value.identity) &&
    isNonEmptyString(value.message)
  );
}

function readDeliveryAcceptance(data: unknown): PaDeliveryAcceptanceDto | null {
  if (!isRecord(data)) return null;
  if (
    data.schema !== "pa-delivery-acceptance/v1" ||
    !isOneOf(data.origin, VIEW_ORIGINS) ||
    !Array.isArray(data.deliverables) ||
    !data.deliverables.every(readDeliverable) ||
    !isRecord(data.counts) ||
    !readToolEvidence(data.toolEvidence) ||
    !Array.isArray(data.exceptions) ||
    !data.exceptions.every(readException)
  ) {
    return null;
  }
  const deliverables = data.deliverables as readonly PaDeliverableDto[];
  const counts = data.counts;
  const countKeys = [
    "deliverables",
    "passed",
    "rejected",
    "pendingVerification",
    "items",
    "itemsPassed",
    "itemsFailed",
    "itemsPendingVerification",
    "itemsPendingUser",
    "itemsPlatformLimited",
    "toolReceipts",
    "toolReceiptsValid",
    "toolReceiptsInvalid",
  ];
  if (!countKeys.every((key) => isNonNegativeInteger(counts[key]))) return null;
  const typed = counts as unknown as PaDeliveryCountsDto;
  const allItems = deliverables.flatMap((deliverable) => deliverable.items);
  const validReceipts = data.toolEvidence.receipts.filter((receipt) => receipt.valid).length;
  const matches =
    typed.deliverables === deliverables.length &&
    typed.passed === deliverables.filter((item) => item.verdict === "passed").length &&
    typed.rejected === deliverables.filter((item) => item.verdict === "rejected").length &&
    typed.pendingVerification ===
      deliverables.filter((item) => item.verdict === "pending_verification").length &&
    typed.items === allItems.length &&
    typed.itemsPassed === allItems.filter((item) => item.result === "passed").length &&
    typed.itemsFailed === allItems.filter((item) => item.result === "failed").length &&
    typed.itemsPendingVerification ===
      allItems.filter((item) => item.result === "pending_verification").length &&
    typed.itemsPendingUser === allItems.filter((item) => item.result === "pending_user").length &&
    typed.itemsPlatformLimited ===
      allItems.filter((item) => item.result === "platform_limited_justified").length &&
    typed.toolReceipts === data.toolEvidence.receipts.length &&
    typed.toolReceiptsValid === validReceipts &&
    typed.toolReceiptsInvalid === data.toolEvidence.receipts.length - validReceipts;
  return matches ? (data as unknown as PaDeliveryAcceptanceDto) : null;
}

function originLabel(origin: PaDeliveryAcceptanceOriginDto): string {
  return ORIGIN_LABELS[origin];
}

function artifactReasonLabel(reason: string): string {
  return ARTIFACT_REASON_LABELS[reason] ?? "原因未知";
}

function DeliverableCard({ deliverable }: { readonly deliverable: PaDeliverableDto }) {
  const { id } = deliverable;
  return (
    <article className="hq-wb-card" data-testid={`pa-delivery-acceptance-item-${id}`}>
      <h4 className="hq-wb-card-title">
        {deliverable.title}{" "}
        <span data-testid={`pa-delivery-acceptance-verdict-${id}`}>
          {deliverable.verdictLabel}
        </span>
      </h4>
      <p className="hq-wb-muted">
        id={deliverable.id} · owner={deliverable.owner} · goalId=
        {deliverable.goalId ?? "未知"} · 来源={originLabel(deliverable.origin)} · 记录时间=
        {deliverable.recordedAt}
      </p>

      {deliverable.verdict === "rejected" && (
        <div
          className="hq-view-banner"
          data-testid={`pa-delivery-acceptance-missing-${id}`}
          role="status"
        >
          <p className="hq-wb-card-title">退回缺项（未通过）</p>
          <ul className="hq-view-list">
            {deliverable.missingItems.map((missing) => (
              <li
                key={missing.itemId}
                data-testid={`pa-delivery-acceptance-missing-item-${id}-${missing.itemId}`}
              >
                {missing.title}
                {missing.detail !== null ? ` · ${missing.detail}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}

      <section
        className="hq-wb-card"
        data-testid={`pa-delivery-acceptance-artifact-${id}`}
      >
        <h5 className="hq-wb-card-title">实际成果（只读）</h5>
        {deliverable.artifact.openable ? (
          <p>
            已核实可达（只读定位，未在外部程序中打开） · 只读模式：{deliverable.artifact.openMode} ·{" "}
            {deliverable.artifact.kind} · {deliverable.artifact.summary} · ref=
            {deliverable.artifact.ref}
          </p>
        ) : (
          <p>
            不可用（未核实可达） · 原因：
            {deliverable.artifact.reason !== null
              ? artifactReasonLabel(deliverable.artifact.reason)
              : "原因未知"}{" "}
            · ref={deliverable.artifact.ref}（不伪造成果内容）
          </p>
        )}
        <p>
          仅核对固定只读根目录下的可达性（存在、普通文件、可读），不读取也不展示成果内容，不启动外部程序。
        </p>
      </section>

      <section className="hq-wb-card" data-testid={`pa-delivery-acceptance-evidence-${id}`}>
        <h5 className="hq-wb-card-title">验证证据</h5>
        <dl className="hq-wb-kv">
          <div>
            <dt>开发完成</dt>
            <dd>{deliverable.evidence.devComplete}</dd>
          </div>
          <div>
            <dt>离线测试</dt>
            <dd>{deliverable.evidence.offlineTests}</dd>
          </div>
          <div>
            <dt>真机验证</dt>
            <dd>{deliverable.evidence.realDeviceVerification}</dd>
          </div>
          <div>
            <dt>仅有截图</dt>
            <dd>{deliverable.evidence.onlyScreenshot ? "是" : "否"}</dd>
          </div>
        </dl>
        {deliverable.evidence.onlyScreenshot && (
          <p className="hq-wb-muted" data-testid={`pa-delivery-acceptance-screenshot-${id}`}>
            仅有截图，不能替代真实运行验证。
          </p>
        )}
      </section>

      <section className="hq-wb-card" data-testid={`pa-delivery-acceptance-criteria-${id}`}>
        <h5 className="hq-wb-card-title">逐条验收判定</h5>
        <ul className="hq-view-list">
          {deliverable.items.map((item) => (
            <li
              key={item.id}
              data-testid={`pa-delivery-acceptance-criterion-${id}-${item.id}`}
            >
              <span>{item.label}</span> · {item.title} · 证据类型：
              {EVIDENCE_KIND_LABELS[item.evidenceKind]}（{item.evidenceKind}） · 来源：
              {originLabel(item.evidenceOrigin)}
              {item.detail !== null ? ` · ${item.detail}` : ""}
              {item.reason !== null ? ` · 原因码：${item.reason}` : ""}
            </li>
          ))}
        </ul>
      </section>

      <section
        className="hq-wb-card"
        data-testid={`pa-delivery-acceptance-technical-${id}`}
      >
        <h5 className="hq-wb-card-title">技术结论（独立于本人审美判断）</h5>
        <p data-testid={`pa-delivery-acceptance-technical-verdict-${id}`}>
          {deliverable.technical.verdictLabel}（{deliverable.technical.verdict}）
        </p>
        <p className="hq-wb-muted">{deliverable.technical.note}</p>
      </section>

      <section
        className="hq-wb-card"
        data-testid={`pa-delivery-acceptance-aesthetic-${id}`}
      >
        <h5 className="hq-wb-card-title">本人审美判断</h5>
        <p data-testid={`pa-delivery-acceptance-aesthetic-state-${id}`}>
          {deliverable.aesthetic.label}（{deliverable.aesthetic.state}）· 判定人：
          {deliverable.aesthetic.decidedBy === null ? "尚未由本人判断" : "未知"}
        </p>
        <p className="hq-wb-muted">{deliverable.aesthetic.note}</p>
      </section>
    </article>
  );
}

export function DeliveryAcceptanceView({
  state,
  onRetry,
  reworkState,
  onReworkRetry,
}: {
  readonly state: ViewState<PaDeliveryAcceptanceDto>;
  readonly onRetry?: () => void;
  readonly reworkState?: ViewState<PaAcceptanceReworkDto>;
  readonly onReworkRetry?: () => void;
}) {
  const rework = (
    <AcceptanceReworkView
      state={reworkState ?? { status: "loading" }}
      onRetry={onReworkRetry}
    />
  );
  if (state.status !== "ok") {
    return (
      <section className="hq-view" data-testid="pa-delivery-acceptance-view">
        <section className="hq-wb-card" data-testid="pa-delivery-acceptance-card">
          <h3 className="hq-wb-card-title">交付验收（KR1.4 F1）</h3>
          <StatePanel testId="pa-delivery-acceptance-state" state={state} onRetry={onRetry} />
        </section>
        {rework}
      </section>
    );
  }
  const view = readDeliveryAcceptance(state.data);
  if (view === null) {
    return (
      <section className="hq-view" data-testid="pa-delivery-acceptance-view">
        <section className="hq-wb-card" data-testid="pa-delivery-acceptance-card">
          <h3 className="hq-wb-card-title">交付验收（KR1.4 F1）</h3>
          <div className="hq-view-error" data-testid="pa-delivery-acceptance-invalid">
            <p className="hq-wb-error-title">PA 交付验收数据格式不合法，已 fail-closed。</p>
            <p className="hq-wb-muted">
              不渲染部分或伪造的验收结论；所有交付物保持未知，等待重新读取。
            </p>
            {onRetry !== undefined && (
              <button
                type="button"
                className="hq-wb-btn"
                data-testid="pa-delivery-acceptance-invalid-retry"
                onClick={onRetry}
              >
                重试
              </button>
            )}
          </div>
        </section>
        {rework}
      </section>
    );
  }

  return (
    <section className="hq-view" data-testid="pa-delivery-acceptance-view">
      <section className="hq-wb-card" data-testid="pa-delivery-acceptance-card">
        <h3 className="hq-wb-card-title">交付验收（KR1.4 F1）</h3>
        <p className="hq-wb-muted" data-testid="pa-delivery-acceptance-note">
          判定标签固定为：通过 / 未通过 / 待验证 / 有依据的平台受限 / 待用户。截图不能替代真实运行验证；
          技术结论与本人审美判断分开呈现；工具证据不计入产品验收页。
        </p>
        <p className="hq-wb-muted" data-testid="pa-delivery-acceptance-origin">
          数据来源：{originLabel(view.origin)}（{view.origin}）
        </p>
        <dl className="hq-wb-kv" data-testid="pa-delivery-acceptance-counts">
          <div>
            <dt>交付物</dt>
            <dd data-testid="pa-delivery-acceptance-count-deliverables">
              {view.counts.deliverables}
            </dd>
          </div>
          <div>
            <dt>通过</dt>
            <dd data-testid="pa-delivery-acceptance-count-passed">{view.counts.passed}</dd>
          </div>
          <div>
            <dt>退回缺项</dt>
            <dd data-testid="pa-delivery-acceptance-count-rejected">{view.counts.rejected}</dd>
          </div>
          <div>
            <dt>待验证</dt>
            <dd data-testid="pa-delivery-acceptance-count-pending">
              {view.counts.pendingVerification}
            </dd>
          </div>
          <div>
            <dt>验收项</dt>
            <dd data-testid="pa-delivery-acceptance-count-items">{view.counts.items}</dd>
          </div>
          <div>
            <dt>项通过 / 未通过 / 待验证 / 待用户 / 平台受限</dt>
            <dd data-testid="pa-delivery-acceptance-count-item-breakdown">
              {view.counts.itemsPassed} / {view.counts.itemsFailed} /{" "}
              {view.counts.itemsPendingVerification} / {view.counts.itemsPendingUser} /{" "}
              {view.counts.itemsPlatformLimited}
            </dd>
          </div>
        </dl>
      </section>

      <section className="hq-wb-card" data-testid="pa-delivery-acceptance-deliverables">
        <h3 className="hq-wb-card-title">交付物</h3>
        {view.deliverables.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-delivery-acceptance-empty">
            暂无交付物验收记录。
          </p>
        ) : (
          view.deliverables.map((deliverable) => (
            <DeliverableCard key={deliverable.id} deliverable={deliverable} />
          ))
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-delivery-acceptance-tool-evidence">
        <h3 className="hq-wb-card-title">
          工具证据（验收运行器/回执校验器，不计入产品验收页）
        </h3>
        <p className="hq-wb-muted" data-testid="pa-delivery-acceptance-tool-evidence-note">
          {view.toolEvidence.note} 计入产品验收页：
          {view.toolEvidence.countedAsProductAcceptance ? "是" : "否"}。
        </p>
        <p className="hq-wb-muted" data-testid="pa-delivery-acceptance-tool-evidence-counts">
          回执总数 {view.counts.toolReceipts} · 有效 {view.counts.toolReceiptsValid} · 无效{" "}
          {view.counts.toolReceiptsInvalid}
        </p>
        {view.toolEvidence.receipts.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-delivery-acceptance-tool-evidence-empty">
            暂无工具证据回执。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.toolEvidence.receipts.map((receipt) => (
              <li
                key={receipt.id}
                data-testid={`pa-delivery-acceptance-tool-receipt-${receipt.id}`}
              >
                {receipt.valid ? "有效" : "无效"} · {receipt.id} · receiptId=
                {receipt.receiptId ?? "未知"} · 隔离={receipt.isolation} · 轮次=
                {receipt.trials ?? "未知"}
                {receipt.errors.length > 0 ? ` · 错误：${receipt.errors.join("；")}` : ""}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-delivery-acceptance-exceptions">
        <h3 className="hq-wb-card-title">数据异常</h3>
        {view.exceptions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-delivery-acceptance-exceptions-empty">
            无数据异常。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.exceptions.map((exception, index) => (
              <li
                key={`${exception.identity}-${index}`}
                data-testid={`pa-delivery-acceptance-exception-${index}`}
              >
                {exception.kind} · {exception.identity} · {exception.message}
              </li>
            ))}
          </ul>
        )}
      </section>
      {rework}
    </section>
  );
}

export default function DeliveryAcceptanceSection() {
  const host = useHostConnection();
  const query = usePaDeliveryAcceptanceQuery(host.connected);
  const state = gateOnHost(host.state, query);
  const reworkQuery = usePaAcceptanceReworkQuery(host.connected);
  const reworkState = gateOnHost(host.state, reworkQuery);
  return (
    <DeliveryAcceptanceView
      state={state}
      onRetry={() => void query.refetch()}
      reworkState={reworkState}
      onReworkRetry={() => void reworkQuery.refetch()}
    />
  );
}

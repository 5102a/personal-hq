import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { sfBotCatalog, type BotCatalogDto, type BotRoleDto } from "../ipc";
import { StatePanel } from "../components/StatePanel";
import {
  appendPreviewAuditEvent,
  botCatalogQueryKey,
  compileBotRole,
  previewBotConfig,
  type BotCapabilityFieldList,
  type BotConfigAuditEvent,
  type BotConfigDraft,
  type BotConfigPreview,
  type CompiledRole,
  type DraftChanges,
  type DraftTargetChange,
  type TraceValue,
} from "./botConfig";
import { gateOnHost, type ViewState } from "./data/state";
import { formatBooleanUnknown, formatUnknown, formatUnknownList } from "./format";
import { useSelectedScope } from "./hooks/useSelectedScope";
import { useHostConnection } from "./hooks/useRegisteredSources";

export interface BotConfigPanelProps {
  /** Optional explicit factory override; defaults to the selected scope factory. */
  readonly factoryId?: string | null;
}

interface DraftForm {
  readonly hasPrimary: boolean;
  readonly primaryProvider: string;
  readonly primaryModel: string;
  readonly primaryEffort: string;
  readonly fallback: string;
  readonly modelOverride: string;
  readonly effortOverride: string;
  readonly riskLevel: string;
  readonly forbiddenPaths: string;
  readonly allowedPaths: string;
  readonly capabilities: Readonly<Record<BotCapabilityFieldList, string>>;
  readonly allowModelSwitch: boolean;
  readonly reason: string;
}

const EMPTY_FORM: DraftForm = {
  hasPrimary: false,
  primaryProvider: "",
  primaryModel: "",
  primaryEffort: "",
  fallback: "",
  modelOverride: "",
  effortOverride: "",
  riskLevel: "",
  forbiddenPaths: "",
  allowedPaths: "",
  capabilities: {
    toolsAllow: "",
    toolsDeny: "",
    mcpAllow: "",
    mcpDeny: "",
    skills: "",
    readDirs: "",
    writeDirs: "",
    denyDirs: "",
  },
  allowModelSwitch: false,
  reason: "",
};

function listToText(values: readonly string[] | null): string {
  return values === null ? "" : values.join("\n");
}

function targetToLine(target: { provider: string | null; model: string | null; reasoningEffort: string | null }): string {
  return `${target.provider ?? ""}|${target.model ?? ""}|${target.reasoningEffort ?? ""}`;
}

function formFromBaseline(baseline: CompiledRole): DraftForm {
  return {
    hasPrimary: baseline.primary !== null,
    primaryProvider: baseline.primary?.provider ?? "",
    primaryModel: baseline.primary?.model ?? "",
    primaryEffort: baseline.primary?.reasoningEffort ?? "",
    fallback: baseline.fallbackChain.map(targetToLine).join("\n"),
    modelOverride: "",
    effortOverride: "",
    riskLevel: "",
    forbiddenPaths: listToText(baseline.forbiddenPaths),
    allowedPaths: listToText(baseline.allowedPaths),
    capabilities: {
      toolsAllow: listToText(baseline.capabilities.toolsAllow),
      toolsDeny: listToText(baseline.capabilities.toolsDeny),
      mcpAllow: listToText(baseline.capabilities.mcpAllow),
      mcpDeny: listToText(baseline.capabilities.mcpDeny),
      skills: listToText(baseline.capabilities.skills),
      readDirs: listToText(baseline.capabilities.readDirs),
      writeDirs: listToText(baseline.capabilities.writeDirs),
      denyDirs: listToText(baseline.capabilities.denyDirs),
    },
    allowModelSwitch: false,
    reason: "",
  };
}

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseNullableLines(text: string): string[] | null {
  return text.trim().length === 0 ? null : parseLines(text);
}

function parseTargetLines(text: string): DraftTargetChange[] {
  const targets: DraftTargetChange[] = [];
  for (const line of parseLines(text)) {
    const [providerPart = "", modelPart = "", effortPart = ""] = line.split("|");
    const provider = providerPart.trim();
    if (provider.length === 0) {
      continue;
    }
    const model = modelPart.trim();
    const effort = effortPart.trim();
    targets.push({
      provider,
      model: model.length === 0 ? null : model,
      reasoningEffort: effort.length === 0 ? null : effort,
    });
  }
  return targets;
}

function buildDraft(
  form: DraftForm,
  baseline: CompiledRole,
  context: { projectId: string | null; pipelineId: string | null; workOrderId: string | null },
): BotConfigDraft {
  const changes: DraftChanges = {
    ...(form.hasPrimary || form.primaryProvider.trim().length > 0
      ? {
          primary: {
            provider: form.primaryProvider.trim(),
            model: form.primaryModel.trim().length === 0 ? null : form.primaryModel.trim(),
            reasoningEffort: form.primaryEffort.trim().length === 0 ? null : form.primaryEffort.trim(),
          },
        }
      : {}),
    fallback: parseTargetLines(form.fallback),
    ...(form.modelOverride.trim().length > 0 ? { model: form.modelOverride.trim() } : {}),
    ...(form.effortOverride.trim().length > 0 ? { reasoningEffort: form.effortOverride.trim() } : {}),
    ...(form.riskLevel.trim().length > 0 ? { riskLevel: form.riskLevel.trim() } : {}),
    capabilities: {
      toolsAllow: parseNullableLines(form.capabilities.toolsAllow),
      toolsDeny: parseLines(form.capabilities.toolsDeny),
      mcpAllow: parseNullableLines(form.capabilities.mcpAllow),
      mcpDeny: parseLines(form.capabilities.mcpDeny),
      skills: parseLines(form.capabilities.skills),
      readDirs: parseNullableLines(form.capabilities.readDirs),
      writeDirs: parseNullableLines(form.capabilities.writeDirs),
      denyDirs: parseLines(form.capabilities.denyDirs),
    },
    forbiddenPaths: parseLines(form.forbiddenPaths),
    allowedPaths: parseLines(form.allowedPaths),
  };
  return {
    roleName: baseline.roleName,
    projectId: context.projectId,
    pipelineId: context.pipelineId,
    workOrderId: context.workOrderId,
    changes,
    allowModelSwitch: form.allowModelSwitch,
    reason: form.reason,
  };
}

function formatTraceValue(value: TraceValue): string {
  if (typeof value === "string" || value === null) {
    return formatUnknown(value);
  }
  return formatUnknownList(value);
}

function roleTargetSummary(role: BotRoleDto): string {
  if (role.primary === null) {
    return "primary unknown";
  }
  return `${formatUnknown(role.primary.provider)} / ${formatUnknown(role.primary.model)} / ${formatUnknown(role.primary.reasoningEffort)}`;
}

function RoleCard({
  role,
  selected,
  onSelect,
}: {
  readonly role: BotRoleDto;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className={`hq-wb-card hq-bot-role-card${selected ? " is-active" : ""}`}
      data-testid={`bot-role-card-${role.name}`}
      aria-pressed={selected}
      onClick={onSelect}
    >
      <span className="hq-wb-card-title">{role.name}</span>
      <span className="hq-wb-muted" data-testid={`bot-role-health-${role.name}`}>
        health: {role.health}
      </span>
      <span className="hq-wb-muted" data-testid={`bot-role-target-${role.name}`}>
        primary: {roleTargetSummary(role)}
      </span>
      <span className="hq-wb-muted">
        fallback: {role.fallback.length} · toolsDeny:{" "}
        {formatUnknownList(role.capabilities?.toolsDeny ?? [])} · denyDirs:{" "}
        {formatUnknownList(role.capabilities?.denyDirs ?? [])}
      </span>
    </button>
  );
}

function CompilePreview({ baseline }: { readonly baseline: CompiledRole }) {
  return (
    <section className="hq-wb-card" data-testid="bot-compile-preview">
      <h4 className="hq-wb-card-title">编译预览（只读继承链）</h4>
      <p className="hq-wb-muted" data-testid="bot-inheritance-chain">
        继承链：{baseline.inheritanceChain.join(" → ")}
      </p>
      <table className="hq-view-table" data-testid="bot-compile-table">
        <thead>
          <tr>
            <th>字段</th>
            <th>生效值</th>
            <th>来源层</th>
          </tr>
        </thead>
        <tbody>
          {baseline.trace.map((entry) => (
            <tr key={entry.field} data-testid={`bot-compile-row-${entry.field}`}>
              <td>{entry.field}</td>
              <td>{formatTraceValue(entry.value)}</td>
              <td>{entry.source}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {baseline.gaps.length > 0 ? (
        <ul className="hq-wb-muted" data-testid="bot-compile-gaps">
          {baseline.gaps.map((gap) => (
            <li key={gap}>{gap}</li>
          ))}
        </ul>
      ) : null}
      {baseline.warnings.length > 0 ? (
        <ul className="hq-wb-muted" data-testid="bot-compile-warnings">
          {baseline.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ListEditor({
  id,
  label,
  value,
  onChange,
  testId,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly testId: string;
}) {
  return (
    <div className="hq-write-form">
      <label className="hq-write-label" htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        className="hq-write-textarea"
        data-testid={testId}
        rows={2}
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function DraftEditor({
  form,
  onChange,
}: {
  readonly form: DraftForm;
  readonly onChange: (next: DraftForm) => void;
}) {
  const setCapability = (field: BotCapabilityFieldList, value: string): void => {
    onChange({
      ...form,
      capabilities: { ...form.capabilities, [field]: value },
    });
  };
  return (
    <section className="hq-wb-card" data-testid="bot-draft-editor">
      <h4 className="hq-wb-card-title">内存草稿（只读预览，不落盘）</h4>
      <p className="hq-wb-muted">
        编辑下方字段只会重新编译内存草稿；不会写入 YAML/JSON，也不会调用任何写 IPC。
      </p>
      <div className="hq-write-row">
        <label className="hq-write-label" htmlFor="bot-draft-primary-provider">
          primary.provider
        </label>
        <input
          id="bot-draft-primary-provider"
          className="hq-write-input"
          data-testid="bot-draft-primary-provider"
          value={form.primaryProvider}
          onChange={(event) => onChange({ ...form, primaryProvider: event.target.value })}
        />
        <label className="hq-write-label" htmlFor="bot-draft-primary-model">
          primary.model
        </label>
        <input
          id="bot-draft-primary-model"
          className="hq-write-input"
          data-testid="bot-draft-primary-model"
          value={form.primaryModel}
          onChange={(event) => onChange({ ...form, primaryModel: event.target.value })}
        />
        <label className="hq-write-label" htmlFor="bot-draft-primary-effort">
          primary.reasoningEffort
        </label>
        <input
          id="bot-draft-primary-effort"
          className="hq-write-input"
          data-testid="bot-draft-primary-effort"
          value={form.primaryEffort}
          onChange={(event) => onChange({ ...form, primaryEffort: event.target.value })}
        />
      </div>
      <ListEditor
        id="bot-draft-fallback"
        label="fallback（每行 provider|model|effort）"
        value={form.fallback}
        onChange={(next) => onChange({ ...form, fallback: next })}
        testId="bot-draft-fallback"
      />
      <div className="hq-write-row">
        <label className="hq-write-label" htmlFor="bot-draft-model-override">
          model 覆盖（留空不覆盖）
        </label>
        <input
          id="bot-draft-model-override"
          className="hq-write-input"
          data-testid="bot-draft-model-override"
          value={form.modelOverride}
          onChange={(event) => onChange({ ...form, modelOverride: event.target.value })}
        />
        <label className="hq-write-label" htmlFor="bot-draft-effort-override">
          reasoningEffort 覆盖（留空不覆盖）
        </label>
        <input
          id="bot-draft-effort-override"
          className="hq-write-input"
          data-testid="bot-draft-effort-override"
          value={form.effortOverride}
          onChange={(event) => onChange({ ...form, effortOverride: event.target.value })}
        />
        <label className="hq-write-label" htmlFor="bot-draft-risk-level">
          riskLevel（留空不改；基线未知时设 green 会被阻断）
        </label>
        <select
          id="bot-draft-risk-level"
          className="hq-write-input"
          data-testid="bot-draft-risk-level"
          value={form.riskLevel}
          onChange={(event) => onChange({ ...form, riskLevel: event.target.value })}
        >
          <option value="">不修改</option>
          <option value="green">green</option>
          <option value="yellow">yellow</option>
          <option value="red">red</option>
        </select>
      </div>
      <ListEditor
        id="bot-draft-forbidden-paths"
        label="forbiddenPaths（每行一条）"
        value={form.forbiddenPaths}
        onChange={(next) => onChange({ ...form, forbiddenPaths: next })}
        testId="bot-draft-forbidden-paths"
      />
      <ListEditor
        id="bot-draft-allowed-paths"
        label="allowedPaths（每行一条）"
        value={form.allowedPaths}
        onChange={(next) => onChange({ ...form, allowedPaths: next })}
        testId="bot-draft-allowed-paths"
      />
      {(
        [
          ["toolsAllow", "tools.allow（每行一条；清空表示 null，基线非空时按放宽阻断）"],
          ["toolsDeny", "tools.deny（每行一条）"],
          ["mcpAllow", "mcpServers.allow（每行一条；清空表示 null，基线非空时按放宽阻断）"],
          ["mcpDeny", "mcpServers.deny（每行一条）"],
          ["skills", "skills（每行一条）"],
          ["readDirs", "directories.read（每行一条；清空表示 null，基线非空时按放宽阻断）"],
          ["writeDirs", "directories.write（每行一条；清空表示 null，基线非空时按放宽阻断）"],
          ["denyDirs", "directories.deny（每行一条）"],
        ] as const
      ).map(([field, label]) => (
        <ListEditor
          key={field}
          id={`bot-draft-cap-${field}`}
          label={label}
          value={form.capabilities[field]}
          onChange={(next) => setCapability(field, next)}
          testId={`bot-draft-cap-${field}`}
        />
      ))}
      <label className="hq-write-ack">
        <input
          type="checkbox"
          data-testid="bot-draft-allow-model-switch"
          checked={form.allowModelSwitch}
          onChange={(event) => onChange({ ...form, allowModelSwitch: event.target.checked })}
        />
        显式确认模型/主备链切换（必须填写 reason）
      </label>
      <div className="hq-write-form">
        <label className="hq-write-label" htmlFor="bot-draft-reason">
          切换原因 reason
        </label>
        <input
          id="bot-draft-reason"
          className="hq-write-input"
          data-testid="bot-draft-reason"
          value={form.reason}
          onChange={(event) => onChange({ ...form, reason: event.target.value })}
        />
      </div>
    </section>
  );
}

function DiffAndValidation({ preview }: { readonly preview: BotConfigPreview }) {
  return (
    <section className="hq-wb-card" data-testid="bot-diff-preview">
      <h4 className="hq-wb-card-title">字段级差异与阻断校验</h4>
      {preview.errors.length > 0 ? (
        <ul className="hq-write-blockers" data-testid="bot-blockers">
          {preview.errors.map((issue) => (
            <li key={`${issue.code}:${issue.path}`} data-testid={`bot-blocker-${issue.code}`}>
              [{issue.code}] {issue.path}: {issue.message}
            </li>
          ))}
        </ul>
      ) : (
        <p className="hq-wb-muted" data-testid="bot-blockers-empty">
          无阻断项：草稿满足单调继承与安全边界。
        </p>
      )}
      {preview.warnings.length > 0 ? (
        <ul className="hq-wb-muted" data-testid="bot-warnings">
          {preview.warnings.map((issue) => (
            <li key={`${issue.code}:${issue.path}`} data-testid={`bot-warning-${issue.code}`}>
              [{issue.code}] {issue.path}: {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
      {preview.diff.length === 0 ? (
        <p className="hq-wb-muted" data-testid="bot-diff-empty">
          草稿与继承基线无字段差异。
        </p>
      ) : (
        <table className="hq-view-table" data-testid="bot-diff-table">
          <thead>
            <tr>
              <th>字段</th>
              <th>变化</th>
              <th>基线</th>
              <th>草稿</th>
              <th>来源</th>
            </tr>
          </thead>
          <tbody>
            {preview.diff.map((entry) => (
              <tr
                key={entry.path}
                data-testid={`bot-diff-row-${entry.path}`}
                data-diff-kind={entry.kind}
              >
                <td>{entry.path}</td>
                <td>{entry.kind}</td>
                <td>{formatTraceValue(entry.before)}</td>
                <td>{formatTraceValue(entry.after)}</td>
                <td>{entry.source}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function ReceiptPanel({
  preview,
  auditEvents,
  onRecord,
}: {
  readonly preview: BotConfigPreview;
  readonly auditEvents: readonly BotConfigAuditEvent[];
  readonly onRecord: () => void;
}) {
  const receipt = preview.receipt;
  return (
    <section className="hq-wb-card" data-testid="bot-preview-receipt">
      <h4 className="hq-wb-card-title">预览回执（确定性、幂等、仅内存）</h4>
      <dl className="hq-wb-kv">
        <div>
          <dt>previewDigest</dt>
          <dd className="hq-write-mono" data-testid="bot-preview-digest">
            {receipt.previewDigest}
          </dd>
        </div>
        <div>
          <dt>允许</dt>
          <dd data-testid="bot-preview-allowed">{receipt.allowed ? "true" : "false"}</dd>
        </div>
        <div>
          <dt>writesPerformed</dt>
          <dd data-testid="bot-preview-writes">{receipt.writesPerformed ? "true" : "false"}</dd>
        </div>
        <div>
          <dt>差异数</dt>
          <dd data-testid="bot-preview-diff-count">{String(receipt.diffCount)}</dd>
        </div>
        <div>
          <dt>模型切换确认</dt>
          <dd data-testid="bot-preview-model-switch">
            {receipt.modelSwitchAcknowledged ? "true" : "false"}
          </dd>
        </div>
        <div>
          <dt>错误码</dt>
          <dd data-testid="bot-preview-error-codes">
            {receipt.errorCodes.length === 0 ? "无" : receipt.errorCodes.join(", ")}
          </dd>
        </div>
      </dl>
      <div className="hq-write-row">
        <button
          type="button"
          className="hq-wb-btn"
          data-testid="bot-record-preview-button"
          onClick={onRecord}
        >
          记录预览回执
        </button>
        <span className="hq-wb-muted" data-testid="bot-audit-count">
          内存审计事件：{auditEvents.length}（同摘要不重复追加）
        </span>
      </div>
      {auditEvents.length > 0 ? (
        <ul className="hq-wb-muted" data-testid="bot-audit-events">
          {auditEvents.map((event, index) => (
            <li key={`${event.previewDigest}:${index}`} data-testid={`bot-audit-event-${index}`}>
              {event.type} · readOnly={String(event.readOnly)} · writesPerformed=
              {String(event.writesPerformed)} · digest={event.previewDigest}
            </li>
          ))}
        </ul>
      ) : (
        <p className="hq-wb-muted" data-testid="bot-audit-empty">
          尚未记录预览回执。
        </p>
      )}
    </section>
  );
}

function CatalogContent({
  catalog,
  scopeProjectId,
}: {
  readonly catalog: BotCatalogDto;
  readonly scopeProjectId: string | null;
}) {
  const [projectId, setProjectId] = useState<string | null>(null);
  const [pipelineId, setPipelineId] = useState<string | null>(null);
  const [workOrderId, setWorkOrderId] = useState<string | null>(null);
  const [roleName, setRoleName] = useState<string | null>(null);
  const [form, setForm] = useState<DraftForm>(EMPTY_FORM);
  const [formKey, setFormKey] = useState<string | null>(null);
  const [auditEvents, setAuditEvents] = useState<readonly BotConfigAuditEvent[]>([]);

  // Default selections: scope project (when present) -> first project;
  // project default pipeline -> first pipeline; first role; no WorkOrder.
  useEffect(() => {
    setProjectId((current) => {
      if (current !== null && catalog.projects.some((project) => project.id === current)) {
        return current;
      }
      if (
        scopeProjectId !== null &&
        catalog.projects.some((project) => project.id === scopeProjectId)
      ) {
        return scopeProjectId;
      }
      return catalog.projects[0]?.id ?? null;
    });
    setRoleName((current) => {
      if (current !== null && catalog.roles.some((role) => role.name === current)) {
        return current;
      }
      return catalog.roles[0]?.name ?? null;
    });
  }, [catalog, scopeProjectId]);

  useEffect(() => {
    setPipelineId((current) => {
      if (current !== null && catalog.pipelines.some((pipeline) => pipeline.id === current)) {
        return current;
      }
      const project = catalog.projects.find((entry) => entry.id === projectId);
      const defaultPipeline = project?.defaultPipeline ?? null;
      if (defaultPipeline !== null && catalog.pipelines.some((p) => p.id === defaultPipeline)) {
        return defaultPipeline;
      }
      return catalog.pipelines[0]?.id ?? null;
    });
  }, [catalog, projectId]);

  useEffect(() => {
    if (workOrderId === null) {
      return;
    }
    const workOrder = catalog.workOrders.find((entry) => entry.id === workOrderId);
    if (
      workOrder === undefined ||
      (projectId !== null && workOrder.projectId !== null && workOrder.projectId !== projectId)
    ) {
      setWorkOrderId(null);
    }
  }, [catalog, projectId, workOrderId]);

  const baseline = useMemo(
    () =>
      roleName !== null
        ? compileBotRole(catalog, { roleName, projectId, pipelineId, workOrderId })
        : null,
    [catalog, roleName, projectId, pipelineId, workOrderId],
  );

  const selectionKey = `${catalog.factoryId}|${projectId ?? ""}|${pipelineId ?? ""}|${workOrderId ?? ""}|${roleName ?? ""}`;

  useEffect(() => {
    if (baseline === null || formKey === selectionKey) {
      return;
    }
    // Scope/role changes reset the draft and in-memory audit trail so no draft
    // or receipt from another project/pipeline/role can leak into this scope.
    setForm(formFromBaseline(baseline));
    setFormKey(selectionKey);
    setAuditEvents([]);
  }, [baseline, formKey, selectionKey]);

  const formReady = baseline !== null && formKey === selectionKey;
  const draft = useMemo(
    () =>
      formReady && baseline !== null
        ? buildDraft(form, baseline, { projectId, pipelineId, workOrderId })
        : null,
    [formReady, baseline, form, projectId, pipelineId, workOrderId],
  );
  const preview = useMemo(
    () => (draft !== null ? previewBotConfig(catalog, draft) : null),
    [catalog, draft],
  );

  const selectedRole = catalog.roles.find((role) => role.name === roleName) ?? null;
  const selectedProject = catalog.projects.find((project) => project.id === projectId) ?? null;

  function handleProjectChange(nextId: string): void {
    setProjectId(nextId);
    const project = catalog.projects.find((entry) => entry.id === nextId);
    const defaultPipeline = project?.defaultPipeline ?? null;
    if (defaultPipeline !== null && catalog.pipelines.some((p) => p.id === defaultPipeline)) {
      setPipelineId(defaultPipeline);
    } else {
      setPipelineId(catalog.pipelines[0]?.id ?? null);
    }
    setWorkOrderId(null);
  }

  function handleRecordPreview(): void {
    if (preview === null) {
      return;
    }
    setAuditEvents((events) => appendPreviewAuditEvent(events, preview.receipt.auditEvent));
  }

  return (
    <div className="hq-view" data-testid="bot-config-content">
      <section className="hq-wb-card" data-testid="bot-config-header">
        <h3 className="hq-wb-card-title">Bot 配置（只读编译与差异预览）</h3>
        <p className="hq-wb-muted">
          工厂={formatUnknown(catalog.factoryId)} · 名称={formatUnknown(catalog.factoryName)} · transportMode=
          {formatUnknown(catalog.transportMode)} · 只读：不写 YAML/JSON、不调用写 IPC、不回显凭据。
        </p>
        <dl className="hq-wb-kv">
          <div>
            <dt>Aether Hub 在线</dt>
            <dd data-testid="bot-catalog-hub-online">
              {formatBooleanUnknown(catalog.health.aetherHubOnline)}
            </dd>
          </div>
          <div>
            <dt>健康来源</dt>
            <dd data-testid="bot-catalog-health-source">{catalog.health.source}</dd>
          </div>
          <div>
            <dt>健康说明</dt>
            <dd data-testid="bot-catalog-health-detail">{formatUnknown(catalog.health.detail)}</dd>
          </div>
        </dl>
        {catalog.gaps.length > 0 ? (
          <ul className="hq-wb-muted" data-testid="bot-catalog-gaps">
            {catalog.gaps.map((gap) => (
              <li key={gap}>{gap}</li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="hq-wb-card" data-testid="bot-role-cards">
        <h4 className="hq-wb-card-title">角色目录（{catalog.roles.length}）</h4>
        {catalog.roles.length === 0 ? (
          <p className="hq-wb-muted" data-testid="bot-roles-empty">
            工厂未声明任何角色。
          </p>
        ) : (
          <div className="hq-bot-role-grid">
            {catalog.roles.map((role) => (
              <RoleCard
                key={role.name}
                role={role}
                selected={role.name === roleName}
                onSelect={() => setRoleName(role.name)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="hq-wb-card" data-testid="bot-config-scope">
        <h4 className="hq-wb-card-title">作用域选择</h4>
        <div className="hq-write-row">
          <label className="hq-write-label" htmlFor="bot-config-project-select">
            项目（project defaults）
          </label>
          <select
            id="bot-config-project-select"
            className="hq-write-input"
            data-testid="bot-config-project-select"
            value={projectId ?? ""}
            onChange={(event) => handleProjectChange(event.target.value)}
          >
            {catalog.projects.length === 0 ? <option value="">（无项目）</option> : null}
            {catalog.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.id}
                {project.name !== null ? ` · ${project.name}` : ""}
              </option>
            ))}
          </select>
          <label className="hq-write-label" htmlFor="bot-config-pipeline-select">
            流水线（pipeline roles/overrides）
          </label>
          <select
            id="bot-config-pipeline-select"
            className="hq-write-input"
            data-testid="bot-config-pipeline-select"
            value={pipelineId ?? ""}
            onChange={(event) => setPipelineId(event.target.value === "" ? null : event.target.value)}
          >
            {catalog.pipelines.length === 0 ? <option value="">（无流水线）</option> : null}
            {catalog.pipelines.map((pipeline) => (
              <option key={pipeline.id} value={pipeline.id}>
                {pipeline.id}
                {pipeline.name !== null ? ` · ${pipeline.name}` : ""}
              </option>
            ))}
          </select>
          <label className="hq-write-label" htmlFor="bot-config-role-select">
            角色
          </label>
          <select
            id="bot-config-role-select"
            className="hq-write-input"
            data-testid="bot-config-role-select"
            value={roleName ?? ""}
            onChange={(event) => setRoleName(event.target.value === "" ? null : event.target.value)}
          >
            {catalog.roles.length === 0 ? <option value="">（无角色）</option> : null}
            {catalog.roles.map((role) => (
              <option key={role.name} value={role.name}>
                {role.name}
              </option>
            ))}
          </select>
          <label className="hq-write-label" htmlFor="bot-config-workorder-select">
            WorkOrder 摘要（详情不可用）
          </label>
          <select
            id="bot-config-workorder-select"
            className="hq-write-input"
            data-testid="bot-config-workorder-select"
            value={workOrderId ?? ""}
            onChange={(event) => setWorkOrderId(event.target.value === "" ? null : event.target.value)}
          >
            <option value="">不选择 WorkOrder</option>
            {catalog.workOrders
              .filter(
                (workOrder) =>
                  projectId === null ||
                  workOrder.projectId === null ||
                  workOrder.projectId === projectId,
              )
              .map((workOrder) => (
                <option key={workOrder.id} value={workOrder.id}>
                  {workOrder.id}
                  {workOrder.title !== null ? ` · ${workOrder.title}` : ""} · detailAvailable=
                  {String(workOrder.detailAvailable)}
                </option>
              ))}
          </select>
        </div>
        {selectedProject !== null ? (
          <p className="hq-wb-muted" data-testid="bot-config-project-facts">
            项目默认流水线={formatUnknown(selectedProject.defaultPipeline)} · riskLevel=
            {formatUnknown(selectedProject.riskLevel)} · forbiddenPaths=
            {formatUnknownList(selectedProject.forbiddenPaths)} · allowedPaths=
            {formatUnknownList(selectedProject.allowedPaths)}
          </p>
        ) : null}
        {selectedRole !== null && selectedRole.redactedFields.length > 0 ? (
          <p className="hq-wb-muted" data-testid="bot-role-redacted-fields">
            已剥离字段（仅字段名）：{selectedRole.redactedFields.join(", ")}
          </p>
        ) : null}
      </section>

      {baseline === null ? (
        <p className="hq-wb-muted" data-testid="bot-config-no-role">
          请选择角色以查看编译预览。
        </p>
      ) : (
        <>
          <CompilePreview baseline={baseline} />
          {!formReady || preview === null ? (
            <p className="hq-wb-muted" data-testid="bot-config-draft-initializing">
              正在初始化内存草稿…
            </p>
          ) : (
            <>
              <DraftEditor form={form} onChange={setForm} />
              <DiffAndValidation preview={preview} />
              <ReceiptPanel
                preview={preview}
                auditEvents={auditEvents}
                onRecord={handleRecordPreview}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}

export function BotConfigPanel({ factoryId }: BotConfigPanelProps) {
  const host = useHostConnection();
  const scope = useSelectedScope();
  const resolvedFactoryId = factoryId !== undefined ? factoryId : (scope?.factoryId ?? null);
  const catalogQuery = useQuery({
    queryKey: botCatalogQueryKey(resolvedFactoryId),
    queryFn: () => sfBotCatalog(resolvedFactoryId),
    enabled: host.connected,
  });
  const state: ViewState<BotCatalogDto> = gateOnHost(host.state, catalogQuery);

  if (state.status !== "ok") {
    const retry =
      state.status === "error" || state.status === "offline"
        ? () => void catalogQuery.refetch()
        : undefined;
    return (
      <div className="hq-view" data-testid="bot-config-panel">
        <section className="hq-wb-card">
          <h3 className="hq-wb-card-title">Bot 配置（只读编译与差异预览）</h3>
          <StatePanel testId="bot-config-state" state={state} onRetry={retry} />
        </section>
      </div>
    );
  }

  return (
    <div className="hq-view" data-testid="bot-config-panel">
      <CatalogContent catalog={state.data} scopeProjectId={scope?.projectId ?? null} />
    </div>
  );
}

export default BotConfigPanel;

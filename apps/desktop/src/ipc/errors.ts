/**
 * Error-code contract for the renderer.
 *
 * Two jobs, kept separate:
 * 1. `toIpcErrorView` normalizes whatever `invoke` rejected with into a
 *    fail-closed view. Nothing is inferred from an unrecognized shape.
 * 2. `presentIpcError` maps a code to an honest UI presentation. Codes that are
 *    not registered here are surfaced as `unknown`; they are never guessed.
 *
 * The renderer never retries automatically (`createDesktopQueryClient` sets
 * `retry: false`); `allowsManualRetry` only decides whether a manual
 * "重试" affordance is offered.
 */

/** Codes derived by the renderer itself. The Tauri host never emits these. */
export const RENDERER_ERROR_CODES = {
  hostUnavailable: "RENDERER_HOST_UNAVAILABLE",
  rejectedString: "RENDERER_IPC_REJECTED_STRING",
  malformedRejection: "RENDERER_IPC_REJECTION_MALFORMED",
} as const;

/**
 * UI treatment, following `ARCHITECTURE.md` §3.8:
 * `offline` (常驻离线横幅) / `degraded` (降级只读) / `blocked` (阻断写与重派) /
 * `gap` (事件缺口标黄) / `drift` (非侵入警示) / `unavailable` (未接入) /
 * `unknown` (未登记，如实显示).
 */
export type IpcErrorKind =
  | "offline"
  | "degraded"
  | "blocked"
  | "gap"
  | "drift"
  | "unavailable"
  | "unknown";

/**
 * `host`: emitted by the current Rust host (`lib.rs` / `pa_client.rs` /
 * `ad_probe.rs` / `desktop_db.rs` / `sf_client.rs` / `write_ops.rs`).
 * `reserved`: unified code from `ARCHITECTURE.md` §3.8 that the host does not
 * emit yet (stream surfaces land later); mapped ahead so the UI cannot invent
 * its own wording later.
 * `renderer`: derived locally, see `RENDERER_ERROR_CODES`.
 */
export type IpcErrorSource = "host" | "reserved" | "renderer" | "unknown";

/** Normalized rejection payload. */
export interface IpcErrorView {
  readonly code: string;
  readonly cliCode: string | null;
  readonly detectedNode: string | null;
  readonly foundVersion: number | null;
  readonly supportedVersion: number | null;
  /** Raw text when the host rejected with a plain string. */
  readonly rawMessage: string | null;
  /** True when the rejection carried no recognizable IPC error shape. */
  readonly opaque: boolean;
}

/** What the UI may say about an error. */
export interface IpcErrorPresentation {
  readonly code: string;
  readonly kind: IpcErrorKind;
  readonly source: IpcErrorSource;
  readonly title: string;
  readonly detail: string;
  readonly allowsManualRetry: boolean;
  /** False when the code is not registered in this contract. */
  readonly known: boolean;
}

interface ErrorSpec {
  readonly kind: IpcErrorKind;
  readonly source: IpcErrorSource;
  readonly title: string;
  readonly detail: string;
  readonly allowsManualRetry: boolean;
}

const ERROR_SPECS: Readonly<Record<string, ErrorSpec>> = {
  // --- PA CLI adapter (`pa_client.rs`) -------------------------------------
  PA_NODE_NOT_FOUND: {
    kind: "unavailable",
    source: "host",
    title: "PA 不可用：未找到 Node 运行时",
    detail: "宿主未能定位 Node 可执行文件；PA 只读视图保持 unavailable，不做静默降级。",
    allowsManualRetry: true,
  },
  PA_RUNTIME_VERSION_UNKNOWN: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：无法解析 Node 版本",
    detail: "宿主无法从 `node --version` 判定版本；PA 视图降级为只读提示。",
    allowsManualRetry: true,
  },
  PA_RUNTIME_INCOMPATIBLE: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：Node 版本不满足要求",
    detail: "PA CLI 需要 Node >= 24.12；当前运行时低于门槛，PA 视图降级为只读提示，不静默降级。",
    allowsManualRetry: true,
  },
  PA_CLI_SCRIPT_MISSING: {
    kind: "unavailable",
    source: "host",
    title: "PA 不可用：CLI 入口脚本缺失",
    detail: "宿主未找到 PA CLI 入口脚本；PA 只读视图保持 unavailable。",
    allowsManualRetry: true,
  },
  PA_REQUEST_TOO_LARGE: {
    kind: "blocked",
    source: "host",
    title: "PA 请求被阻断：超出 1 MiB 上限",
    detail: "只读请求体超过宿主上限；不重放、不截断重试。",
    allowsManualRetry: false,
  },
  PA_REQUEST_INVALID: {
    kind: "blocked",
    source: "host",
    title: "PA 请求被阻断：字段校验失败",
    detail:
      "确认或草案请求字段在宿主侧预检失败（空文本、非法标识或摘要格式错误）；未启动 CLI、未写入。",
    allowsManualRetry: false,
  },
  PA_CLI_SPAWN_FAILED: {
    kind: "unavailable",
    source: "host",
    title: "PA 不可用：无法启动 CLI 子进程",
    detail: "宿主启动 Node 子进程失败；PA 只读视图保持 unavailable。",
    allowsManualRetry: true,
  },
  PA_CLI_PROCESS_FAILED: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：CLI 进程异常退出",
    detail: "CLI 子进程非零退出且无白名单错误码；结果不可信，按 unknown 处理。",
    allowsManualRetry: true,
  },
  PA_CLI_TIMEOUT: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：CLI 超时",
    detail: "只读请求超过宿主超时上限；渲染层不自动重放。",
    allowsManualRetry: true,
  },
  PA_CLI_CANCELLED: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：请求已取消",
    detail: "本次只读请求被取消，未产生结果。",
    allowsManualRetry: true,
  },
  PA_OUTPUT_TRUNCATED: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：输出被截断",
    detail: "CLI 输出超过宿主上限被截断；缺失部分一律显示 unknown。",
    allowsManualRetry: false,
  },
  PA_OUTPUT_EMPTY: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：CLI 输出为空",
    detail: "CLI 未返回任何 JSON；结果按 unknown 处理。",
    allowsManualRetry: true,
  },
  PA_OUTPUT_MALFORMED: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：CLI 输出无法解析",
    detail: "CLI 输出不符合契约；结果按 unknown 处理。",
    allowsManualRetry: true,
  },
  PA_CLI_REJECTED: {
    kind: "blocked",
    source: "host",
    title: "PA 请求被拒绝",
    detail:
      "CLI 返回白名单错误码（如 proposal_mismatch / idempotency_conflict / invalid_acceptance）；不自动重放，先对账。",
    allowsManualRetry: false,
  },
  PA_CLI_FAILED: {
    kind: "degraded",
    source: "host",
    title: "PA 降级：CLI 返回非白名单错误",
    detail: "CLI 失败但错误码不在白名单内；结果按 unknown 处理。",
    allowsManualRetry: true,
  },

  // --- AD Hub read-only probe (`ad_probe.rs`) -----------------------------
  AD_HUB_DESCRIPTOR_MISSING: {
    kind: "unavailable",
    source: "host",
    title: "AetherDesk Hub：未接入",
    detail: "未找到 `agent-hub.json`；该来源显示 unavailable，不影响其他核心功能。",
    allowsManualRetry: true,
  },
  AD_HUB_DESCRIPTOR_UNREADABLE: {
    kind: "unavailable",
    source: "host",
    title: "AetherDesk Hub：描述文件不可读",
    detail: "宿主无法读取 `agent-hub.json`；该来源显示 unavailable。",
    allowsManualRetry: true,
  },
  AD_HUB_DESCRIPTOR_UNSAFE_PATH: {
    kind: "blocked",
    source: "host",
    title: "AetherDesk Hub：描述文件路径越界",
    detail: "描述文件路径含符号链接或越界；宿主 fail-closed 拒绝读取。",
    allowsManualRetry: false,
  },
  AD_HUB_DESCRIPTOR_TOO_LARGE: {
    kind: "blocked",
    source: "host",
    title: "AetherDesk Hub：描述文件过大",
    detail: "描述文件超过宿主大小上限；宿主 fail-closed 拒绝读取。",
    allowsManualRetry: false,
  },
  AD_HUB_DESCRIPTOR_MALFORMED: {
    kind: "degraded",
    source: "host",
    title: "AetherDesk Hub：描述文件无法解析",
    detail: "描述文件不是合法 JSON；该来源按 unknown 处理。",
    allowsManualRetry: true,
  },
  AD_HUB_SCHEMA_UNSUPPORTED: {
    kind: "blocked",
    source: "host",
    title: "AetherDesk Hub：schema 版本不受支持",
    detail: "描述文件 schema 版本高于本端支持范围；宿主 fail-closed，不做兼容猜测。",
    allowsManualRetry: false,
  },
  AD_HUB_DESCRIPTOR_UNKNOWN_FIELD: {
    kind: "degraded",
    source: "host",
    title: "AetherDesk Hub：描述文件含未知字段",
    detail: "描述文件出现契约外字段；宿主拒绝采信，该来源按 unknown 处理。",
    allowsManualRetry: false,
  },
  AD_HUB_BASE_URL_INVALID: {
    kind: "blocked",
    source: "host",
    title: "AetherDesk Hub：baseUrl 非法",
    detail: "baseUrl 不是允许的回环地址；宿主 fail-closed 拒绝。",
    allowsManualRetry: false,
  },
  AD_HUB_TOKEN_INVALID: {
    kind: "blocked",
    source: "host",
    title: "AetherDesk Hub：凭据字段非法",
    detail: "描述文件凭据字段不符合契约；渲染层从不接收凭据内容。",
    allowsManualRetry: false,
  },
  AD_HUB_ENDPOINT_ID_INVALID: {
    kind: "blocked",
    source: "host",
    title: "AetherDesk Hub：endpointId 非法",
    detail: "endpointId 不符合契约；宿主 fail-closed 拒绝。",
    allowsManualRetry: false,
  },
  AD_HUB_OPTIONAL_FIELD_INVALID: {
    kind: "degraded",
    source: "host",
    title: "AetherDesk Hub：可选字段非法",
    detail: "描述文件可选字段不符合契约；该来源按 unknown 处理。",
    allowsManualRetry: true,
  },

  // --- desktop.sqlite read-only status (`desktop_db.rs`, `lib.rs`) ---------
  DESKTOP_DB_MISSING: {
    kind: "unavailable",
    source: "host",
    title: "desktop.sqlite：尚未创建",
    detail: "桌面私有库不存在；宿主只读打开，绝不创建或迁移。",
    allowsManualRetry: true,
  },
  DESKTOP_DB_OPEN_FAILED: {
    kind: "degraded",
    source: "host",
    title: "desktop.sqlite：只读打开失败",
    detail: "宿主无法以只读方式打开桌面私有库。",
    allowsManualRetry: true,
  },
  DESKTOP_DB_VERSION_TOO_NEW: {
    kind: "blocked",
    source: "host",
    title: "desktop.sqlite：版本高于本端支持",
    detail:
      "检测到更高的 `user_version`；宿主 fail-closed，禁止旧版桌面端覆盖新版库，请升级桌面端。",
    allowsManualRetry: false,
  },
  DESKTOP_DB_WAL_UNSUPPORTED: {
    kind: "blocked",
    source: "host",
    title: "desktop.sqlite：只读面不支持 WAL 库格式",
    detail:
      "检测到 WAL 模式的桌面私有库；只读连接无法在不产生副作用的情况下读取 WAL 库，宿主在打开前 fail-closed 拒绝，不创建附属文件，也不改写该库。",
    allowsManualRetry: false,
  },
  DESKTOP_DB_SCHEMA_MISSING: {
    kind: "degraded",
    source: "host",
    title: "desktop.sqlite：schema 缺失",
    detail: "库存在但缺少预期 schema；结果按 unknown 处理。",
    allowsManualRetry: false,
  },
  DESKTOP_DB_BACKUP_FAILED: {
    kind: "blocked",
    source: "host",
    title: "desktop.sqlite：备份失败",
    detail: "宿主备份失败并 fail-closed；不做后续迁移或写入。",
    allowsManualRetry: false,
  },
  DESKTOP_DB_MIGRATION_FAILED: {
    kind: "blocked",
    source: "host",
    title: "desktop.sqlite：迁移失败",
    detail: "宿主迁移失败并 fail-closed；不做后续写入。",
    allowsManualRetry: false,
  },
  DESKTOP_DB_DATA_DIR_UNAVAILABLE: {
    kind: "unavailable",
    source: "host",
    title: "desktop.sqlite：数据目录不可用",
    detail: "宿主未能解析桌面私有数据目录；该来源显示 unavailable。",
    allowsManualRetry: true,
  },

  // --- IPC surface (`lib.rs`) ---------------------------------------------
  IPC_WINDOW_NOT_ALLOWED: {
    kind: "blocked",
    source: "host",
    title: "IPC 调用被拒绝：非主窗口",
    detail: "只读 IPC 面仅对 `main` webview 开放；该调用被宿主拒绝。",
    allowsManualRetry: false,
  },

  // --- SF transport + M2-01/M2-02 SF proxy (`sf_client.rs`, `write_ops.rs`, `sf_readonly.rs`) --
  SF_UNAVAILABLE: {
    kind: "offline",
    source: "host",
    title: "SF 守护进程未运行或端口失联",
    detail:
      "顶部常驻只读离线横幅；保留上次缓存快照并标记「过期/只读」。SF 只读请求按失败关闭处理，不伪造数据；写请求结果未知，不自动重放。",
    allowsManualRetry: true,
  },
  SF_AUTH_STALE: {
    kind: "degraded",
    source: "host",
    title: "SF 令牌失效",
    detail:
      "宿主重读 `daemon.json` 并仅重试 1 次只读 GET；仍为 401 时失败关闭，写请求不自动重放，结果未知时先对账。",
    allowsManualRetry: true,
  },
  SF_BLOCKED: {
    kind: "blocked",
    source: "host",
    title: "SF 只读请求被阻断",
    detail:
      "请求被宿主边界拒绝（非法标识符/游标、非回环地址、重定向或 403/409）；不重放、不做兼容猜测。",
    allowsManualRetry: false,
  },
  SF_NOT_FOUND: {
    kind: "unavailable",
    source: "host",
    title: "SF 资源不存在",
    detail: "目标项目、流水线或运行在 SF 中不存在；界面如实显示 unavailable，不伪造回退数据。",
    allowsManualRetry: true,
  },
  SF_UPSTREAM: {
    kind: "degraded",
    source: "host",
    title: "SF 上游错误",
    detail: "SF 返回 429/5xx 或 HTTP 失败；结果不可信，缺失字段一律显示 unknown。",
    allowsManualRetry: true,
  },
  SF_PROTOCOL: {
    kind: "degraded",
    source: "host",
    title: "SF 响应不符合契约",
    detail: "SF 返回了无法解析或缺少必需段的 JSON/SSE 载荷；宿主 fail-closed，不推断字段。",
    allowsManualRetry: true,
  },
  STREAM_GAP: {
    kind: "gap",
    source: "host",
    title: "事件流存在缺口",
    detail:
      "缺口区间标黄并以 `afterSeq` 补读；未补齐区间一律显示 unknown。宿主从 SSE 缓冲/断线缺口显式上报。",
    allowsManualRetry: false,
  },

  // --- Reserved unified codes (`ARCHITECTURE.md` §3.8) ---------------------
  RECONCILE_REQUIRED: {
    kind: "blocked",
    source: "host",
    title: "需要先对账",
    detail: "会话健康状态为 `needs_reconciliation` / `unconfirmed`：本地阻断批准、拒绝、恢复与取消（零写请求），先执行对账预检与确认。",
    allowsManualRetry: false,
  },
  WRITE_OPS_INVALID_REQUEST: {
    kind: "blocked",
    source: "host",
    title: "写请求被阻断：参数非法",
    detail: "会话/工厂/项目标识、动作、摘要或 `grantRef` 形态不符合契约；宿主在发出任何写请求前拒绝。",
    allowsManualRetry: false,
  },
  WRITE_OPS_APPROVAL_BASIS_REQUIRED: {
    kind: "blocked",
    source: "host",
    title: "写请求被阻断：缺少审批依据",
    detail: "批准与拒绝必须填写非空审批依据；宿主未发出任何写请求。",
    allowsManualRetry: false,
  },
  WRITE_OPS_GRANT_REF_REQUIRED: {
    kind: "blocked",
    source: "host",
    title: "写请求被阻断：严格模式缺少 grantRef",
    detail: "会话为严格审批模式，批准/拒绝必须携带 64 位小写十六进制 `grantRef`；宿主未发出任何写请求。",
    allowsManualRetry: false,
  },
  WRITE_OPS_NOT_ACTIONABLE: {
    kind: "blocked",
    source: "host",
    title: "写请求被阻断：当前状态不可执行",
    detail: "会话状态、等待原因或待处理动作不满足该写动作的前置条件；宿主未发出任何写请求。",
    allowsManualRetry: false,
  },
  WRITE_OPS_CONFLICT: {
    kind: "blocked",
    source: "host",
    title: "写请求冲突：预检快照已过期",
    detail: "预检摘要或修订号与 SF 最新快照不一致，或 SF 报告过期/冲突；不自动重放，请重新预检。",
    allowsManualRetry: false,
  },
  WRITE_OPS_BLOCKED: {
    kind: "blocked",
    source: "host",
    title: "写请求被阻断：目标地址不被允许",
    detail: "SF 地址或路径未通过回环/重定向守卫；宿主 fail-closed 拒绝，不发出写请求。",
    allowsManualRetry: false,
  },
  WRITE_OPS_FORBIDDEN: {
    kind: "blocked",
    source: "host",
    title: "写请求被拒绝：SF 权限不足",
    detail: "SF 守护进程拒绝了该写请求（HTTP 403）；未产生写入效果。",
    allowsManualRetry: false,
  },
  WRITE_OPS_NOT_FOUND: {
    kind: "unavailable",
    source: "host",
    title: "写请求目标不存在",
    detail: "SF 返回 HTTP 404：会话或工厂不存在，或已被清理。",
    allowsManualRetry: false,
  },
  WRITE_OPS_RATE_LIMITED: {
    kind: "degraded",
    source: "host",
    title: "写请求被限流",
    detail: "SF 返回 HTTP 429；未自动重试，请稍后重新预检后再确认。",
    allowsManualRetry: false,
  },
  WRITE_OPS_UPSTREAM: {
    kind: "degraded",
    source: "host",
    title: "写请求结果未知：SF 上游错误",
    detail: "SF 返回 5xx 或无法解析的响应；绝不自动重放，请刷新快照或对账后再决定。",
    allowsManualRetry: false,
  },

  // --- M2-03 read-only Bot configuration catalog (`bot_config.rs`) --------
  BOT_CONFIG_INVALID_REQUEST: {
    kind: "blocked",
    source: "host",
    title: "Bot 配置目录请求被阻断：参数非法",
    detail: "factoryId 形态不符合契约（1-128 位字母数字/._-，且不能以 - 开头）；宿主在发出任何 SF 请求前拒绝。",
    allowsManualRetry: false,
  },
  BOT_CONFIG_BLOCKED: {
    kind: "blocked",
    source: "host",
    title: "Bot 配置目录被阻断：目标地址或路径不被允许",
    detail: "SF 地址或请求路径未通过回环/重定向守卫；宿主 fail-closed 拒绝，不读取任何配置。",
    allowsManualRetry: false,
  },
  BOT_CONFIG_FORBIDDEN: {
    kind: "blocked",
    source: "host",
    title: "Bot 配置目录被拒绝：SF 权限不足",
    detail: "SF 守护进程拒绝了只读请求（HTTP 403）；目录保持不可用，不伪造数据。",
    allowsManualRetry: false,
  },
  BOT_CONFIG_NOT_FOUND: {
    kind: "unavailable",
    source: "host",
    title: "Bot 配置目录目标不存在",
    detail: "SF 返回 HTTP 404，或未登记默认工厂/指定工厂不存在；目录保持 unavailable。",
    allowsManualRetry: true,
  },
  BOT_CONFIG_RATE_LIMITED: {
    kind: "degraded",
    source: "host",
    title: "Bot 配置目录被限流",
    detail: "SF 返回 HTTP 429；渲染层不自动重试，请稍后手动刷新。",
    allowsManualRetry: true,
  },
  BOT_CONFIG_UPSTREAM: {
    kind: "degraded",
    source: "host",
    title: "Bot 配置目录上游错误",
    detail: "SF 返回 5xx、重定向之外的异常状态或无法解析的响应结构；目录保持只读且不猜测缺失字段。",
    allowsManualRetry: true,
  },

  // --- Reserved unified codes (`ARCHITECTURE.md` §3.8) ---------------------
  MODEL_DRIFT: {
    kind: "drift",
    source: "reserved",
    title: "模型/路由与预期配置不一致",
    detail: "顶部非侵入警示，禁止静默采信为同档位完成。宿主当前尚未发出此错误码。",
    allowsManualRetry: false,
  },
  ADAPTER_UNAVAILABLE: {
    kind: "unavailable",
    source: "reserved",
    title: "外部只读适配器未接入",
    detail: "卡片显示「未接入 · unavailable」，不影响其他核心功能。宿主当前尚未发出此错误码。",
    allowsManualRetry: false,
  },

  // --- Renderer-derived ----------------------------------------------------
  [RENDERER_ERROR_CODES.hostUnavailable]: {
    kind: "offline",
    source: "renderer",
    title: "未连接 Tauri 宿主",
    detail: "渲染层检测不到 Tauri 运行时；所有外部状态如实标为 unavailable / unknown，不使用任何兜底数据。",
    allowsManualRetry: true,
  },
  [RENDERER_ERROR_CODES.rejectedString]: {
    kind: "unknown",
    source: "renderer",
    title: "宿主以纯文本拒绝",
    detail: "宿主返回了非结构化字符串错误；渲染层不推断错误码。",
    allowsManualRetry: false,
  },
  [RENDERER_ERROR_CODES.malformedRejection]: {
    kind: "unknown",
    source: "renderer",
    title: "无法识别的 IPC 拒绝载荷",
    detail: "拒绝载荷不符合 `IpcCommandError` 契约；渲染层不推断错误码。",
    allowsManualRetry: false,
  },
};

function codesOfSource(source: IpcErrorSource): readonly string[] {
  return Object.entries(ERROR_SPECS)
    .filter(([, spec]) => spec.source === source)
    .map(([code]) => code);
}

/** Codes the current Rust host can emit. */
export const HOST_ERROR_CODES: readonly string[] = codesOfSource("host");

/** `ARCHITECTURE.md` §3.8 codes the host does not emit yet. */
export const RESERVED_ERROR_CODES: readonly string[] = codesOfSource("reserved");

/** Codes derived by the renderer itself. */
export const RENDERER_DERIVED_CODES: readonly string[] = codesOfSource("renderer");

export function isRegisteredErrorCode(code: string): boolean {
  return Object.hasOwn(ERROR_SPECS, code);
}

/** View for "no Tauri runtime detected"; shared by the client and the UI. */
export function hostUnavailableView(): IpcErrorView {
  return {
    code: RENDERER_ERROR_CODES.hostUnavailable,
    cliCode: null,
    detectedNode: null,
    foundVersion: null,
    supportedVersion: null,
    rawMessage: null,
    opaque: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Normalizes any `invoke` rejection into an `IpcErrorView`. Unrecognized shapes
 * become a renderer-derived `unknown` code instead of being guessed at.
 */
export function toIpcErrorView(rejection: unknown): IpcErrorView {
  if (typeof rejection === "string") {
    return {
      code: RENDERER_ERROR_CODES.rejectedString,
      cliCode: null,
      detectedNode: null,
      foundVersion: null,
      supportedVersion: null,
      rawMessage: rejection,
      opaque: true,
    };
  }
  if (isRecord(rejection) && typeof rejection["code"] === "string") {
    return {
      code: rejection["code"],
      cliCode: optionalString(rejection["cliCode"]),
      detectedNode: optionalString(rejection["detectedNode"]),
      foundVersion: optionalNumber(rejection["foundVersion"]),
      supportedVersion: optionalNumber(rejection["supportedVersion"]),
      rawMessage: null,
      opaque: false,
    };
  }
  return {
    code: RENDERER_ERROR_CODES.malformedRejection,
    cliCode: null,
    detectedNode: null,
    foundVersion: null,
    supportedVersion: null,
    rawMessage: null,
    opaque: true,
  };
}

function evidenceSuffix(view: IpcErrorView): string {
  const parts: string[] = [];
  if (view.detectedNode !== null) {
    parts.push(`检测到 Node：${view.detectedNode}`);
  }
  if (view.cliCode !== null) {
    parts.push(`CLI 错误码：${view.cliCode}`);
  }
  if (view.foundVersion !== null) {
    parts.push(`库 user_version：${view.foundVersion}`);
  }
  if (view.supportedVersion !== null) {
    parts.push(`本端支持版本：${view.supportedVersion}`);
  }
  if (view.rawMessage !== null) {
    parts.push(`宿主原文：${view.rawMessage}`);
  }
  return parts.length > 0 ? `（${parts.join("；")}）` : "";
}

/** Maps a normalized error to what the UI may claim about it. */
export function presentIpcError(view: IpcErrorView): IpcErrorPresentation {
  const spec = ERROR_SPECS[view.code];
  if (spec === undefined) {
    return {
      code: view.code,
      kind: "unknown",
      source: "unknown",
      title: "未登记错误码",
      detail: `宿主返回了渲染层未登记的错误码 ${view.code}；如实显示为 unknown，不做推断。${evidenceSuffix(view)}`,
      allowsManualRetry: false,
      known: false,
    };
  }
  return {
    code: view.code,
    kind: spec.kind,
    source: spec.source,
    title: spec.title,
    detail: `${spec.detail}${evidenceSuffix(view)}`,
    allowsManualRetry: spec.allowsManualRetry,
    known: true,
  };
}

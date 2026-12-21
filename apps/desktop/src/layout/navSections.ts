import type { NavSectionId } from "../store/workbenchStore";

export interface NavSection {
  readonly id: NavSectionId;
  readonly label: string;
  readonly plannedStage: string;
  readonly description: string;
}

const OVERVIEW_SECTION: NavSection = {
  id: "overview",
  label: "总览",
  plannedStage: "M1-06",
  description: "KPI、正在执行列表与需要我处理清单（只读骨架）。",
};

export const NAV_SECTIONS: readonly NavSection[] = [
  OVERVIEW_SECTION,
  {
    id: "projects",
    label: "项目与流水线",
    plannedStage: "M1-06",
    description: "已登记项目与可复用流水线目录（只读）。",
  },
  {
    id: "sessions",
    label: "会话与运行",
    plannedStage: "M1-06",
    description: "6 阶段进度、虚拟化原始输出流与事件时间线。",
  },
  {
    id: "traces",
    label: "执行追踪",
    plannedStage: "M1-06",
    description: "Trace 历史回捞、断线续读与只读事件明细。",
  },
  {
    id: "bots",
    label: "多 Bot 编排",
    plannedStage: "M1-06 / M2",
    description: "角色、Provider、单轨模式与主备链只读目录。",
  },
  {
    id: "pa",
    label: "PA 委托对账",
    plannedStage: "M1-04 / M1-06",
    description: "PA CLI 只读 brief/history/projects 与租约脱敏展示。",
  },
  {
    id: "acceptance",
    label: "交付验收",
    plannedStage: "KR1.4 F1",
    description: "交付物验收判定、缺项退回、技术结论与本人审美判断分离（只读）。",
  },
  {
    id: "inbox",
    label: "决策收件箱",
    plannedStage: "KR1.7 D1 / D2",
    description:
      "统一聚合待本人判断事项，只读展示决定依据、可撤回状态与命中核对（只读）。",
  },
  {
    id: "briefing",
    label: "按变化汇报",
    plannedStage: "KR1.7 D3",
    description:
      "相同条件两次简报的增量核对：新增成果、字段变化与未解除阻塞的持续项（只读）。",
  },
  {
    id: "doctor",
    label: "环境体检",
    plannedStage: "M1-04 / M1-06",
    description: "SF doctor、AD Hub 只读探测与运行时版本检查。",
  },
];

/** Always resolves to a section; unknown ids fall back to the overview. */
export function findNavSection(id: NavSectionId): NavSection {
  return NAV_SECTIONS.find((section) => section.id === id) ?? OVERVIEW_SECTION;
}

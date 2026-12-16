// The stored run status remains available to operators and the scheduler.
export function sessionLabel(row) {
  switch (row.health?.status) {
    case "needs_reconciliation": return row.health.reason === "owner_dead" ? "执行进程已退出 · 待核对" : "执行结果待核对";
    case "unconfirmed": return row.health.reason === "lease_unconfirmed" ? "资源租约待核对" : "执行归属待核对";
    case "silent": return "运行中 · 暂无进展";
  }
  switch (row.actions?.kind) {
    case "preview": return "仅计划预览";
    case "superseded": return "已被替代";
    case "compare": return "待比较";
    case "unavailable": return "待核实";
    case "approval": return "待审批";
  }
  return row.status;
}

export function checkOwner(row) {
  return ["unconfirmed", "needs_reconciliation"].includes(row.health?.status);
}

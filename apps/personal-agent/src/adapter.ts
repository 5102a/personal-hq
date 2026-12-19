export type Outcome = {
  status: "running" | "completed" | "cancel_requested" | "cancelled" | "paused" | "failed";
  evidence?: Record<string, unknown>;
  exception?: string;
};

export interface Adapter {
  validate(plan: unknown): void;
  run(plan: unknown, operationId: string, signal: AbortSignal, checkAccess: () => void): Promise<Outcome>;
  inspect(plan: unknown, operationId: string, previous?: Outcome): Promise<Outcome>;
  cancel?(plan: unknown, operationId: string, checkAccess: () => void, previous?: Outcome): Promise<Outcome>;
}

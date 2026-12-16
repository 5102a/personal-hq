/** Combine an enclosing execution budget with a shorter per-operation limit. */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(0, Math.min(Number.isFinite(ms) ? Math.ceil(ms) : 0, 2_147_483_647)));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

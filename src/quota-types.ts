export type QuotaBucket = {
  id: string;
  window: string;
  remainingFraction?: number;
  resetAt?: number;
  timer: "idle" | "running" | "unknown";
};
export type QuotaGroup = { id: string; name: string; buckets: QuotaBucket[] };
export type QuotaSnapshot = { fetchedAt: number; groups: QuotaGroup[]; error?: string };
export type QuotaRow = {
  accountId: string;
  label: string;
  selected: boolean;
  disabled: boolean;
  closedByGoogle?: boolean;
  quota?: QuotaSnapshot;
  primeStatus?: string;
};
export type PrimeClaim = {
  attemptedAt: number; retryAt: number; status: "pending" | "started" | "failed" | "unconfirmed"; modelId: string;
  ownerPid?: number;
  reason?: "request-failed" | "start-not-verified" | "interrupted";
};
export type QuotaMaintenance = {
  autoPrime: boolean;
  snapshots: Record<string, QuotaSnapshot>;
  claims: Record<string, PrimeClaim>;
};

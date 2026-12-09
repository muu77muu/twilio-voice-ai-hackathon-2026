import * as db from "./db.js";
import { config, type LimitName } from "./config.js";

const WINDOW_SEC: Record<LimitName, number> = {
  callsPerCallerHour: 3600,
  strangerSmsRepliesPerDay: 86400,
  smsPerFamilyHour: 3600,
  alertsPerCallerHour: 3600,
  verifyCallsPerFamilyDay: 86400,
  verifyCallsPerCallerDay: 86400,
  verifyCallsPerOrgDay: 86400,
  advisorNotifiesPerCall: 86400,
};

export interface RateDecision {
  allowed: boolean;
  /** True exactly once: the first event over the limit in this window (use it to notify once). */
  justExceeded: boolean;
  count: number;
  limit: number;
}

/**
 * Counts one event against a fixed-window limit. Fails OPEN: if the counter store is unavailable
 * the event is allowed, because blocking a protected person's calls is worse than a cost overrun.
 */
export async function hitLimit(name: LimitName, key: string): Promise<RateDecision> {
  const limit = config.limits[name];
  try {
    const count = await db.hitRateWindow(name, key, WINDOW_SEC[name]);
    return { allowed: count <= limit, justExceeded: count === limit + 1, count, limit };
  } catch (err) {
    console.error(`rate limit ${name} unavailable; allowing`, err);
    return { allowed: true, justExceeded: false, count: 0, limit };
  }
}

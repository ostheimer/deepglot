import { NextRequest, NextResponse } from "next/server";
import { AUDIT_RETENTION_DAYS, deleteExpiredAuditEvents } from "@/lib/audit-retention";
import { isCronRequestAuthorized } from "@/lib/cron-auth";
import { db } from "@/lib/db";
import { superviseAllowance } from "@/lib/translation-allocation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!isCronRequestAuthorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // Independent daily jobs. Neither failure may hide or prevent the other.
  const [retention, allowance] = await Promise.allSettled([deleteExpiredAuditEvents(db), superviseAllowance()]);
  if (retention.status === "rejected") {
    console.error("[GET /api/cron/audit-retention] Cleanup failed:", retention.reason);
  }
  if (allowance.status === "rejected") {
    console.error("[GET /api/cron/audit-retention] Translation allowance check failed:", allowance.reason);
  } else {
    // Fixed words only: no dates, amounts or addresses.
    console.info(`[translation] allowance status: ${allowance.value}`);
  }
  const translationAllowance = allowance.status === "fulfilled" ? allowance.value : "check-failed";
  if (retention.status === "rejected") {
    return NextResponse.json({ ok: false, error: "Audit retention cleanup failed.", translationAllowance }, { status: 500 });
  }
  const ok = translationAllowance !== "check-failed" && translationAllowance !== "notice-failed";
  return NextResponse.json({ ok, deleted: retention.value.count, retentionDays: AUDIT_RETENTION_DAYS, translationAllowance },
    { status: ok ? 200 : 500 });
}

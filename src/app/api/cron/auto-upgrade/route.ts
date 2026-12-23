import { after, NextRequest, NextResponse } from "next/server";
import { isCronRequestAuthorized } from "@/lib/cron-auth";
import { reconcileAutoUpgradeAttempts } from "@/lib/auto-upgrade-reconcile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!isCronRequestAuthorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (process.env.DEEPGLOT_LIVE_OFFERS === "enabled" && process.env.VERCEL_ENV === "production") {
    after(async () => {
      try {
        const { prepareFinalCheckout } = await import("@/lib/offer-session");
        await prepareFinalCheckout();
      } catch {
        console.error("Offer checkout preparation failed");
      }
    });
  }
  const summary = await reconcileAutoUpgradeAttempts();
  return NextResponse.json({ ok: true, ...summary }, { headers: { "Cache-Control": "no-store" } });
}

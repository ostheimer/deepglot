import { after, NextRequest, NextResponse } from "next/server";
import { checkWindow, runBillingCheck, sunset } from "@/lib/billing-self-check";
import { isCronRequestAuthorized } from "@/lib/cron-auth";
import { reconcileAutoUpgradeAttempts } from "@/lib/auto-upgrade-reconcile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A neutral preview-only transport control, never a billing result.
if (process.env.VERCEL_ENV === "preview" && Date.now() < sunset) {
  console.info("dgpreviewcontrolja dgpreviewexamplenein");
}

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
  if (checkWindow(process.env, request.headers.get("authorization"), Date.now())) {
    after(runBillingCheck);
  }
  return NextResponse.json({ ok: true, ...summary }, { headers: { "Cache-Control": "no-store" } });
}

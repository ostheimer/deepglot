import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getAppBaseUrl } from "@/lib/billing";
import { authorizeBillingCommand } from "@/lib/billing-workspace";
import { db } from "@/lib/db";
import { stripe } from "@/lib/stripe";
import { availableOffer, offerMode, offerEnabledFor } from "@/lib/workspace-offer";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
  const unavailable = () => new Response(null, { status: 404, headers });
  const id = new URL(request.url).searchParams.get("id");
  if (!offerMode() || !id) return unavailable();
  const origin = new URL(getAppBaseUrl());
  const path = "/api/billing/offer?id=" + encodeURIComponent(id);
  // Next.js can normalize a loopback callback to localhost. Return to the
  // configured origin before reading the session cookie.
  if (request.headers.get("host") !== origin.host) {
    return NextResponse.redirect(new URL(path, origin), { headers });
  }
  const user = (await auth())?.user;
  if (!user?.id) {
    const login = new URL("/de/anmelden", origin);
    login.searchParams.set("callbackUrl", path);
    return NextResponse.redirect(login, { headers });
  }
  const offer = await db.workspaceOffer.findUnique({ where: { id } });
  if (!offer?.sessionId || !offerEnabledFor(offer) || !availableOffer(offer)) return unavailable();
  const command = await authorizeBillingCommand({
    actorUserId: user.id,
    workspaceId: offer.organizationId,
    action: "CHECKOUT",
    offerId: id,
    priceId: offer.annualPriceId ?? undefined,
  });
  if (!command || command.organization.subscription?.stripeSubscriptionId) return unavailable();
  try {
    const checkout = await stripe.checkout.sessions.retrieve(offer.sessionId);
    if (
      checkout.livemode !== offer.livemode ||
      checkout.id !== offer.sessionId ||
      checkout.mode !== "subscription" ||
      checkout.discounts?.length !== 1 ||
      checkout.customer !== offer.stripeCustomerId ||
      checkout.metadata?.workspaceOffer !== id ||
      checkout.status !== "open" ||
      !checkout.url ||
      checkout.discounts?.[0]?.promotion_code !== offer.promotionId
    )
      return unavailable();
    return NextResponse.redirect(checkout.url, { headers });
  } catch {
    return new Response(null, { status: 502, headers });
  }
}

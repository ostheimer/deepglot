import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getAppBaseUrl } from "@/lib/billing";
import { authorizeBillingCommand } from "@/lib/billing-workspace";
import { db } from "@/lib/db";
import { resolveOfferSession } from "@/lib/offer-session";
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
  if (!offer || !offerEnabledFor(offer) || !availableOffer(offer)) return unavailable();
  const command = await authorizeBillingCommand({
    actorUserId: user.id,
    workspaceId: offer.organizationId,
    action: "CHECKOUT",
    offerId: id,
    priceId: offer.annualPriceId ?? undefined,
  });
  if (!command || command.organization.subscription?.stripeSubscriptionId) return unavailable();
  try {
    const url = await resolveOfferSession(id, user.id);
    return url ? NextResponse.redirect(url, { headers }) : unavailable();
  } catch {
    return new Response(null, { status: 502, headers });
  }
}

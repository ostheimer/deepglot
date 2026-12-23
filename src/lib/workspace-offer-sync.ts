import { isManagedOffer, offerOwnerMatches, PaidOfferNeedsReview } from "./managed-offer";
import type Stripe from "stripe";
import { db } from "./db";
import { stripe } from "./stripe";
import { BILLING_PLANS, tryResolvePlanKeyByStripePriceId } from "./billing-plans";
import { pendingSession } from "./offer-session";
import { matchesPaidOffer, reconciliationMode } from "./workspace-offer";

export async function expireOffer(event: Stripe.Checkout.Session) {
  if (reconciliationMode() !== (event.livemode ? "live" : "test") || event.status !== "expired" || !event.metadata?.workspaceOffer)
    return;
  if (event.payment_status !== "unpaid" || event.subscription || typeof event.customer !== "string") return;
  const where = { id: event.metadata.workspaceOffer, sessionId: event.id, redeemedAt: null, expiredAt: null,
    stripeCustomerId: event.customer, livemode: event.livemode };
  const now = new Date();
  await db.workspaceOffer.updateMany({ where: { ...where, expiresAt: { lte: now } }, data: { expiredAt: now } });
  await db.workspaceOffer.updateMany({ where: { ...where, expiresAt: { gt: now } }, data: { sessionId: null } });
}

// Only a terminal subscription plus a still-unpaid closed session releases
// the workspace. A late failure cannot undo a payment or a concurrent claim.
export async function closeFailedOffer(event: Stripe.Checkout.Session | Stripe.Subscription) {
  const id = event.metadata?.workspaceOffer;
  if (!id || reconciliationMode() !== (event.livemode ? "live" : "test")) return;
  const offer = await db.workspaceOffer.findUnique({ where: { id } });
  if (!offer?.sessionId || pendingSession(offer.sessionId) || offer.expiredAt || offer.redeemedAt || event.customer !== offer.stripeCustomerId ||
      offer.livemode !== event.livemode) return;
  const session = await stripe.checkout.sessions.retrieve(offer.sessionId);
  if (session.id !== offer.sessionId || session.metadata?.workspaceOffer !== id ||
      session.livemode !== offer.livemode || session.customer !== offer.stripeCustomerId ||
      session.status !== "complete" || session.payment_status !== "unpaid" ||
      typeof session.subscription !== "string" ||
      event.id !== (event.object === "subscription" ? session.subscription : session.id)) return;
  const sub = await stripe.subscriptions.retrieve(session.subscription);
  if (sub.id !== session.subscription || sub.customer !== session.customer || sub.livemode !== offer.livemode ||
      sub.metadata.workspaceOffer !== id) return;
  if (sub.status !== "canceled" && sub.status !== "incomplete_expired") throw Error("Offer settlement pending");
  await db.workspaceOffer.updateMany({ where: { id, sessionId: session.id, redeemedAt: null, expiredAt: null },
    data: { expiredAt: new Date() } });
}

// Checkout can complete before the payment, and invoice.paid can arrive first.
// Only a settled original session can atomically mint the one-time balance.
export async function redeemOffer(event: Stripe.Checkout.Session, retry = true): Promise<void> {
  if (reconciliationMode() !== (event.livemode ? "live" : "test") || event.payment_status !== "paid") return;
  const offer = await db.workspaceOffer.findUnique({ where: { sessionId: event.id } });
  if (
    !offer || event.livemode !== offer.livemode ||
    offer.expiredAt ||
    offer.redeemedAt ||
    event.metadata?.workspaceOffer !== offer.id ||
    event.customer !== offer.stripeCustomerId
  )
    return;
  const session = await stripe.checkout.sessions.retrieve(event.id);
  if (typeof session.subscription !== "string" || typeof session.invoice !== "string") return;
  const [sub, invoice] = await Promise.all([
    stripe.subscriptions.retrieve(session.subscription),
    stripe.invoices.retrieve(session.invoice),
  ]);
  if (sub.status === "canceled" || sub.status === "incomplete_expired") return;
  if (!matchesPaidOffer(offer, session, sub, invoice) || offer.plan === "PROFESSIONAL") {
    throw Error("Offer payment did not match");
  }
  const plan = offer.plan;
  const applied = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${offer.organizationId} FOR UPDATE`;
    const claimed = await tx.workspaceOffer.updateMany({
      where: {
        id: offer.id,
        syncRevision: offer.syncRevision,
        redeemedAt: null,
        expiredAt: null,
        sessionId: event.id,
      },
      data: { redeemedAt: new Date(), redeemedSubscriptionId: sub.id },
    });
    if (!claimed.count) return false;
    if (isManagedOffer(offer.id)) {
      // Account deletion can cascade independently of the workspace lock.
      await tx.$queryRaw`SELECT id FROM "OrganizationMember" WHERE "organizationId" = ${offer.organizationId} FOR SHARE`;
      if (!(await offerOwnerMatches(tx, offer, null))) throw new PaidOfferNeedsReview();
    }
    const updated = await tx.subscription.updateMany({
      where: { organizationId: offer.organizationId, stripeSubscriptionId: null, plan: "FREE" },
      data: {
        stripeCustomerId: offer.stripeCustomerId!,
        stripeSubscriptionId: sub.id,
        stripePriceId: offer.annualPriceId,
        plan,
        status: "ACTIVE",
        stripeCurrentPeriodEnd: new Date(sub.items.data[0].current_period_end * 1000),
        wordsLimit: BILLING_PLANS[plan].wordsLimit,
        initialWordsRemaining: offer.extraWords,
      },
    });
    if (!updated.count) throw Error("Offer workspace changed");
    await tx.organization.update({ where: { id: offer.organizationId }, data: { plan } });
    return true;
  });
  if (!applied) {
    if (!retry) throw Error("Concurrent offer activation");
    await redeemOffer(event, false);
  }
}

// Read the current object even for failed, delayed and duplicate events. Never
// replay old status/price snapshots and never mint a second grant on renewal.
export async function syncOfferSubscription(
  id: string,
  customer?: Stripe.Subscription["customer"] | null,
  retry = true,
): Promise<boolean> {
  const mode = reconciliationMode();
  // Before the initial claim the dedicated customer is already bound. Either
  // invalidate an in-flight checkout read or follow the committed binding.
  const stripeCustomerId = typeof customer === "string" ? customer : customer?.id;
  if (stripeCustomerId && mode) {
    const pending = await db.workspaceOffer.updateMany({
      where: { stripeCustomerId, redeemedAt: null, expiredAt: null, livemode: mode === "live" },
      data: { syncRevision: { increment: 1 } },
    });
    if (pending.count) return true;
  }
  const offer = await db.workspaceOffer.findUnique({ where: { redeemedSubscriptionId: id } });
  if (!offer) return false;
  // Never send an offer subscription through the generic price handler.
  if (mode !== (offer.livemode ? "live" : "test") || offer.plan === "PROFESSIONAL") throw Error("Offer reconciliation disabled");
  const sub = await stripe.subscriptions.retrieve(id);
  if (sub.livemode !== offer.livemode || sub.customer !== offer.stripeCustomerId || sub.metadata.workspaceOffer !== offer.id)
    return true;
  const item = sub.items.data[0];
  const canceled = sub.status === "canceled" || sub.status === "incomplete_expired";
  const pricePlan =
    item?.price.id === offer.annualPriceId ? offer.plan : tryResolvePlanKeyByStripePriceId(item?.price.id);
  const plan = canceled ? "FREE" : pricePlan;
  if (!plan) throw Error("Unknown offer price");
  const status = canceled ? "CANCELED" : sub.status === "active" ? "ACTIVE" : "PAST_DUE";
  const applied = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${offer.organizationId} FOR UPDATE`;
    const claimed = await tx.workspaceOffer.updateMany({
      where: { id: offer.id, syncRevision: offer.syncRevision },
      data: { syncRevision: { increment: 1 } },
    });
    if (!claimed.count) return false;
    const updated = await tx.subscription.updateMany({
      where: { organizationId: offer.organizationId, stripeSubscriptionId: id, status: { not: "CANCELED" } },
      data: {
        plan,
        status,
        stripePriceId: item?.price.id,
        stripeCurrentPeriodEnd: item ? new Date(item.current_period_end * 1000) : null,
        wordsLimit: BILLING_PLANS[plan].wordsLimit,
        ...(canceled ? { initialWordsRemaining: null, initialWordsDebited: 0, initialWordsMonth: null } : {}),
      },
    });
    if (updated.count) await tx.organization.update({ where: { id: offer.organizationId }, data: { plan } });
    return true;
  });
  // Another delivery committed during the remote read. Refresh instead of
  // writing an older snapshot. A further conflict asks Stripe to retry.
  if (!applied) {
    if (!retry) throw Error("Concurrent offer reconciliation");
    return syncOfferSubscription(id, customer, false);
  }
  return true;
}

import { offerOwnerMatches } from "./managed-offer";
import { randomUUID } from "node:crypto";
import type { WorkspaceOffer } from "@prisma/client";
import type Stripe from "stripe";
import { db } from "./db";
import { stripe } from "./stripe";
import { availableOffer, offerCheckout, offerEnabledFor, offerMode, reconciliationMode } from "./workspace-offer";
import { isRealStripeCustomerId } from "./billing";

const hour = 3600;
const finalWindow = 12 * hour;

// All short sessions end before the final preparation window. A final
// session is prepared by the existing protected job even without a visit.
export function checkoutDeadline(endsAt: Date, now = Date.now()) {
  const end = Math.floor(endsAt.getTime() / 1000);
  const start = Math.floor(now / 1000);
  if (end - start < 31 * 60) return null;
  return end - start <= 23 * hour ? end : Math.min(start + 23 * hour, end - finalWindow);
}

function belongs(offer: WorkspaceOffer, s: Stripe.Checkout.Session) {
  return s.livemode === offer.livemode && s.metadata?.workspaceOffer === offer.id &&
    s.customer === offer.stripeCustomerId && s.mode === "subscription" &&
    s.expires_at <= Math.floor(offer.expiresAt.getTime() / 1000);
}

function canIssue(offer: WorkspaceOffer) {
  return offerEnabledFor(offer) && availableOffer(offer) && isRealStripeCustomerId(offer.stripeCustomerId);
}

// Commit the attempt BEFORE dispatch. The immutable expiry and idempotency
// key survive timeouts and write failures. Never retry a create beyond the
// Stripe retention window (all deadlines are within 23 hours).
const prefix = "pending:";
export function pendingSession(id: string | null) {
  return id?.startsWith(prefix);
}

async function swap(offer: WorkspaceOffer, sessionId: string | null) {
  return db.workspaceOffer.updateMany({
    where: { id: offer.id, sessionId: offer.sessionId, redeemedAt: null, expiredAt: null,
      expiresAt: { gt: new Date() }, organization: { subscription: { plan: "FREE", stripeSubscriptionId: null } } },
    data: { sessionId },
  });
}

async function findAttempt(offer: WorkspaceOffer, attempt: string) {
  let session: Stripe.Checkout.Session | undefined;
  for await (const candidate of stripe.checkout.sessions.list({ customer: offer.stripeCustomerId!, limit: 100 })) {
    if (candidate.metadata?.attempt !== attempt) continue;
    if (session) throw Error("Ambiguous checkout");
    session = candidate;
  }
  return session;
}

// Recovery after a lost final response or expiry delivery. This path can
// only release an ended offer. It never issues, extends or pays a session.
export async function reconcileEndedOffer(organizationId: string) {
  const mode = reconciliationMode();
  if (!mode) return;
  const offer = await db.workspaceOffer.findUnique({ where: { organizationId } });
  if (!offer?.sessionId || offer.redeemedAt || offer.expiredAt || offer.expiresAt.getTime() > Date.now() ||
      offer.livemode !== (mode === "live") || !isRealStripeCustomerId(offer.stripeCustomerId)) return;
  let session: Stripe.Checkout.Session | undefined;
  if (pendingSession(offer.sessionId)) {
    const [, stamp, attempt] = offer.sessionId.split(":");
    if (!attempt || !Number.isSafeInteger(+stamp) || +stamp * 1000 > Date.now()) return;
    session = await findAttempt(offer, attempt);
  } else {
    session = await stripe.checkout.sessions.retrieve(offer.sessionId);
    if (session.id !== offer.sessionId) return;
  }
  if (session && (!belongs(offer, session) || session.status !== "expired" ||
      session.payment_status !== "unpaid" || session.subscription)) return;
  await db.workspaceOffer.updateMany({
    where: { id: offer.id, sessionId: offer.sessionId, redeemedAt: null, expiredAt: null },
    data: { expiredAt: new Date() },
  });
}

async function resumeAttempt(offer: WorkspaceOffer) {
  const marker = offer.sessionId!;
  const [, stamp, attempt] = marker.split(":");
  const deadline = Number(stamp);
  if (!attempt || !Number.isSafeInteger(deadline) || deadline * 1000 > offer.expiresAt.getTime())
    throw Error("Invalid checkout reservation");
  let session: Stripe.Checkout.Session | undefined;
  if (deadline - Date.now() / 1000 >= 30 * 60) {
    const params = offerCheckout(offer, deadline);
    params.metadata = { ...params.metadata, attempt };
    session = await stripe.checkout.sessions.create(params, { idempotencyKey: marker });
  } else {
    // An earlier response may have been lost. Only the dedicated customer
    // and exact attempt can recover it. No retry with different parameters.
    session = await findAttempt(offer, attempt);
    if (!session) {
      if (deadline * 1000 <= Date.now()) await swap(offer, null);
      return;
    }
  }
  if (!belongs(offer, session) || session.metadata?.attempt !== attempt || session.expires_at !== deadline)
    throw Error("Unbound checkout");
  await swap(offer, session.id);
}

export function resolveOfferSession(id: string, actorUserId = "") {
  return resolveSession(id, actorUserId);
}

async function resolveSession(id: string, actor: string | null) {
  for (let pass = 0; pass < 6; pass++) {
    const offer = await db.workspaceOffer.findUnique({ where: { id }, include: {
      organization: { select: { subscription: { select: { plan: true, stripeSubscriptionId: true } } } },
    } });
    const sub = offer?.organization.subscription;
    if (!offer || !canIssue(offer) || sub?.plan !== "FREE" || sub.stripeSubscriptionId) return null;
    if (!(await offerOwnerMatches(db, offer, actor))) return null;
    if (pendingSession(offer.sessionId)) {
      try {
        await resumeAttempt(offer);
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "idempotency_key_in_use"))
          throw error;
        // A concurrent visitor is dispatching this same durable attempt.
        await new Promise(resolve => setTimeout(resolve, 150 * (pass + 1)));
      }
      continue;
    }
    if (offer.sessionId) {
      const session = await stripe.checkout.sessions.retrieve(offer.sessionId);
      if (session.id !== offer.sessionId || !belongs(offer, session)) return null;
      if (session.status === "open" && session.url && session.discounts?.length === 1 &&
          session.discounts[0].promotion_code === offer.promotionId && session.expires_at * 1000 > Date.now() &&
          availableOffer(offer) && await offerOwnerMatches(db, offer, actor)) return session.url;
      if (session.status !== "expired" || session.payment_status !== "unpaid" || session.subscription) return null;
    }
    const deadline = checkoutDeadline(offer.expiresAt);
    if (!deadline) return null;
    await swap(offer, prefix + deadline + ":" + randomUUID());
  }
  return null;
}

export async function prepareFinalCheckout() {
  const mode = offerMode();
  const organizationId = process.env.DEEPGLOT_OFFER_WORKSPACE;
  if (!mode || !organizationId) return;
  const offer = await db.workspaceOffer.findUnique({ where: { organizationId } });
  if (offer && offer.expiresAt.getTime() <= Date.now()) return reconcileEndedOffer(organizationId);
  if (!offer || !canIssue(offer) || offer.expiresAt.getTime() > Date.now() + finalWindow * 1000) return;
  await resolveSession(offer.id, null);
}

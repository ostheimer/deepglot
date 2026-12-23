import { NextRequest, NextResponse } from "next/server";
import { PaidOfferNeedsReview } from "@/lib/managed-offer";
import { stripe } from "@/lib/stripe";
import { closeFailedOffer, expireOffer, redeemOffer, syncOfferSubscription } from "@/lib/workspace-offer-sync";
import { db } from "@/lib/db";
import {
  BILLING_PLANS,
  BILLING_PLAN_KEYS,
  tryResolvePlanKeyByStripePriceId,
} from "@/lib/billing-plans";
import { checkoutCompletionIsDuplicate } from "@/lib/billing";
import { activeAutoUpgradeAttempt, expireAutoUpgradePendingUpdate, verifyAndApplyPaidAutoUpgrade } from "@/lib/auto-upgrade";
import { failedInvoiceIsUpgradeInvoice } from "@/lib/auto-upgrade-invoice";
import { sendDuplicateSubscriptionAlertEmail } from "@/lib/email";
import { Plan, SubscriptionStatus } from "@prisma/client";
import Stripe from "stripe";

/**
 * Stripe-priceId → Plan map. Kept for callers that prefer a direct lookup;
 * `findPlanKeyByStripePriceId` is the canonical resolver because it iterates
 * both monthly and yearly env keys.
 */
const STRIPE_PLAN_MAP: Record<string, Plan> = BILLING_PLAN_KEYS.reduce(
  (accumulator, key) => {
    const plan = BILLING_PLANS[key];
    for (const interval of ["monthly", "yearly"] as const) {
      const envKey = plan.stripePriceIdEnvKeys[interval];
      if (!envKey) continue;
      const value = process.env[envKey];
      if (value && value.trim() !== "") {
        accumulator[value] = key;
      }
    }
    return accumulator;
  },
  {} as Record<string, Plan>
);

/**
 * Stripe-subscription metadata key marking that the duplicate-subscription
 * alert email was already sent for this orphaned subscription. Stored on the
 * Stripe object (not the DB) so webhook redeliveries dedupe durably across
 * instances without a schema migration.
 */
const DUPLICATE_ALERT_METADATA_KEY = "deepglot_duplicate_alerted";

const WORDS_LIMIT_MAP: Record<Plan, number> = {
  ...(BILLING_PLAN_KEYS.reduce(
    (accumulator, key) => {
      accumulator[key] = BILLING_PLANS[key].wordsLimit;
      return accumulator;
    },
    {} as Record<Plan, number>
  )),
  // Legacy enum value retained for historical rows; treat it as the new PRO
  // tier so older subscriptions keep their accustomed quota.
  PROFESSIONAL: BILLING_PLANS.PRO.wordsLimit,
};

export async function POST(req: NextRequest) {
  const body = await req.text();
  const signature = req.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json({ error: "Fehlende Stripe-Signatur" }, { status: 400 });
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET!
    );
  } catch {
    return NextResponse.json({ error: "Ungültige Webhook-Signatur" }, { status: 400 });
  }

  // Test events must never be resolved using live credentials, or vice versa.
  const keyMode = /^(?:sk|rk)_(live|test)_/.exec(process.env.STRIPE_SECRET_KEY ?? "")?.[1];
  if (keyMode && event.livemode !== (keyMode === "live")) {
    return NextResponse.json({ error: "Falscher Zahlungsmodus" }, { status: 400 });
  }

  try {
    switch (event.type) {
      case "checkout.session.async_payment_failed":
        await closeFailedOffer(event.data.object);
        break;
      case "checkout.session.expired":
        await expireOffer(event.data.object);
        break;
      case "checkout.session.async_payment_succeeded":
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.metadata?.workspaceOffer) await redeemOffer(session);
        else if (event.type === "checkout.session.completed") await handleCheckoutCompleted(session);
        break;
      }

      case "invoice.paid": {
        const invoice = event.data.object as Stripe.Invoice;
        await handleInvoicePaid(invoice);
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        await handleInvoicePaymentFailed(invoice);
        break;
      }

      case "customer.subscription.deleted": {
        const subscription = event.data.object as Stripe.Subscription;
        await closeFailedOffer(subscription);
        await handleSubscriptionDeleted(subscription);
        break;
      }

      case "customer.subscription.updated": {
        const subscription = event.data.object as Stripe.Subscription;
        if (subscription.status === "incomplete_expired" || subscription.status === "canceled")
          await closeFailedOffer(subscription);
        await handleSubscriptionUpdated(subscription);
        break;
      }
      case "customer.subscription.pending_update_applied": {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdated(subscription);
        break;
      }
      case "customer.subscription.pending_update_expired": {
        const subscription = event.data.object as Stripe.Subscription;
        const attempt = await activeAutoUpgradeAttempt(subscription.id);
        if (attempt?.status === "PAYMENT_PENDING" && !subscription.pending_update &&
            subscription.items.data[0]?.price.id === attempt.fromPriceId) {
          await expireAutoUpgradePendingUpdate(subscription.id);
        }
        break;
      }
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    if (error instanceof PaidOfferNeedsReview) {
      // Surface a paid but unassigned subscription to the operator in the
      // failed delivery. Do not expose identifiers or acknowledge settlement.
      console.error("[Stripe Webhook] Paid offer requires manual review");
      return NextResponse.json({ error: "paid_offer_review_required" }, { status: 500 });
    }
    console.error("[Stripe Webhook] Verarbeitungsfehler", event.type);
    return NextResponse.json({ error: "Webhook-Verarbeitungsfehler" }, { status: 500 });
  }
}

// Get the period end from the first subscription item (Stripe API 2026+)
function getPeriodEnd(subscription: Stripe.Subscription): Date | null {
  const firstItem = subscription.items?.data[0];
  if (firstItem?.current_period_end) {
    return new Date(firstItem.current_period_end * 1000);
  }
  return null;
}

// Get subscription ID from invoice (Stripe API 2026+)
function getSubscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  // In newer Stripe API, subscription details may be nested under parent
  const parent = invoice.parent as
    | (Stripe.Invoice.Parent & { subscription_details?: { subscription?: string | Stripe.Subscription } })
    | null;

  const sub = parent?.subscription_details?.subscription;
  if (!sub) return null;
  return typeof sub === "string" ? sub : sub.id;
}

/**
 * Fallback organization resolver for checkout sessions whose metadata is
 * missing the organizationId (e.g. Payment Links created outside the app).
 * Prefers `client_reference_id` (the app sets it to the user id), then the
 * Stripe customer already stored on a subscription row.
 */
async function resolveOrganizationId(
  session: Stripe.Checkout.Session
): Promise<string | null> {
  const userId = session.client_reference_id ?? session.metadata?.userId;
  if (userId) {
    const membership = await db.organizationMember.findFirst({
      where: { userId },
      select: { organizationId: true },
    });
    if (membership) return membership.organizationId;
  }

  if (typeof session.customer === "string") {
    const sub = await db.subscription.findUnique({
      where: { stripeCustomerId: session.customer },
      select: { organizationId: true },
    });
    if (sub) return sub.organizationId;
  }

  return null;
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  const organizationId =
    session.metadata?.organizationId ??
    (await resolveOrganizationId(session));
  if (!organizationId) return;

  const stripeSubscription = await stripe.subscriptions.retrieve(
    session.subscription as string
  );

  const priceId = stripeSubscription.items.data[0]?.price.id;
  const metadataPlan = session.metadata?.plan;
  let plan: Plan | undefined = tryResolvePlanKeyByStripePriceId(priceId) ?? undefined;
  if (!plan && metadataPlan && (BILLING_PLAN_KEYS as readonly string[]).includes(metadataPlan)) {
    plan = metadataPlan as Plan;
  }
  if (!plan) {
    const existing = await db.subscription.findUnique({
      where: { organizationId },
      select: { plan: true },
    });
    plan = existing?.plan ?? "STARTER";
    console.warn(
      "[Stripe Webhook] checkout.session.completed: unknown price id, using fallback plan",
      priceId,
      "metadata.plan",
      metadataPlan,
      "fallback",
      plan
    );
  }
  const resolvedPlan: Plan = plan;

  // #138 safety net: the pre-checkout open-session reuse prevents duplicate
  // sessions in the common case, but a sub-second concurrent race can still let
  // two Checkouts complete. If the org already tracks a different live
  // subscription, this completed Checkout is a duplicate — per the "prevent +
  // alert" decision we do NOT auto-cancel/refund. Keep the first subscription
  // (don't overwrite it) and flag the extra one loudly for manual handling; it
  // is otherwise orphaned (billing in Stripe but not in the DB).
  const existingForDuplicateCheck = await db.subscription.findUnique({
    where: { organizationId },
    select: { stripeSubscriptionId: true, status: true },
  });
  if (
    checkoutCompletionIsDuplicate(existingForDuplicateCheck, stripeSubscription.id)
  ) {
    const keptSubscriptionId =
      existingForDuplicateCheck?.stripeSubscriptionId ?? "unknown";
    console.error(
      "[Stripe Webhook] DUPLICATE SUBSCRIPTION for org",
      organizationId,
      "— keeping",
      keptSubscriptionId,
      "; new subscription is orphaned, cancel/refund it manually:",
      stripeSubscription.id
    );
    // Alert email so detection does not depend on someone reading logs.
    // Guarantees: (1) at most one email per orphaned subscription — a
    // metadata marker on the Stripe subscription dedupes event redeliveries
    // durably and across instances, without a DB migration; (2) a delivery
    // failure or stalled provider (5s abort) must never fail or delay the
    // webhook — Stripe would retry the event and re-trigger the alert.
    if (stripeSubscription.metadata?.[DUPLICATE_ALERT_METADATA_KEY]) {
      return;
    }
    try {
      const alert = await sendDuplicateSubscriptionAlertEmail({
        organizationId,
        keptSubscriptionId,
        orphanedSubscriptionId: stripeSubscription.id,
        signal: AbortSignal.timeout(5000),
      });
      // Mark only after a real send: an unconfigured mailer returns
      // { sent: false } without throwing, and writing the marker then would
      // permanently suppress the alert even after the config is fixed.
      if (alert.sent) {
        await stripe.subscriptions.update(stripeSubscription.id, {
          metadata: { [DUPLICATE_ALERT_METADATA_KEY]: new Date().toISOString() },
        });
      }
    } catch (error) {
      console.error(
        "[Stripe Webhook] Duplicate-subscription alert email failed.",
        error
      );
    }
    return;
  }

  await db.subscription.upsert({
    where: { organizationId },
    create: {
      organizationId,
      stripeCustomerId: session.customer as string,
      stripeSubscriptionId: stripeSubscription.id,
      stripePriceId: priceId,
      status: "ACTIVE",
      plan: resolvedPlan,
      wordsLimit: WORDS_LIMIT_MAP[resolvedPlan],
      stripeCurrentPeriodEnd: getPeriodEnd(stripeSubscription),
    },
    update: {
      stripeCustomerId: session.customer as string,
      stripeSubscriptionId: stripeSubscription.id,
      stripePriceId: priceId,
      status: "ACTIVE",
      plan: resolvedPlan,
      wordsLimit: WORDS_LIMIT_MAP[resolvedPlan],
      stripeCurrentPeriodEnd: getPeriodEnd(stripeSubscription),
    },
  });

  await db.organization.update({
    where: { id: organizationId },
    data: { plan: resolvedPlan },
  });
}

async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const stripeSubscriptionId = getSubscriptionIdFromInvoice(invoice);
  if (!stripeSubscriptionId || await syncOfferSubscription(stripeSubscriptionId, invoice.customer)) return;

  const autoAttempt = await activeAutoUpgradeAttempt(stripeSubscriptionId);
  if (autoAttempt && autoAttempt.stripeInvoiceId === invoice.id &&
      await verifyAndApplyPaidAutoUpgrade(stripeSubscriptionId, invoice.id, stripe)) return;
  const stripeSubscription = await stripe.subscriptions.retrieve(stripeSubscriptionId);

  // updateMany tolerates untracked subscriptions (e.g. an orphaned duplicate):
  // 0 updated rows instead of a thrown not-found error that would make Stripe
  // retry the invoice event indefinitely.
  await db.subscription.updateMany({
    where: { stripeSubscriptionId },
    data: {
      status: "ACTIVE",
      stripeCurrentPeriodEnd: getPeriodEnd(stripeSubscription),
    },
  });
}

async function handleInvoicePaymentFailed(invoice: Stripe.Invoice) {
  const stripeSubscriptionId = getSubscriptionIdFromInvoice(invoice);
  if (!stripeSubscriptionId || await syncOfferSubscription(stripeSubscriptionId, invoice.customer)) return;

  const autoAttempt = await db.autoUpgradeAttempt.findFirst({ where: { stripeSubscriptionId, stripeInvoiceId: invoice.id }, orderBy: { createdAt: "desc" } });
  if (autoAttempt && failedInvoiceIsUpgradeInvoice(autoAttempt, invoice.id)) {
    // A pending upgrade invoice may fail while the old paid plan remains active.
    // Do not soft-cap the old subscription or grant the proposed higher quota.
    if (autoAttempt.status === "AWAIT_INVOICE" || autoAttempt.status === "DISPATCHING") {
      await db.autoUpgradeAttempt.update({ where: { id: autoAttempt.id }, data: { status: "PAYMENT_PENDING" } });
    }
    return;
  }
  const unbound = await activeAutoUpgradeAttempt(stripeSubscriptionId);
  if (unbound?.status === "DISPATCHING" && !unbound.stripeInvoiceId && invoice.billing_reason === "subscription_update") {
    const remote = await stripe.subscriptions.retrieve(stripeSubscriptionId);
    const latestId = typeof remote.latest_invoice === "string" ? remote.latest_invoice : remote.latest_invoice?.id;
    if (remote.pending_update && latestId === invoice.id && remote.items.data[0]?.price.id === unbound.fromPriceId) return;
  }

  // See handleInvoicePaid: tolerate untracked subscriptions.
  await db.subscription.updateMany({
    where: { stripeSubscriptionId },
    data: { status: "PAST_DUE" },
  });
}

async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  if (await syncOfferSubscription(subscription.id, subscription.customer)) return;
  const dbSubscription = await db.subscription.findUnique({
    where: { stripeSubscriptionId: subscription.id },
  });
  if (!dbSubscription) return;

  await db.subscription.update({
    where: { stripeSubscriptionId: subscription.id },
    data: { status: "CANCELED", plan: "FREE" },
  });

  await db.organization.update({
    where: { id: dbSubscription.organizationId },
    data: { plan: "FREE" },
  });
}

async function handleSubscriptionUpdated(subscription: Stripe.Subscription) {
  if (await syncOfferSubscription(subscription.id, subscription.customer)) return;
  // Untracked subscriptions must be ignored, not updated: an orphaned
  // duplicate is deliberately kept out of the DB (the alert's metadata write
  // triggers exactly this event for it), and subscriptions created directly
  // in Stripe have no row either. An unconditional update would throw and
  // make Stripe retry the event indefinitely.
  const tracked = await db.subscription.findUnique({
    where: { stripeSubscriptionId: subscription.id },
    select: { organizationId: true },
  });
  if (!tracked) {
    console.warn("[Stripe Webhook] Ignoring untracked subscription update");
    return;
  }

  // An older subscription.updated event can arrive after the paid upgrade.
  // Compare with Stripe's current object before accepting a lower price.
  const latestApplied = await db.autoUpgradeAttempt.findFirst({ where: { stripeSubscriptionId: subscription.id, status: "APPLIED" }, orderBy: { createdAt: "desc" } });
  if (latestApplied && subscription.items.data[0]?.price.id === latestApplied.fromPriceId) {
    const live = await stripe.subscriptions.retrieve(subscription.id);
    if (live.items.data[0]?.price.id === latestApplied.toPriceId) return;
    subscription = live;
  }

  const priceId = subscription.items.data[0]?.price.id;
  const autoAttempt = await activeAutoUpgradeAttempt(subscription.id);
  if (autoAttempt && priceId === autoAttempt.toPriceId) {
    // Stripe can send subscription.updated before invoice.paid. The paid invoice
    // is the authority for applying new quota; a pending update is never enough.
    const invoiceId = typeof subscription.latest_invoice === "string" ? subscription.latest_invoice : subscription.latest_invoice?.id;
    if (!invoiceId || autoAttempt.stripeInvoiceId !== invoiceId) return;
    const invoice = await stripe.invoices.retrieve(invoiceId);
    if (invoice.status !== "paid") return;
    await verifyAndApplyPaidAutoUpgrade(subscription.id, invoice.id, stripe);
    return;
  }
  const resolvedPlanKey = tryResolvePlanKeyByStripePriceId(priceId);
  const status = mapStripeStatus(subscription.status);

  const updateData: {
    stripePriceId?: string;
    status: SubscriptionStatus;
    stripeCurrentPeriodEnd: Date | null;
    plan?: Plan;
    wordsLimit?: number;
  } = {
    stripePriceId: priceId,
    status,
    stripeCurrentPeriodEnd: getPeriodEnd(subscription),
  };

  if (resolvedPlanKey) {
    updateData.plan = resolvedPlanKey;
    updateData.wordsLimit = WORDS_LIMIT_MAP[resolvedPlanKey];
  } else if (priceId) {
    console.warn(
      "[Stripe Webhook] customer.subscription.updated: unknown price id, keeping existing plan",
      priceId
    );
  }

  const updatedSubscription = await db.subscription.update({
    where: { stripeSubscriptionId: subscription.id },
    data: updateData,
    select: { organizationId: true, plan: true },
  });

  if (resolvedPlanKey) {
    await db.organization.update({
      where: { id: updatedSubscription.organizationId },
      data: { plan: resolvedPlanKey },
    });
  }
}

function mapStripeStatus(status: Stripe.Subscription.Status): SubscriptionStatus {
  const map: Record<string, SubscriptionStatus> = {
    active: "ACTIVE",
    trialing: "TRIALING",
    past_due: "PAST_DUE",
    canceled: "CANCELED",
    unpaid: "PAST_DUE",
    incomplete: "INACTIVE",
    incomplete_expired: "INACTIVE",
    paused: "INACTIVE",
  };
  return map[status] ?? "INACTIVE";
}

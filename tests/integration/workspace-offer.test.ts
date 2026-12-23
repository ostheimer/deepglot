import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type Stripe from "stripe";
import { db } from "@/lib/db";
import { authorizeBillingCommand } from "@/lib/billing-workspace";
import { BILLING_PLANS, getEffectiveWordsLimit } from "@/lib/billing-plans";
import { deleteProjectWithAiSpendGuard } from "@/lib/ai-budget-project-deletion";
import { OfferQuotaExceeded, incrementUsageRecord } from "@/lib/translation-batches";
import { availableOffer, offerTerms, offerCheckout, matchesPaidOffer } from "@/lib/workspace-offer";

test("workspace checkout, paid-only claim, quota carry and stale deliveries (mock Stripe, real PostgreSQL)", async (t) => {
  const suffix = randomUUID();
  process.env.DEEPGLOT_TEST_OFFERS = "true";
  process.env.STRIPE_SECRET_KEY = ["sk", "test", suffix].join("_");
  process.env.AUTH_URL = "http://localhost";
  const { stripe } = await import("@/lib/stripe");
  const { closeFailedOffer, redeemOffer, syncOfferSubscription } = await import("@/lib/workspace-offer-sync");
  const user = await db.user.create({ data: { email: `${suffix}@example.invalid` } });
  const workspace = async (slug: string) =>
    db.organization.create({
      data: {
        name: "Offer fixture",
        slug,
        subscription: { create: { stripeCustomerId: "free_" + slug, status: "ACTIVE" } },
        projects: { create: { name: "Example", domain: slug + ".invalid" } },
      },
      include: { projects: true },
    });
  const org = await workspace(suffix);
  const other = await workspace("other-" + suffix);
  const organizationId = org.id;
  const get = () => db.subscription.findUniqueOrThrow({ where: { organizationId } });
  try {
    await db.organizationMember.createMany({
      data: [
        { userId: user.id, organizationId, role: "OWNER" },
        { userId: user.id, organizationId: other.id, role: "MEMBER" },
      ],
    });
    const base = BILLING_PLANS.PRO.wordsLimit;
    const terms = offerTerms.parse({
      organizationId,
      plan: "PRO",
      extraWords: base,
      firstYearCents: BILLING_PLANS.PRO.monthlyPriceCents,
      renewalCents: BILLING_PLANS.STARTER.monthlyPriceCents,
      expiresAt: new Date(Date.now() + 3600000),
    });
    const data = {
      ...terms,
      stripeCustomerId: "cus_" + suffix,
      annualPriceId: "annual" + suffix,
      setupPriceId: "setup" + suffix,
      promotionId: "promo" + suffix,
      sessionId: "session" + suffix,
    };
    let competing!: ReturnType<typeof authorizeBillingCommand>;
    const offer = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
      competing = authorizeBillingCommand({ actorUserId: user.id, workspaceId: organizationId,
        action: "CHECKOUT", priceId: data.annualPriceId });
      for (let i = 0; ; i++) {
        const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
        if (row.waiting) break;
        assert.ok(i < 100);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return tx.workspaceOffer.create({ data });
    });
    assert.equal(await competing, null);
    await assert.rejects(db.workspaceOffer.create({ data: { ...terms } }));
    const input = {
      actorUserId: user.id,
      action: "CHECKOUT" as const,
      workspaceId: organizationId,
      priceId: data.annualPriceId,
      offerId: offer.id,
    };
    assert.equal(await authorizeBillingCommand({ ...input, workspaceId: other.id }), null);
    assert.equal(await authorizeBillingCommand({ ...input, offerId: randomUUID() }), null);
    assert.equal(await authorizeBillingCommand({ ...input, offerId: undefined }), null);
    assert.ok(await authorizeBillingCommand(input));
    assert.equal(availableOffer(offer, terms.expiresAt), false);
    assert.equal(availableOffer(offer), true);
    await db.workspaceOffer.update({ where: { organizationId }, data: { expiresAt: new Date(0) } });
    assert.equal(await authorizeBillingCommand(input), null);
    assert.equal(await authorizeBillingCommand({ ...input, offerId: undefined }), null);
    await db.workspaceOffer.update({ where: { organizationId }, data: { sessionId: null } });
    assert.ok(await authorizeBillingCommand({ ...input, offerId: undefined }));
    await db.workspaceOffer.update({ where: { organizationId }, data: { expiresAt: offer.expiresAt, sessionId: offer.sessionId } });
    const checkout = offerCheckout(offer);
    assert.deepEqual(checkout.discounts, [{ promotion_code: data.promotionId }]);
    assert.ok(checkout.automatic_tax?.enabled && checkout.tax_id_collection?.enabled);
    assert.equal(checkout.customer, data.stripeCustomerId);
    const subId = "sub_" + suffix,
      metadata = { workspaceOffer: offer.id };
    const shared = { livemode: false, customer: data.stripeCustomerId };
    const session = {
      ...shared,
      metadata,
      id: data.sessionId,
      mode: "subscription",
      payment_status: "paid",
      status: "complete",
      invoice: suffix,
      subscription: subId,
      discounts: checkout.discounts,
    } as unknown as Stripe.Checkout.Session;
    const sub = {
      ...shared,
      metadata,
      id: subId,
      status: "active",
      created: Math.floor(Date.now() / 1000),
      items: {
        data: [
          {
            price: { id: data.annualPriceId },
            quantity: 1,
            current_period_end: Math.floor(Date.now() / 1000) + 3600,
          },
        ],
      },
    } as unknown as Stripe.Subscription;
    const invoice = {
      ...shared,
      id: suffix,
      currency: "eur",
      status: "paid",
      billing_reason: "subscription_create",
      parent: { subscription_details: { subscription: subId } },
      automatic_tax: { enabled: true, status: "complete" },
      total_excluding_tax: terms.firstYearCents,
      total: terms.firstYearCents,
      amount_paid: terms.firstYearCents,
      lines: {
        has_more: false,
        data: [data.setupPriceId, data.annualPriceId].map((price) => ({
          quantity: 1,
          pricing: { price_details: { price } },
        })),
      },
    } as unknown as Stripe.Invoice;
    assert.ok(matchesPaidOffer(offer, session, sub, invoice));
    assert.ok(!matchesPaidOffer({ ...offer, livemode: true }, session, sub, invoice));
    assert.ok(!matchesPaidOffer(offer, session, sub, { ...invoice, livemode: true }));
    assert.ok(!matchesPaidOffer(offer, session, { ...sub, livemode: true }, invoice));
    assert.ok(matchesPaidOffer({ ...offer, livemode: true }, { ...session, livemode: true },
      { ...sub, livemode: true }, { ...invoice, livemode: true }));
    process.env.DEEPGLOT_TEST_OFFERS = "false";
    assert.equal(await authorizeBillingCommand(input), null);
    process.env.DEEPGLOT_TEST_OFFERS = "true";
    assert.ok(!matchesPaidOffer(offer, session, sub, { ...invoice, status: "open" }));
    assert.ok(!matchesPaidOffer(offer, { ...session, discounts: [] }, sub, invoice));
    assert.ok(
      !matchesPaidOffer(offer, session, sub, { ...invoice, total_excluding_tax: terms.renewalCents }),
    );
    assert.ok(!matchesPaidOffer(offer, session, { ...sub, created: sub.created + 7200 }, invoice));
    t.mock.method(stripe.checkout.sessions, "retrieve", async () => session);
    const remote = t.mock.method(stripe.subscriptions, "retrieve", async () => sub);
    t.mock.method(stripe.invoices, "retrieve", async () => invoice);
    await redeemOffer({ ...session, payment_status: "unpaid" });
    session.payment_status = "unpaid";
    const { POST } = await import("@/app/api/webhooks/stripe/route");
    process.env.STRIPE_WEBHOOK_SECRET = randomUUID();
    const deliver = async (type: string, object: unknown) => {
      const body = JSON.stringify({ type, livemode: false, data: { object } });
      const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET! });
      return POST(new Request("https://example.invalid/api/webhooks/stripe", {
        method: "POST", headers: { "stripe-signature": signature }, body,
      }) as import("next/server").NextRequest);
    };
    sub.status = "incomplete";
    assert.equal((await deliver("checkout.session.async_payment_failed", session)).status, 500);
    assert.equal(await authorizeBillingCommand({ ...input, offerId: undefined }), null);
    sub.status = "incomplete_expired";
    assert.equal((await deliver("customer.subscription.updated", { ...sub, object: "subscription" })).status, 200);
    assert.ok(await authorizeBillingCommand({ ...input, offerId: undefined }));
    await db.workspaceOffer.update({ where: { organizationId }, data: { expiredAt: null } });
    sub.status = "active";
    session.payment_status = "paid";
    await closeFailedOffer(session);
    assert.equal(await authorizeBillingCommand({ ...input, offerId: undefined }), null);
    await redeemOffer({ ...session, livemode: true });
    await redeemOffer({ ...session, customer: randomUUID() });
    assert.equal((await get()).plan, "FREE");
    // A status notification during the initial Stripe read must invalidate
    // that snapshot, even before the subscription id is committed.
    remote.mock.mockImplementationOnce(async () => {
      const stale = structuredClone(sub);
      sub.status = "canceled";
      assert.equal(await syncOfferSubscription(subId, sub.customer), true);
      return stale;
    });
    await redeemOffer(session);
    assert.equal((await get()).plan, "FREE");
    assert.equal((await get()).initialWordsRemaining, null);
    sub.status = "active";
    await Promise.all([redeemOffer(session), redeemOffer(session)]);
    assert.equal(await authorizeBillingCommand(input), null);
    assert.equal((await get()).plan, "PRO");
    assert.equal(
      (await db.subscription.findUniqueOrThrow({ where: { organizationId: other.id } })).plan,
      "FREE",
    );
    const consume = (words: number, month = 202701) =>
      incrementUsageRecord({ organizationId, projectId: org.projects[0].id, month, words });
    await consume(base + 1);
    await redeemOffer(session);
    await syncOfferSubscription(subId);
    assert.equal((await get()).initialWordsRemaining, base - 1);
    assert.equal(getEffectiveWordsLimit(await get(), 202701), base * 2);
    assert.equal(getEffectiveWordsLimit(await get(), 202702), base * 2 - 1);
    process.env.DEEPGLOT_TEST_OFFERS = "false";
    sub.status = "past_due";
    await syncOfferSubscription(subId);
    assert.equal(getEffectiveWordsLimit(await get()), BILLING_PLANS.FREE.wordsLimit);
    sub.status = "active";
    await syncOfferSubscription(subId);
    let resume!: () => void;
    let observed!: () => void;
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const snapshot = new Promise<void>((resolve) => {
      observed = resolve;
    });
    remote.mock.mockImplementationOnce(async () => {
      const stale = structuredClone(sub);
      observed();
      await pending;
      return stale;
    });
    const slow = syncOfferSubscription(subId);
    await snapshot;
    sub.status = "past_due";
    await syncOfferSubscription(subId);
    resume();
    await slow;
    assert.equal((await get()).status, "PAST_DUE");
    sub.status = "active";
    process.env.STRIPE_PRICE_ADVANCED_YEARLY = "price_" + suffix;
    sub.items.data[0].price.id = process.env.STRIPE_PRICE_ADVANCED_YEARLY;
    sub.items.data[0].current_period_end += 365 * 86400;
    await syncOfferSubscription(subId);
    assert.equal((await get()).plan, "ADVANCED");
    assert.equal((await get()).initialWordsRemaining, base - 1);
    assert.equal(
      (await get()).stripeCurrentPeriodEnd?.getTime(),
      sub.items.data[0].current_period_end * 1000,
    );
    sub.items.data[0].price.id = data.annualPriceId;
    await syncOfferSubscription(subId);
    const results = await Promise.allSettled([consume(base * 2 - 1, 202702), consume(base * 2 - 1, 202702)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(results.some(r => r.status === "rejected" && r.reason instanceof OfferQuotaExceeded));
    assert.equal((await get()).initialWordsRemaining, 0);
    assert.equal(getEffectiveWordsLimit(await get(), 202703), base);
    await deleteProjectWithAiSpendGuard(org.projects[0].id, user.id);
    assert.equal(getEffectiveWordsLimit(await get(), 202702), base);
    sub.status = "canceled";
    await syncOfferSubscription(subId);
    await redeemOffer(session);
    assert.equal((await get()).plan, "FREE");
    assert.equal((await get()).initialWordsRemaining, null);
  } finally {
    await db.billingCommand.deleteMany({ where: { workspaceId: organizationId } });
    await db.organization.deleteMany({ where: { id: { in: [organizationId, other.id] } } });
    await db.user.delete({ where: { id: user.id } });
    await db.$disconnect();
  }
});

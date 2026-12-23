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
    const { expireOffer } = await import("@/lib/workspace-offer-sync");
    await expireOffer({ ...data, id: data.sessionId, customer: data.stripeCustomerId, livemode: false,
      status: "expired", payment_status: "unpaid", metadata: { workspaceOffer: offer.id } } as unknown as Stripe.Checkout.Session);
    const current = () => db.workspaceOffer.findUniqueOrThrow({ where: { organizationId } });
    assert.equal((await current()).expiredAt, null, "A short checkout expiry must not close the offer");
    assert.equal((await current()).sessionId, null);
    await db.workspaceOffer.update({ where: { organizationId }, data: { sessionId: data.sessionId } });
    const checkout = offerCheckout(offer, Math.floor(terms.expiresAt.getTime() / 1000));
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

test("thirty-day link, final window and deliberate replacement (real PostgreSQL, simulated Stripe)", async t => {
  const suffix = randomUUID();
  process.env.DEEPGLOT_TEST_OFFERS = "true";
  process.env.AUTH_URL = "http://localhost";
  process.env.STRIPE_SECRET_KEY = ["sk", "test", suffix].join("_");
  const { stripe } = await import("@/lib/stripe");
  const { reserveOffer } = await import("@/lib/offer-issuance");
  const { expireOffer, redeemOffer } = await import("@/lib/workspace-offer-sync");
  const { checkoutDeadline, resolveOfferSession, prepareFinalCheckout } = await import("@/lib/offer-session");
  const user = await db.user.create({ data: { email: suffix + "@example.invalid" } });
  const org = await db.organization.create({ data: {
    name: "Fixture", slug: suffix, members: { create: { userId: user.id, role: "OWNER" } },
    subscription: { create: { stripeCustomerId: "free_" + suffix, status: "ACTIVE" } },
    projects: { create: { name: "Example", domain: suffix + ".invalid" } },
  } });
  const organizationId = org.id;
  const hour = 3600_000;
  const terms = offerTerms.parse({ organizationId, plan: "PRO", extraWords: BILLING_PLANS.PRO.wordsLimit,
    firstYearCents: BILLING_PLANS.PRO.monthlyPriceCents, renewalCents: BILLING_PLANS.STARTER.monthlyPriceCents,
    expiresAt: new Date(Date.now() + 30 * 24 * hour) });
  const current = () => db.workspaceOffer.findUniqueOrThrow({ where: { organizationId } });
  const provision = (expiresAt: Date) => db.workspaceOffer.update({ where: { organizationId }, data: {
    expiresAt, stripeCustomerId: "cus_" + randomUUID(), setupPriceId: randomUUID(), annualPriceId: randomUUID(),
    promotionId: randomUUID(),
  } });
  const sessions = new Map<string, Stripe.Checkout.Session>();
  const attempts = new Map<string, Stripe.Checkout.Session>();
  let lostResponse = true;
  const busy = new Set<string>();
  t.mock.method(stripe.checkout.sessions, "create", async (params: Stripe.Checkout.SessionCreateParams, opts: Stripe.RequestOptions) => {
    const key = opts.idempotencyKey!;
    if (busy.has(key)) throw Object.assign(Error("busy"), { code: "idempotency_key_in_use" });
    if (attempts.has(key)) return attempts.get(key);
    assert.ok(![...sessions.values()].some(s => s.status === "open"));
    busy.add(key);
    await new Promise(resolve => setTimeout(resolve, 40));
    busy.delete(key);
    const id = randomUUID();
    const session = { ...params, id, status: "open", payment_status: "unpaid", livemode: false,
      url: "https://example.invalid/" + id } as unknown as Stripe.Checkout.Session;
    sessions.set(id, session);
    attempts.set(key, session);
    if (lostResponse) { lostResponse = false; throw Error("lost response"); }
    return session;
  });
  t.mock.method(stripe.checkout.sessions, "retrieve", async (id: string) => sessions.get(id));
  t.mock.method(stripe.checkout.sessions, "list", async function* () { yield* sessions.values(); });
  try {
    const start = Math.floor(Date.now() / 1000) * 1000;
    for (const hours of [24, 36, 48, 30 * 24]) {
      const end = new Date(start + hours * hour);
      const short = checkoutDeadline(end, start)! * 1000;
      assert.ok(short <= start + 23 * hour && short <= +end - 12 * hour);
      assert.equal(checkoutDeadline(end, +end - 12 * hour), +end / 1000);
    }
    await assert.rejects(reserveOffer(terms, false, undefined, user.id));
    const issued = await reserveOffer(terms, false);
    const offer = await provision(terms.expiresAt);
    const id = issued.id;
    const open = () => resolveOfferSession(id);
    const command = { actorUserId: user.id, workspaceId: organizationId, action: "CHECKOUT" as const,
      priceId: offer.annualPriceId!, offerId: id };
    assert.ok(await authorizeBillingCommand(command));
    await assert.rejects(open(), /lost response/);
    const [a, b] = await Promise.all([open(), open()]);
    assert.ok(a && a === b);
    assert.equal(sessions.size, 1);
    const first = sessions.get((await current()).sessionId!)!;
    assert.ok(first.expires_at * 1000 <= Date.now() + 24 * hour);
    assert.equal(await open(), a);
    await assert.rejects(reserveOffer(terms, false, id));
    first.status = "expired";
    const results = await Promise.all([open(), open(), open()]);
    assert.ok(results[0] && results[0] !== a && results.every(url => url === results[0]));
    assert.equal(sessions.size, 2);
    await expireOffer(first);
    const second = sessions.get((await current()).sessionId!)!;
    assert.notEqual(first.id, second.id);
    second.status = "complete";
    assert.equal(await open(), null);
    const past = new Date(Date.now() - hour);
    await db.workspaceOffer.update({ where: { organizationId }, data: { expiresAt: past } });
    await assert.rejects(reserveOffer(terms, false, id));
    assert.equal(await authorizeBillingCommand({ ...command, offerId: undefined }), null);
    second.status = "expired";
    await expireOffer(second);
    await assert.rejects(reserveOffer(terms, false));
    const replacement = await reserveOffer(terms, false, id);
    assert.notEqual(replacement.id, id);
    await assert.rejects(reserveOffer(terms, false, id));
    assert.equal(await open(), null);
    assert.equal(await authorizeBillingCommand(command), null);
    assert.equal(await db.auditEvent.count({ where: { organizationId, action: "offer.reissued" } }), 1);
    const end = new Date(Date.now() + 11 * hour);
    const last = await provision(end);
    process.env.DEEPGLOT_OFFER_WORKSPACE = randomUUID();
    await prepareFinalCheckout();
    assert.equal((await current()).sessionId, null);
    process.env.DEEPGLOT_OFFER_WORKSPACE = organizationId;
    await Promise.all([prepareFinalCheckout(), prepareFinalCheckout(), resolveOfferSession(last.id)]);
    const final = sessions.get((await current()).sessionId!)!;
    assert.equal(final.expires_at, Math.floor(+end / 1000));
    await expireOffer(second);
    await redeemOffer({ ...first, payment_status: "paid" });
    assert.equal((await current()).sessionId, final.id);
    assert.equal((await current()).redeemedAt, null);
    const realNow = Date.now;
    const clock = t.mock.method(Date, "now", () => +end - 60_000);
    assert.equal(checkoutDeadline(end), null);
    assert.equal(await resolveOfferSession(last.id), final.url);
    clock.mock.mockImplementation(() => +end + 1);
    assert.equal(await resolveOfferSession(last.id), null);
    clock.mock.mockImplementation(realNow);
    assert.equal(sessions.size, 3);
    const { reconcileEndedOffer } = await import("@/lib/offer-session");
    await db.workspaceOffer.update({ where: { organizationId }, data: { expiresAt: past } });
    final.expires_at = Math.floor(+past / 1000);
    final.status = "complete";
    await reconcileEndedOffer(organizationId);
    assert.equal((await current()).expiredAt, null);
    final.status = "expired";
    await reconcileEndedOffer(organizationId);
    assert.ok((await current()).expiredAt, "lost expiry webhook must not block replacement");
    await reserveOffer(terms, false, last.id);
    await provision(past);
    await db.workspaceOffer.update({ where: { organizationId }, data: {
      sessionId: "pending:" + Math.floor(+past / 1000) + ":" + randomUUID(),
    } });
    await reconcileEndedOffer(organizationId);
    assert.ok((await current()).expiredAt, "lost pending reservation must not block regular checkout");
    assert.ok(await authorizeBillingCommand({ ...command, offerId: undefined }));
    await assert.rejects(reserveOffer(terms, false, (await current()).id));
  } finally {
    delete process.env.DEEPGLOT_OFFER_WORKSPACE;
    await db.billingCommand.deleteMany({ where: { workspaceId: organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
    await db.user.delete({ where: { id: user.id } });
    await db.$disconnect();
  }
});

test("managed offer binds the independently confirmed sole owner and membership (PostgreSQL, mock Stripe)", async t => {
  const suffix = randomUUID();
  process.env.DEEPGLOT_TEST_OFFERS = "true";
  process.env.AUTH_URL = "http://localhost";
  process.env.STRIPE_SECRET_KEY = ["sk", "test", suffix].join("_");
  const { stripe } = await import("@/lib/stripe");
  const { reserveOffer } = await import("@/lib/offer-issuance");
  const { resolveOfferSession, prepareFinalCheckout } = await import("@/lib/offer-session");
  const person = () => db.user.create({ data: { email: randomUUID() + "@example.invalid" } });
  const owner = await person();
  const other = await person();
  const org = await db.organization.create({ data: {
    name: "Managed", slug: suffix, members: { create: { userId: owner.id, role: "OWNER" } },
    subscription: { create: { stripeCustomerId: "free_" + owner.id, status: "ACTIVE" } },
  }, include: { members: true } });
  const organizationId = org.id;
  const terms = offerTerms.parse({ organizationId, plan: "PRO", extraWords: BILLING_PLANS.PRO.wordsLimit,
    firstYearCents: BILLING_PLANS.PRO.monthlyPriceCents, renewalCents: BILLING_PLANS.STARTER.monthlyPriceCents,
    expiresAt: new Date(Date.now() + 30 * 86400_000) });
  const issue = (userId: string, previous?: string) => reserveOffer(terms, false, previous, userId);
  const where = { id: org.members[0].id };
  try {
    await assert.rejects(reserveOffer(terms, false));
    await assert.rejects(issue(other.id));
    await assert.rejects(issue(owner.email!));
    await assert.rejects(reserveOffer(terms, true, undefined, owner.id));
    const first = await issue(owner.id);
    assert.equal((await issue(owner.id)).id, first.id);
    await db.workspaceOffer.update({ where: { organizationId }, data: { expiresAt: new Date(0) } });
    await assert.rejects(issue(other.id, first.id));
    const next = await issue(owner.id, first.id);
    assert.notEqual(first.id, next.id);
    assert.equal(await resolveOfferSession(first.id, owner.id), null);
    const priceId = randomUUID();
    const offer = await db.workspaceOffer.update({ where: { organizationId }, data: {
      stripeCustomerId: "cus_" + suffix, annualPriceId: priceId, promotionId: randomUUID(), setupPriceId: randomUUID(),
      expiresAt: new Date(Date.now() + 3600_000), sessionId: randomUUID(),
    } });
    const command = (actorUserId: string) => authorizeBillingCommand({ actorUserId, workspaceId: organizationId,
      action: "CHECKOUT", priceId, offerId: offer.id });
    const open = (actor?: string) => resolveOfferSession(offer.id, actor);
    assert.ok(await command(owner.id));
    assert.equal(await command(other.id), null);
    const admin = await db.organizationMember.create({ data: { userId: other.id, organizationId, role: "ADMIN" } });
    assert.equal(await command(other.id), null);
    await db.organizationMember.update({ where: { id: admin.id }, data: { role: "OWNER" } });
    assert.equal(await command(other.id), null);
    const demote = () => db.organizationMember.update({ where, data: { role: "ADMIN" } });
    assert.equal(await command(owner.id), null, "changed workspace must be reassessed");
    await db.organizationMember.delete({ where: { id: admin.id } });
    const project = await db.project.create({ data: { organizationId, name: "Example", domain: suffix + ".invalid" } });
    assert.equal(await command(owner.id), null, "an offer for an empty workspace requires it to remain empty");
    assert.equal(await open(owner.id), null);
    await db.project.delete({ where: { id: project.id } });
    const url = "https://example.invalid/";
    const session = { ...offerCheckout(offer, Math.floor(+offer.expiresAt / 1000)), id: offer.sessionId,
      url, status: "open", livemode: false };
    let checkoutResult: unknown = session;
    const remote = t.mock.method(stripe.checkout.sessions, "retrieve", async () => checkoutResult);
    assert.equal(await open(other.id), null);
    assert.equal(await open(), null);
    assert.equal(remote.mock.callCount(), 0);
    assert.equal(await open(owner.id), url);
    remote.mock.mockImplementationOnce(async () => { await demote(); return session; });
    assert.equal(await open(owner.id), null);
    assert.equal(await command(owner.id), null);
    process.env.DEEPGLOT_OFFER_WORKSPACE = organizationId;
    await prepareFinalCheckout();
    assert.equal(remote.mock.callCount(), 2);
    // A previously opened external page cannot activate after a role
    // change. Roll back the claim and let the delivery be retried.
    const { redeemOffer } = await import("@/lib/workspace-offer-sync");
    const shared = { livemode: false, customer: offer.stripeCustomerId, metadata: session.metadata };
    const paid = { ...session, payment_status: "paid", status: "complete", subscription: randomUUID(),
      invoice: randomUUID() } as unknown as Stripe.Checkout.Session;
    checkoutResult = paid;
    t.mock.method(stripe.subscriptions, "retrieve", async () => ({ ...shared,
      id: paid.subscription, status: "active", created: Math.floor(Date.now() / 1000),
      items: { data: [{ price: { id: priceId }, quantity: 1, current_period_end: Math.floor(Date.now() / 1000) + 3600 }] },
    }));
    t.mock.method(stripe.invoices, "retrieve", async () => ({ ...shared, id: paid.invoice, currency: "eur",
      status: "paid", billing_reason: "subscription_create", parent: { subscription_details: { subscription: paid.subscription } },
      automatic_tax: { enabled: true, status: "complete" }, total_excluding_tax: terms.firstYearCents,
      total: terms.firstYearCents, amount_paid: terms.firstYearCents, lines: { has_more: false,
        data: [priceId, offer.setupPriceId].map(price => ({ quantity: 1, pricing: { price_details: { price } } })) },
    }));
    await assert.rejects(redeemOffer(paid), /recipient changed/);
    assert.equal((await db.workspaceOffer.findUniqueOrThrow({ where: { organizationId } })).redeemedAt, null);
    assert.equal((await db.subscription.findUniqueOrThrow({ where: { organizationId } })).initialWordsRemaining, null);
    await db.organizationMember.delete({ where });
    await db.organizationMember.create({ data: { userId: owner.id, organizationId, role: "OWNER" } });
    assert.equal(await command(owner.id), null);
    assert.equal(await open(owner.id), null);
    const { POST } = await import("@/app/api/webhooks/stripe/route");
    process.env.STRIPE_WEBHOOK_SECRET = randomUUID();
    const body = JSON.stringify({ type: "checkout.session.completed", livemode: false, data: { object: paid } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const response = await POST(new Request("https://example.invalid/", {
      method: "POST", headers: { "stripe-signature": signature }, body,
    }) as import("next/server").NextRequest);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "paid_offer_review_required" });
    assert.equal(await db.project.count({ where: { organizationId } }), 0);
  } finally {
    delete process.env.DEEPGLOT_OFFER_WORKSPACE;
    await db.billingCommand.deleteMany({ where: { workspaceId: organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
    await db.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
    await db.$disconnect();
  }
});

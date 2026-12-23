// Operator only. Read private terms from stdin and write the link and code only to a new private file.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { db } from "@/lib/db";
import { stripe } from "@/lib/stripe";
import { BILLING_PLANS } from "@/lib/billing-plans";
import { getAppBaseUrl, isRealStripeCustomerId } from "@/lib/billing";
import { offerCheckout, offerTerms, offerEnabledFor, offerMode } from "@/lib/workspace-offer";

async function create() {
  const destination = process.argv[2];
  const mode = offerMode();
  const livemode = mode === "live";
  const base = new URL(getAppBaseUrl());
  if (
    !destination ||
    existsSync(destination) ||
    !mode ||
    (livemode ? process.argv[3] !== "--confirm-live-offer" : !["localhost", "127.0.0.1"].includes(base.hostname))
  )
    throw Error();
  const { footer, ...input } = JSON.parse(readFileSync(0, "utf8"));
  const terms = offerTerms.parse(input);
  if (!offerEnabledFor({ organizationId: terms.organizationId, livemode })) throw Error();
  const validity = terms.expiresAt.getTime() - Date.now();
  // One hosted session, no parallel replacements. Leave room for Stripe provisioning.
  if (
    validity < 35 * 60_000 ||
    validity > 86_400_000 ||
    typeof footer !== "string" ||
    !footer.includes("Deepglot") ||
    !footer.includes("ATU") ||
    !footer.includes("FN ")
  )
    throw Error();
  const settings = await stripe.tax.settings.retrieve();
  const registrations = await stripe.tax.registrations.list({ status: "active", limit: 100 });
  if (
    settings.livemode !== livemode ||
    settings.status !== "active" ||
    !registrations.data.some((r) => r.livemode === livemode && r.country === "AT")
  )
    throw Error();

  const offer = await db.$transaction(async (tx) => {
    const { organizationId } = terms;
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
    const local = await tx.subscription.findUniqueOrThrow({ where: { organizationId } });
    const workspace = await tx.organization.findUniqueOrThrow({
      where: { id: organizationId },
      include: {
        projects: { select: { domain: true } },
        members: { include: { user: { select: { email: true } } } },
      },
    });
    if (
      !workspace.projects.length || !workspace.members.length ||
      !workspace.members.some((m) => m.role === "OWNER") ||
      !workspace.projects.every((p) => p.domain.endsWith(".invalid") === !livemode) ||
      !workspace.members.every((m) => !!m.user.email && m.user.email.endsWith(".invalid") === !livemode)
    )
      throw Error();
    if (
      local.plan !== "FREE" ||
      local.stripeSubscriptionId ||
      isRealStripeCustomerId(local.stripeCustomerId) ||
      (await tx.billingCommand.findFirst({ where: { workspaceId: organizationId, action: "CHECKOUT" } }))
    )
      throw Error();
    const existing = await tx.workspaceOffer.findUnique({ where: { organizationId } });
    if (!existing) return tx.workspaceOffer.create({ data: { ...terms, livemode } });
    if (
      existing.livemode !== livemode ||
      existing.redeemedAt ||
      existing.expiredAt ||
      existing.plan !== terms.plan ||
      existing.firstYearCents !== terms.firstYearCents ||
      existing.renewalCents !== terms.renewalCents ||
      existing.extraWords !== terms.extraWords ||
      +existing.expiresAt !== +terms.expiresAt
    )
      throw Error();
    return existing;
  });
  // The validity window is shorter than Stripe's idempotency retention.
  // Resume a partially provisioned offer with the same keys and parameters.
  const key = (step: string) => ({ idempotencyKey: offer.id + "-" + step });
  const metadata = { workspaceOffer: offer.id };
  const clock = livemode ? undefined : await stripe.testHelpers.testClocks.create(
    {
      frozen_time: Math.floor(offer.createdAt.getTime() / 1000),
      name: "Deepglot subscription acceptance",
    },
    key("clock"),
  );
  const customer = await stripe.customers.create(
    {
      metadata,
      test_clock: clock?.id,
      preferred_locales: ["de"],
      invoice_settings: { footer },
    },
    key("customer"),
  );
  if (!isRealStripeCustomerId(customer.id) || customer.livemode !== livemode) throw Error();
  const plan = BILLING_PLANS[terms.plan];
  const product = (name: string, step: string) =>
    stripe.products.create({ name, metadata, tax_code: "txcd_10103001" }, key(step));
  const annual = await product(`Deepglot ${plan.name} – Website-Übersetzung (Jahresabo)`, "annual");
  const setup = await product("Deepglot – Einrichtung und Erstübersetzung", "setup");
  const common = { currency: "eur", tax_behavior: "exclusive" as const, metadata };
  const annualPrice = await stripe.prices.create(
    { ...common, product: annual.id, unit_amount: plan.yearlyPriceCents!, recurring: { interval: "year" } },
    key("annual-price"),
  );
  const setupPrice = await stripe.prices.create(
    { ...common, product: setup.id, unit_amount: terms.firstYearCents - terms.renewalCents },
    key("setup-price"),
  );
  const coupon = await stripe.coupons.create(
    {
      metadata,
      duration: "forever",
      currency: "eur",
      applies_to: { products: [annual.id] },
      amount_off: plan.yearlyPriceCents! - terms.renewalCents,
      max_redemptions: 1,
    },
    key("coupon"),
  );
  const promo = await stripe.promotionCodes.create(
    {
      metadata,
      promotion: { type: "coupon", coupon: coupon.id },
      customer: customer.id,
      max_redemptions: 1,
      expires_at: Math.floor(offer.expiresAt.getTime() / 1000),
    },
    key("promotion"),
  );
  const where = { id: offer.id };
  const ready = await db.workspaceOffer.update({
    where,
    data: {
      stripeCustomerId: customer.id,
      annualPriceId: annualPrice.id,
      setupPriceId: setupPrice.id,
      promotionId: promo.id,
    },
  });
  const session = await stripe.checkout.sessions.create(offerCheckout(ready), { idempotencyKey: offer.id });
  if (session.livemode !== livemode || !session.url) throw Error();
  await db.workspaceOffer.update({ where, data: { sessionId: session.id } });
  const url = new URL("/api/billing/offer", base);
  url.searchParams.set("id", offer.id);
  writeFileSync(destination, JSON.stringify({ url, code: promo.code }), { mode: 0o600, flag: "wx" });
}

create()
  .catch(() => {
    console.error("Offer creation failed");
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());

import { z } from "zod";
import type { WorkspaceOffer } from "@prisma/client";
import type Stripe from "stripe";
import { BILLING_PLANS } from "./billing-plans";
import { resolveDatabaseUrl } from "./database-url";
import { getCheckoutSuccessUrl } from "./billing";

export function testOffersEnabled(env: Record<string, string | undefined> = process.env) {
  if (
    env.DEEPGLOT_TEST_OFFERS !== "true" ||
    !!env.DEEPGLOT_LIVE_OFFERS ||
    env.VERCEL_ENV === "production" ||
    !/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY ?? "")
  )
    return false;
  try {
    const db = new URL(resolveDatabaseUrl(env) ?? "");
    return (
      ["postgres:", "postgresql:"].includes(db.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(db.hostname) &&
      [...db.searchParams].every(
        ([key, value]) => key === "sslmode" || (key === "host" && value.startsWith("/")),
      )
    );
  } catch {
    return false;
  }
}

type OfferEnv = Record<string, string | undefined>;
// Existing checkout sessions and subscriptions must keep reconciling even
// when issuance stops or another workspace is selected.
export function reconciliationMode(env: OfferEnv = process.env): "live" | "test" | null {
  if (testOffersEnabled({ ...env, DEEPGLOT_TEST_OFFERS: "true" })) return "test";
  if (
    env.VERCEL_ENV !== "production" ||
    !/^(sk|rk)_live_.+$/.test(env.STRIPE_SECRET_KEY ?? "") ||
    !/^whsec_.+$/.test(env.STRIPE_WEBHOOK_SECRET ?? "") ||
    !/^https:\/\/(www\.)?deepglot\.ai\/?$/.test(env.AUTH_URL ?? "")
  ) return null;
  try {
    const db = new URL(env.DEEPGLOT_DATABASE_URL ?? "");
    if (!["postgresql:", "postgres:"].includes(db.protocol) ||
        db.hostname !== env.DEEPGLOT_OFFER_DB_HOST || !db.hostname.endsWith(".neon.tech") ||
        [...db.searchParams.getAll("schema")].some(value => value !== "public") ||
        [...db.searchParams.keys()].some(k => !["schema", "sslmode", "channel_binding", "pgbouncer", "connect_timeout", "pool_timeout", "connection_limit"].includes(k)))
      return null;
    return "live";
  } catch {
    return null;
  }
}

export function offerMode(env: OfferEnv = process.env): "live" | "test" | null {
  if (testOffersEnabled(env)) return "test";
  if (env.DEEPGLOT_LIVE_OFFERS !== "enabled" || env.DEEPGLOT_TEST_OFFERS ||
      !env.DEEPGLOT_OFFER_WORKSPACE?.trim()) return null;
  return reconciliationMode(env) === "live" ? "live" : null;
}

export function offerEnabledFor(offer: Pick<WorkspaceOffer, "organizationId" | "livemode">, env: OfferEnv = process.env) {
  const mode = offerMode(env);
  return offer.livemode
    ? mode === "live" && env.DEEPGLOT_OFFER_WORKSPACE === offer.organizationId
    : mode === "test";
}

export const offerTerms = z
  .object({
    organizationId: z.string().min(1),
    plan: z.enum(["STARTER", "BUSINESS", "PRO", "ADVANCED", "EXTENDED"]),
    firstYearCents: z.number().int().positive(),
    renewalCents: z.number().int().positive(),
    extraWords: z.number().int().positive().max(1_000_000_000),
    expiresAt: z.coerce.date(),
  })
  .strict()
  .refine(
    (t) => t.firstYearCents > t.renewalCents && t.firstYearCents < BILLING_PLANS[t.plan].yearlyPriceCents!,
  );

export function availableOffer(offer: WorkspaceOffer, now = new Date()) {
  return !!offer.promotionId && !!offer.annualPriceId && !!offer.setupPriceId && !!offer.stripeCustomerId && !offer.redeemedAt && !offer.expiredAt && offer.expiresAt > now;
}

export function offerCheckout(offer: WorkspaceOffer, deadline: number): Stripe.Checkout.SessionCreateParams {
  const { stripeCustomerId, annualPriceId, setupPriceId, promotionId } = offer;
  if (!stripeCustomerId || !annualPriceId || !setupPriceId || !promotionId) throw Error("Incomplete offer");
  const metadata = { workspaceOffer: offer.id };
  const amount = (cents: number) =>
    new Intl.NumberFormat("de-AT", { style: "currency", currency: "EUR" }).format(cents / 100);
  return {
    customer: stripeCustomerId,
    mode: "subscription",
    locale: "de",
    metadata,
    subscription_data: { metadata },
    expires_at: deadline,
    line_items: [
      { price: annualPriceId, quantity: 1 },
      { price: setupPriceId, quantity: 1 },
    ],
    discounts: [{ promotion_code: promotionId }],
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    customer_update: { address: "auto", name: "auto" },
    tax_id_collection: { enabled: true },
    custom_text: {
      submit: {
        message: `Erstes Jahr inkl. Einrichtung: ${amount(offer.firstYearCents)} netto. Automatische Verlängerung ab dem zweiten Jahr: ${amount(offer.renewalCents)} netto pro Jahr. Jeweils zuzüglich USt.`,
      },
    },
    success_url: getCheckoutSuccessUrl(offer.organizationId),
  };
}

export function matchesPaidOffer(
  offer: WorkspaceOffer,
  session: Stripe.Checkout.Session,
  sub: Stripe.Subscription,
  invoice: Stripe.Invoice,
) {
  const item = sub.items.data[0];
  return (
    session.livemode === offer.livemode &&
    sub.livemode === offer.livemode &&
    invoice.livemode === offer.livemode &&
    session.id === offer.sessionId &&
    session.metadata?.workspaceOffer === offer.id &&
    session.status === "complete" &&
    session.mode === "subscription" &&
    session.payment_status === "paid" &&
    session.customer === offer.stripeCustomerId &&
    sub.customer === session.customer &&
    sub.id === session.subscription &&
    sub.metadata.workspaceOffer === offer.id &&
    sub.status === "active" &&
    sub.created * 1000 <= offer.expiresAt.getTime() &&
    sub.items.data.length === 1 &&
    item.price.id === offer.annualPriceId &&
    item.quantity === 1 &&
    session.discounts?.length === 1 &&
    session.discounts[0].promotion_code === offer.promotionId &&
    invoice.id === session.invoice &&
    invoice.customer === session.customer &&
    invoice.parent?.subscription_details?.subscription === sub.id &&
    invoice.status === "paid" &&
    invoice.currency === "eur" &&
    invoice.billing_reason === "subscription_create" &&
    invoice.automatic_tax.enabled &&
    invoice.automatic_tax.status === "complete" &&
    invoice.total_excluding_tax === offer.firstYearCents &&
    invoice.amount_paid === invoice.total &&
    invoice.lines.data.length === 2 &&
    !invoice.lines.has_more &&
    [offer.annualPriceId, offer.setupPriceId].every((id) =>
      invoice.lines.data.some((line) => line.pricing?.price_details?.price === id && line.quantity === 1),
    )
  );
}

import { createHash } from "node:crypto";
import { BILLING_PLAN_KEYS, BILLING_PLANS } from "./billing-plans";
import { CANONICAL_APP_HOST } from "./canonical-host";
import { PRICE_INTERVAL, REQUIRED_STRIPE_WEBHOOK_EVENTS, stripeWebhookUrl } from "./stripe-acceptance";

// Independently verified operator account. Never derive this from the runtime credential.
const expectedAccount: string = "6d87ab4575c33171d4505098bb7d14fd90cc655cd8324ee6c051d374a607ed39";
const origin = "https://" + CANONICAL_APP_HOST;
const wwwOrigin = "https://www." + CANONICAL_APP_HOST;
const destination = stripeWebhookUrl(origin);
const liveKey = /^(?:sk|rk)_live_\S+$/;

type Env = Record<string, string | undefined>;
export type Reader = {
  account(): Promise<{ id: string }>;
  price(id: string): Promise<{ id: string; livemode: boolean; active: boolean;
    metadata: Record<string, string>;
    recurring: { interval: string; interval_count: number } | null }>;
  destinations(): Promise<{ has_more: boolean; data: {
    url: string; livemode: boolean; status: string; enabled_events: string[];
  }[] }>;
};

export function fingerprint(value: string) {
  return createHash("sha256").update("deepglot-billing-check:v1:account:" + value).digest("hex");
}

// Only the approved main merge may select one regular quarter-hour slot.
// The absolute sunset also prevents later builds from rearming the check.
export const sunset = Date.parse("2026-12-24T00:00:00Z");
export function checkWindow(env: Env, bearer: string | null, now: number) {
  if (now >= sunset || env.NODE_ENV !== "production" || env.VERCEL_ENV !== "production" ||
      env.VERCEL_GIT_COMMIT_REF !== "main" || !env.CRON_SECRET?.trim() ||
      bearer !== "Bearer " + env.CRON_SECRET.trim() ||
      ![origin, origin + "/", wwwOrigin, wwwOrigin + "/"].includes(env.AUTH_URL ?? "")) return false;
  const [title, ...body] = (env.VERCEL_GIT_COMMIT_MESSAGE ?? "").split(/\r?\n/);
  if (body.some(line => line.includes("Abrechnungsprüfung im Betriebsfenster"))) return false;
  const slot = /^Abrechnungsprüfung im Betriebsfenster (2026-12-23T(?:[01]\d|2[0-3]):(?:00|15|30|45)Z) \(#[1-9]\d*\)$/u
    .exec(title)?.[1];
  if (!slot) return false;
  const start = Date.parse(slot);
  return now >= start && now < start + 5 * 60_000;
}

type PriceSpec = { plan: string; interval: "month" | "year" };

function configuredPrices(env: Env) {
  const required = new Map<string, PriceSpec>();
  for (const key of BILLING_PLAN_KEYS) {
    const { monthly, yearly } = BILLING_PLANS[key].stripePriceIdEnvKeys;
    if (!monthly && !yearly) continue;
    if (!monthly || !yearly || monthly === yearly || required.has(monthly) || required.has(yearly)) return null;
    required.set(monthly, { plan: key, interval: "month" });
    required.set(yearly, { plan: key, interval: "year" });
  }
  const spec = Object.entries(PRICE_INTERVAL);
  if (spec.length !== required.size || spec.some(([key, period]) => required.get(key)?.interval !== period)) return null;
  // Unknown settings cannot be verified against a Deepglot interval.
  // Never look up arbitrary additional products or scan the catalogue.
  if (!required.size || Object.keys(env).some(k => k.startsWith("STRIPE_PRICE_") && !required.has(k))) return null;
  const ids = new Map<string, PriceSpec>();
  for (const [key, spec] of required) {
    const id = env[key];
    if (!id) continue;
    if (!/^price_[A-Za-z0-9]+$/.test(id) || ids.has(id)) return null;
    ids.set(id, spec);
  }
  return { ids, complete: ids.size === required.size };
}

async function checkPrices(ids: Map<string, PriceSpec>, reader: Reader) {
  if (!ids.size) return { prices: false, mapped: false };
  const checks = await Promise.all([...ids].map(async ([id, { plan, interval }]) => {
    try {
      const row = await reader.price(id);
      const active = row.id === id && row.livemode === true && row.active === true;
      const aligned = row.recurring?.interval === interval && row.recurring.interval_count === 1 &&
        row.metadata?.deepglot_plan_key === plan && row.metadata?.deepglot_interval === interval + "ly";
      return { active, aligned };
    } catch {
      return { active: false, aligned: false };
    }
  }));
  return {
    prices: checks.every(row => row.active),
    mapped: checks.every(row => row.active && row.aligned),
  };
}

const fields = ["account", "live", "publicLive", "prices", "mapped", "configured", "secret", "receiver", "events"] as const;
type Result = Record<typeof fields[number], boolean>;

export async function checkBilling(env: Env, reader: Reader | undefined, expected = expectedAccount): Promise<Result> {
  const configured = configuredPrices(env);
  const result: Result = {
    configured: configured?.complete === true,
    account: false, live: false, prices: false, mapped: false, receiver: false, events: false,
    publicLive: /^pk_live_\S+$/.test(env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? ""),
    secret: /^whsec_\S+$/.test(env.STRIPE_WEBHOOK_SECRET ?? ""),
  };
  if (!expected || !reader || !liveKey.test(env.STRIPE_SECRET_KEY ?? "")) return result;
  try {
    const account = await reader.account();
    result.live = !!account.id;
    result.account = result.live && fingerprint(account.id) === expected;
    if (!result.account) return result;
    if (configured) Object.assign(result, await checkPrices(configured.ids, reader));
    const list = await reader.destinations();
    if (list.has_more !== false) return result;
    const matches = list.data.filter(endpoint => endpoint.status === "enabled" && endpoint.livemode === true &&
      endpoint.url === destination);
    result.receiver = matches.length === 1;
    if (result.receiver) {
      const events = matches[0].enabled_events;
      result.events = events.length === REQUIRED_STRIPE_WEBHOOK_EVENTS.length &&
        REQUIRED_STRIPE_WEBHOOK_EVENTS.every(type => events.includes(type));
    }
  } catch {
    // All unconfirmed predicates remain false. Never propagate SDK errors.
  }
  return result;
}

// One fixed token per boolean permits count-only queries without reading
// individual log records. No interpolation of provider data or errors.
export async function publishCheck(run: () => Promise<Result>, write: (line: string) => void) {
  let line = "dgprobecompletenein";
  try {
    const result = await run();
    if (fields.every(key => typeof result[key] === "boolean")) {
      line = fields.map(key => "dgprobe" + key.toLowerCase() + (result[key] ? "ja" : "nein")).join(" ") +
        " dgprobecompleteja";
    }
  } catch {
    // An incomplete run is never a successful check.
  }
  write(line);
}

export async function runBillingCheck() {
  if (!expectedAccount) return;
  await publishCheck(async () => {
    const env = process.env;
    const key = env.STRIPE_SECRET_KEY;
    if (!key || !liveKey.test(key)) return checkBilling(env, undefined);
    const Stripe = (await import("stripe")).default;
    const stripe = new Stripe(key, {
      apiVersion: "2026-02-25.clover", maxNetworkRetries: 0, timeout: 3000, telemetry: false,
    });
    return checkBilling(env, {
      account: () => stripe.accounts.retrieve(),
      price: id => stripe.prices.retrieve(id),
      destinations: () => stripe.webhookEndpoints.list({ limit: 100 }),
    });
  }, line => console.info(line));
}

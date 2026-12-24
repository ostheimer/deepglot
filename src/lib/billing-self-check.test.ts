import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BILLING_PLAN_KEYS, BILLING_PLANS } from "./billing-plans";
import { CANONICAL_APP_HOST } from "./canonical-host";
import { REQUIRED_STRIPE_WEBHOOK_EVENTS, stripeWebhookUrl } from "./stripe-acceptance";
import {
  checkBilling, checkWindow, publishCheck, fingerprint, type Reader,
} from "./billing-self-check";

const make = () => {
  const account = randomUUID();
  const origin = "https://" + CANONICAL_APP_HOST;
  const destination = stripeWebhookUrl(origin);
  const secret = randomUUID();
  const expected = fingerprint(account);
  const env: Record<string, string> = {
    NODE_ENV: "production", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main",
    VERCEL_GIT_COMMIT_MESSAGE: "Abrechnungsprüfung im Betriebsfenster 2026-12-24T19:00Z (#474)",
    AUTH_URL: origin, CRON_SECRET: secret,
    STRIPE_SECRET_KEY: ["rk", "live", randomUUID().replaceAll("-", "")].join("_"),
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: ["pk", "live", randomUUID()].join("_"),
    STRIPE_WEBHOOK_SECRET: ["whsec", randomUUID()].join("_"),
  };
  const periods = new Map<string, string>();
  const plans = new Map<string, string>();
  for (const plan of BILLING_PLAN_KEYS) {
    for (const interval of ["monthly", "yearly"] as const) {
      const key = BILLING_PLANS[plan].stripePriceIdEnvKeys[interval];
      if (!key) continue;
      const id = ["price", randomUUID().replaceAll("-", "")].join("_");
      env[key] = id;
      plans.set(id, plan);
      periods.set(id, interval === "monthly" ? "month" : "year");
    }
  }
  const endpoint = { url: destination, status: "enabled", livemode: true, enabled_events: [...REQUIRED_STRIPE_WEBHOOK_EVENTS] };
  const reader: Reader = {
    account: async () => ({ id: account }),
    price: async id => ({
      id, active: true, livemode: true, recurring: { interval: periods.get(id)!, interval_count: 1 },
      metadata: { deepglot_plan_key: plans.get(id)!, deepglot_interval: periods.get(id) + "ly" },
    }),
    destinations: async () => ({ has_more: false, data: [endpoint] }),
  };
  return { env, reader, expected, endpoint, secret, periods };
};

test("only the approved production cron slot can run, never an app session or a legacy transport", () => {
  const { env, secret } = make();
  const now = Date.parse("2026-12-24T19:00Z");
  const bearer = "Bearer " + secret;
  assert.ok(checkWindow(env, bearer, now));
  const title = env.VERCEL_GIT_COMMIT_MESSAGE;
  for (const suffix of ["\n\nBeschreibung", "\r\n\r\nBeschreibung"]) {
    assert.ok(checkWindow({ ...env, VERCEL_GIT_COMMIT_MESSAGE: title + suffix }, bearer, now));
  }
  for (const message of [title + " Entwurf", "Revert " + title, "\n" + title, title + "\n\n" + title,
      title.replace("19:00", "18:59"), title.replace("24T", "25T"), title.split(" (#")[0],
      title.replace(/#\d+/, "#471")]) {
    assert.equal(checkWindow({ ...env, VERCEL_GIT_COMMIT_MESSAGE: message }, bearer, now), false);
  }
  for (const time of [now - 1, now + 5 * 60_000, now + 86400_000]) {
    assert.equal(checkWindow(env, bearer, time), false);
  }
  for (const header of [null, "", secret, "Bearer " + randomUUID()]) {
    assert.equal(checkWindow(env, header, now), false);
  }
  for (const key of ["VERCEL_ENV", "NODE_ENV", "VERCEL_GIT_COMMIT_REF", "VERCEL_GIT_COMMIT_MESSAGE", "AUTH_URL", "CRON_SECRET"]) {
    assert.equal(checkWindow({ ...env, [key]: "" }, bearer, now), false);
  }
  assert.equal(checkWindow({ ...env, AUTH_URL: env.AUTH_URL + ".invalid" }, bearer, now), false);
  assert.equal(checkWindow({ ...env, VERCEL_ENV: "preview" }, bearer, now), false);
});

test("complete positive evidence requires every configured month and year on the independently pinned account", async () => {
  const { env, reader, expected, periods } = make();
  const seen: string[] = [];
  const ok = await checkBilling(env, { ...reader, price: id => { seen.push(id); return reader.price(id); } }, expected);
  assert.ok(ok.present && ok.liveFormat && !ok.testFormat && !ok.edgeSpace && !ok.testPrefix);
  assert.ok(ok.tried && ok.answered && ok.read && ok.account && ok.live && ok.publicLive);
  assert.ok(ok.priceTried && ok.priceRead && ok.prices && ok.mapped && ok.configured);
  assert.ok(ok.secret && ok.receiver && ok.events && !ok.denied && !ok.auth && !ok.timeout);
  assert.equal(seen.length, periods.size);
  assert.deepEqual(new Set(seen), new Set(periods.keys()));
  const key = BILLING_PLANS.PRO.stripePriceIdEnvKeys.yearly!;
  const other = BILLING_PLANS.BUSINESS.stripePriceIdEnvKeys.yearly!;
  const swapped = await checkBilling({ ...env, [key]: env[other], [other]: env[key] }, reader, expected);
  assert.ok(swapped.prices && !swapped.mapped);
  const partial = { ...env };
  delete partial[key];
  const missing = await checkBilling(partial, reader, expected);
  assert.ok(missing.prices && !missing.configured);
  for (const key of Object.keys(partial)) if (key.startsWith("STRIPE_PRICE_")) delete partial[key];
  const empty = await checkBilling(partial, reader, expected);
  assert.ok(!empty.prices && !empty.configured);
  for (const change of [{ [key]: env[BILLING_PLANS.PRO.stripePriceIdEnvKeys.monthly!] },
    { [key]: "../" }, { STRIPE_PRICE_UNKNOWN: randomUUID() }]) {
    const rejected = await checkBilling({ ...env, ...change }, reader, expected);
    assert.ok(!rejected.prices && !rejected.configured);
  }
  const inactive = await checkBilling(env, {
    ...reader, price: async id => ({ ...await reader.price(id), active: false }),
  }, expected);
  assert.ok(inactive.priceRead && !inactive.prices && inactive.mapped);
  for (const change of [{ id: randomUUID() }, { livemode: false }]) {
    const price = async (id: string) => ({ ...await reader.price(id), ...change });
    const check = await checkBilling(env, { ...reader, price }, expected);
    assert.ok(!check.prices && !check.mapped);
  }
  for (const change of [{ metadata: {} }, { recurring: null },
    { recurring: { interval: "year", interval_count: 1 } }, { recurring: { interval: "month", interval_count: 2 } }]) {
    const price = async (id: string) => ({ ...await reader.price(id), ...change });
    const check = await checkBilling(env, { ...reader, price }, expected);
    assert.ok(check.prices && !check.mapped);
  }
});

test("wrong account stops lookups, test credentials stop all network access", async () => {
  const { env, reader, expected } = make();
  let calls = 0;
  const fail = async () => { calls++; throw Error(randomUUID()); };
  const none = { account: fail, destinations: fail, price: fail };
  const blocked = await checkBilling({ ...env, STRIPE_SECRET_KEY: ["sk", "test", randomUUID()].join("_") }, none, expected);
  assert.ok(!blocked.live && !blocked.account && !blocked.prices);
  const missing = await checkBilling({ ...env, STRIPE_SECRET_KEY: undefined }, undefined, expected);
  assert.ok(!missing.live && !missing.account && !missing.prices && missing.secret && missing.configured);
  const unapproved = await checkBilling(env, none, "");
  assert.ok(!unapproved.account && !unapproved.live);
  const mismatch = await checkBilling(env, { ...none, account: async () => ({ id: randomUUID() }) }, expected);
  assert.ok(mismatch.read && mismatch.answered && !mismatch.priceTried);
  assert.ok(!mismatch.account && !mismatch.prices && !mismatch.receiver && !mismatch.events);
  assert.equal(calls, 0);
  const absent = await checkBilling({ ...env, STRIPE_WEBHOOK_SECRET: "", NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "" }, reader, expected);
  assert.ok(!absent.secret && !absent.publicLive && absent.prices);
});

test("target must be unambiguous and active, events must match exactly", async () => {
  const { env, reader, expected, endpoint } = make();
  for (const list of [{ has_more: true, data: [endpoint] }, { has_more: false, data: [] },
    { has_more: false, data: [endpoint, endpoint] }, ...[{ url: randomUUID() }, { livemode: false }, { status: "disabled" }]
      .map(change => ({ has_more: false, data: [{ ...endpoint, ...change }] }))]) {
    const result = await checkBilling(env, { ...reader, destinations: async () => list }, expected);
    assert.ok(!result.receiver && !result.events);
  }
  for (const enabled_events of [endpoint.enabled_events.slice(1), ["*"], [...endpoint.enabled_events, randomUUID()]]) {
    const destinations = async () => ({ has_more: false, data: [{ ...endpoint, enabled_events }] });
    const check = await checkBilling(env, { ...reader, destinations }, expected);
    assert.ok(check.receiver && !check.events);
  }
});

test("even failures can only produce a fixed complete boolean report, never a remote error", async () => {
  const { env, reader, expected } = make();
  const fail = async () => { throw Error(JSON.stringify(env)); };
  const result = await checkBilling(env, { ...reader, price: fail, destinations: fail }, expected);
  assert.ok(!result.prices && !result.receiver && !result.events);
  const reports: string[] = [];
  await publishCheck(async () => ({ ...result, debug: env }), line => reports.push(line));
  await publishCheck(fail, line => reports.push(line));
  await publishCheck(async () => ({ ...result, secret: undefined! }), line => reports.push(line));
  assert.equal(reports.length, 3);
  assert.equal(reports[0], Object.entries(result).map(([field, value]) =>
    "dgprobe" + field.toLowerCase() + (value ? "ja" : "nein")).join(" ") + " dgprobecompleteja");
  assert.ok(reports[0].length < 1000);
  assert.equal(reports[1], "dgprobecompletenein");
  assert.equal(reports[2], "dgprobecompletenein");
});

test("never normalize rejected credentials or send them to a reader", async () => {
  const { env, expected } = make();
  const live = env.STRIPE_SECRET_KEY;
  const sandbox = live.replace("live", "test");
  let calls = 0;
  const fail = async () => { calls++; throw Error(); };
  for (const key of ["", " ", sandbox, sandbox + "\n", " " + sandbox, "\t" + live, live + "\r\n",
    live + "\n", live + "\r", live + " ", live + "\u00a0", live + "?", live + "\u0000",
    live + " x", live.toUpperCase(), "x" + live, live.slice(0, live.lastIndexOf("_") + 1)]) {
    const check = await checkBilling({ ...env, STRIPE_SECRET_KEY: key },
      { account: fail, price: fail, destinations: fail }, expected);
    assert.equal(check.present, !!key);
    assert.equal(check.edgeSpace, key.trim() !== key);
    assert.equal(check.testFormat, key === sandbox);
    assert.equal(check.testPrefix, key.startsWith(sandbox));
    assert.ok(!check.liveFormat && !check.tried && !check.answered && !check.read && !check.priceTried);
  }
  assert.equal(calls, 0);
});

test("separate account rejection, authentication, timeout and unsupported responses from price reads", async () => {
  const { env, expected, reader, periods } = make();
  for (const [failure, reason, answered] of [
    [{ statusCode: 403 }, "denied", true],
    [{ statusCode: 401 }, "auth", true],
    [{ statusCode: 429 }, "other", true],
    [{ statusCode: 500 }, "other", true],
    [{ type: "StripeConnectionError", detail: { code: "ETIMEDOUT" } }, "timeout", false],
    [{ type: "StripeConnectionError", detail: { code: "ECONNRESET" } }, "other", false],
    [new Error(JSON.stringify(env)), "other", false],
  ] as const) {
    let calls = 0;
    let receiver = false;
    const result = await checkBilling(env, {
      account: async () => { throw failure; },
      price: async id => { calls++; return reader.price(id); },
      destinations: async () => { receiver = true; return reader.destinations(); },
    }, expected);
    assert.equal(calls, periods.size);
    assert.ok(result.tried && !result.read && !result.account && !receiver);
    assert.equal(result.answered, answered);
    for (const key of ["denied", "auth", "timeout", "other"] as const) assert.equal(result[key], key === reason);
    assert.ok(result.live && result.configured && result.priceTried && result.priceRead && result.prices && result.mapped);
  }
  const empty = await checkBilling(env, { ...reader, account: async () => ({ id: "" }) }, expected);
  assert.ok(empty.answered && empty.other && !empty.read && !empty.account && empty.prices);
});

test("unreadable prices are distinct from an inactive or incorrectly mapped price", async () => {
  const { env, reader, expected } = make();
  for (const [failure, reason] of [[{ statusCode: 401 }, "priceAuth"], [{ statusCode: 403 }, "priceDenied"],
    [{ statusCode: 404 }, "priceMissing"], [{ type: "StripeConnectionError", detail: { code: "ETIMEDOUT" } }, "priceTimeout"]] as const) {
    const result = await checkBilling(env, { ...reader, price: async () => { throw failure; } }, expected);
    assert.ok(result[reason] && result.account && result.configured && !result.priceRead && !result.prices && !result.mapped);
  }
});

test("installed client maps synthetic HTTP rejections and transport timeouts without disclosing details", async () => {
  const { default: Stripe } = await import("stripe");
  const { env, reader, expected } = make();
  for (const reason of ["auth", "denied", "timeout"] as const) {
    let calls = 0;
    const client = new Stripe(env.STRIPE_SECRET_KEY, {
      maxNetworkRetries: 0, telemetry: false,
      httpClient: Stripe.createFetchHttpClient(async () => {
        calls++;
        if (reason === "timeout") throw Object.assign(new Error(), { code: "ETIMEDOUT" });
        return Response.json({ error: { message: JSON.stringify(env) } }, { status: reason === "auth" ? 401 : 403 });
      }),
    });
    const check = await checkBilling(env, { ...reader, account: () => client.accounts.retrieve() }, expected);
    assert.equal(calls, 1);
    assert.ok(check[reason] && !check.read && !check.account && check.priceRead);
    const lines: string[] = [];
    await publishCheck(async () => check, line => lines.push(line));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^(dgprobe[a-z]+(?:ja|nein) )+dgprobecompleteja$/);
  }
});

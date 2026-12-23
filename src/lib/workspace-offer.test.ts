import test from "node:test";
import assert from "node:assert/strict";
import { offerMode, offerEnabledFor, testOffersEnabled } from "./workspace-offer";

test("private offers require opt-in, a test credential and local storage", () => {
  const local = {
    DEEPGLOT_TEST_OFFERS: "true",
    STRIPE_SECRET_KEY: ["rk", "test", "fixture"].join("_"),
    DATABASE_URL: "postgresql://localhost/fixture",
  };
  assert.ok(testOffersEnabled(local));
  for (const change of [
    { DEEPGLOT_TEST_OFFERS: undefined },
    { STRIPE_SECRET_KEY: "unexpected" },
    { VERCEL_ENV: "production" },
    { DEEPGLOT_DATABASE_URL: "postgresql://remote.invalid/fixture" },
    { DATABASE_URL: local.DATABASE_URL + "?host=remote.invalid" },
    { DATABASE_URL: undefined },
  ])
    assert.equal(testOffersEnabled({ ...local, ...change }), false);
});


test("production requires independent approval, workspace, target, webhook and mode", () => {
  // Synthetic configuration only. No Stripe client or network access.
  const env = {
    VERCEL_ENV: "production",
    DEEPGLOT_LIVE_OFFERS: "enabled",
    DEEPGLOT_OFFER_WORKSPACE: "fixture",
    DEEPGLOT_OFFER_DB_HOST: "ep-fixture.neon.tech",
    DEEPGLOT_DATABASE_URL: "postgresql://ep-fixture.neon.tech/db",
    STRIPE_SECRET_KEY: ["rk", "live", "fixture"].join("_"),
    STRIPE_WEBHOOK_SECRET: ["whsec", "fixture"].join("_"),
    AUTH_URL: "https://www.deepglot.ai",
  };
  assert.equal(offerMode(env), "live");
  assert.ok(offerEnabledFor({ organizationId: "fixture", livemode: true }, env));
  assert.ok(!offerEnabledFor({ organizationId: "other", livemode: true }, env));
  assert.ok(!offerEnabledFor({ organizationId: "fixture", livemode: false }, env));
  for (const key of Object.keys(env)) assert.equal(offerMode({ ...env, [key]: undefined }), null);
  for (const change of [
    { VERCEL_ENV: "preview" }, { DEEPGLOT_TEST_OFFERS: "true" },
    { DEEPGLOT_DATABASE_URL: env.DEEPGLOT_DATABASE_URL + "?host=other" },
    { DEEPGLOT_OFFER_DB_HOST: "ep-other.neon.tech" },
    { AUTH_URL: "https://www.deepglot.ai.example.invalid" },
    { STRIPE_SECRET_KEY: ["sk", "test", "fixture"].join("_") },
  ]) assert.equal(offerMode({ ...env, ...change }), null);
});

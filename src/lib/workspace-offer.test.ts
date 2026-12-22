import test from "node:test";
import assert from "node:assert/strict";
import { testOffersEnabled } from "./workspace-offer";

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

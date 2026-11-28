import test from "node:test";
import assert from "node:assert/strict";

import * as testLoginConfig from "@/lib/test-login-config";

const { getTestLoginConfig, isTestLoginEnabled } = testLoginConfig;
const isTestLoginAccountBlocked = (
  email: string,
  env: Record<string, string | undefined>
): boolean => {
  const fn = (testLoginConfig as Record<string, unknown>).isTestLoginAccountBlocked;
  assert.equal(typeof fn, "function", "isTestLoginAccountBlocked must be exported");
  return (fn as (e: string, v: Record<string, string | undefined>) => boolean)(email, env);
};

test("disables test login automatically on production", () => {
  assert.equal(
    isTestLoginEnabled({ NODE_ENV: "production", VERCEL_ENV: "production" }),
    false
  );
});

test("allows explicit override for test login", () => {
  assert.equal(
    isTestLoginEnabled({
      NODE_ENV: "production",
      VERCEL_ENV: "production",
      DEEPGLOT_ENABLE_TEST_LOGIN: "true",
    }),
    true
  );
  assert.equal(
    isTestLoginEnabled({
      NODE_ENV: "development",
      DEEPGLOT_ENABLE_TEST_LOGIN: "false",
    }),
    false
  );
});

test("infers a practical default project domain", () => {
  assert.equal(
    getTestLoginConfig({ NODE_ENV: "development" }).projectDomain,
    "localhost:3000"
  );
  assert.equal(
    getTestLoginConfig({
      NODE_ENV: "production",
      VERCEL_ENV: "preview",
      VERCEL_URL: "deepglot-preview.vercel.app",
    }).projectDomain,
    "deepglot-preview.vercel.app"
  );
});

test("accepts explicit test login overrides", () => {
  const config = getTestLoginConfig({
    TEST_LOGIN_EMAIL: "qa@example.com",
    TEST_LOGIN_NAME: "QA User",
    TEST_LOGIN_PROJECT_DOMAIN: "preview.example.com",
  });

  assert.equal(config.email, "qa@example.com");
  assert.equal(config.name, "QA User");
  assert.equal(config.projectDomain, "preview.example.com");
});

test("keeps test login off unless explicitly enabled", () => {
  assert.equal(isTestLoginEnabled({ NODE_ENV: "development" }), false);
  assert.equal(
    isTestLoginEnabled({ NODE_ENV: "production", VERCEL_ENV: "preview" }),
    false
  );
  assert.equal(isTestLoginEnabled({}), false);
  assert.equal(
    isTestLoginEnabled({ NODE_ENV: "development", DEEPGLOT_ENABLE_TEST_LOGIN: "true" }),
    true
  );
});

test("has no built-in test login password", () => {
  assert.equal(getTestLoginConfig({ NODE_ENV: "development" }).password, null);
  assert.equal(
    getTestLoginConfig({ TEST_LOGIN_PASSWORD: "  configured-value  " }).password,
    "configured-value"
  );
});

test("blocks password sign-in for the test account while test login is off", () => {
  assert.equal(
    isTestLoginAccountBlocked("preview@deepglot.local", { VERCEL_ENV: "production" }),
    true
  );
  assert.equal(
    isTestLoginAccountBlocked("PREVIEW@deepglot.local ", { VERCEL_ENV: "production" }),
    true
  );
  assert.equal(
    isTestLoginAccountBlocked("preview@deepglot.local", { DEEPGLOT_ENABLE_TEST_LOGIN: "true" }),
    false
  );
  assert.equal(
    isTestLoginAccountBlocked("customer@example.com", { VERCEL_ENV: "production" }),
    false
  );
});

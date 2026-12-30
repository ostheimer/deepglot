import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { findTestFiles, planIntegrationRun, readTapResult } from "../helpers/integration-groups";
import { isLocalTestDatabaseUrl, testDatabaseUrl } from "../helpers/test-database";

test("only test databases on 127.0.0.1 pass the guard", () => {
  for (const url of [
    "postgresql://ci:ci@127.0.0.1:5432/deepglot_test_order?sslmode=disable",
    "postgres://127.0.0.1/deepglot_test",
    "postgresql://someone@127.0.0.1:55472/deepglot_t487_test_budget",
  ]) assert.equal(isLocalTestDatabaseUrl(url), true, url);

  for (const url of [
    "postgresql://ci:ci@db.example.com/deepglot_test",
    "postgresql://ci:ci@ep-fixture.eu-central-1.aws.neon.tech/deepglot_test",
    "postgresql://ci:ci@localhost/deepglot_test",
    "postgresql://ci:ci@127.0.0.1.example.com/deepglot_test",
    "postgresql://127.0.0.1@db.example.com/deepglot_test",
    "postgresql://127.0.0.1:5432@db.example.com/deepglot_test",
    "postgresql://ci:ci@127.0.0.1@db.example.com/deepglot_test",
    "postgresql://ci:p@ss@127.0.0.1/deepglot_test",
    "postgresql://db.example.com:127.0.0.1/deepglot_test",
    "postgresql://127.0.0.1,db.example.com/deepglot_test",
    "postgresql://127.0.0.1:5432,db.example.com:5432/deepglot_test",
    "postgresql://ci:ci@127.0.0.1/deepglot_test?host=db.example.com",
    "postgresql://ci:ci@127.0.0.1/deepglot_test?sslmode=disable&host=db.example.com",
    "postgresql://ci:ci@127.0.0.1/deepglot_test?hostaddr=192.0.2.1",
    "postgresql://ci:ci@127.0.0.1/deepglot_test?port=6543",
    "postgresql://ci:ci@127.0.0.1/deepglot_test?dbname=deepglot",
    "postgresql://ci:ci@127.0.0.1/deepglot_test#@db.example.com",
    "postgresql://ci:ci@127.0.0.1/deepglot_test/../deepglot",
    "postgresql://ci:ci@127.0.0.1/deepglot",
    "postgresql://ci:ci@127.0.0.1/postgres",
    "postgresql://ci:ci@127.0.0.1/deepglot_latest",
    "postgresql://ci:ci@127.0.0.1/customers_test",
    "mysql://ci:ci@127.0.0.1/deepglot_test",
    "postgresql://ci:ci@127.0.0.1/deepglot_test\n",
    "",
  ]) assert.equal(isLocalTestDatabaseUrl(url), false, JSON.stringify(url));
});

test("a missing database is skippable locally and fails on GitHub", () => {
  assert.equal(testDatabaseUrl("MISSING", {}), undefined);
  assert.throws(() => testDatabaseUrl("MISSING", { GITHUB_ACTIONS: "true" }), /MISSING is not set/);
  assert.throws(
    () => testDatabaseUrl("FOREIGN", { FOREIGN: "postgresql://ci:secret@db.example.com/deepglot_test" }),
    (error: Error) => /127\.0\.0\.1/.test(error.message) && !error.message.includes("secret"),
  );
});

test("every test file is planned exactly once, each database group with its own address", () => {
  const url = (name: string) => `postgresql://ci:ci@127.0.0.1:5432/deepglot_test_${name}`;
  const files = ["ai-budget-x.test.ts", "professional-orders.test.ts", "professional-order-stripe.test.ts",
    "translation-allocation.test.ts", "translation-memory.test.ts"];
  const groups = planIntegrationRun(files, {
    GITHUB_ACTIONS: "true",
    DATABASE_URL: "postgresql://ci:ci@127.0.0.1:5432/deepglot",
    DEEPGLOT_BUDGET_TEST_DATABASE_URL: url("budget"),
    DEEPGLOT_ORDER_TEST_DATABASE_URL: url("order"),
    DEEPGLOT_ALLOCATION_TEST_DATABASE_URL: url("allocation"),
  });
  assert.deepEqual(groups.flatMap((group) => group.files).sort(), [...files].sort());
  assert.deepEqual(groups.map((group) => [group.name, group.env.DATABASE_URL]), [
    ["general", "postgresql://ci:ci@127.0.0.1:5432/deepglot"],
    ["budget", url("budget")],
    ["order", url("order")],
    ["allocation", url("allocation")],
  ]);
});

test("the integration runner fails on GitHub before running without its databases", () => {
  const run = spawnSync(process.execPath, ["--import", "tsx", "tests/run-integration.ts"], {
    env: { PATH: process.env.PATH, NODE_ENV: "test", GITHUB_ACTIONS: "true", DATABASE_URL: "postgresql://ci:ci@127.0.0.1:1/deepglot" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /DEEPGLOT_BUDGET_TEST_DATABASE_URL is not set/);
});

test("a test file the run would not pick up is an error", () => {
  assert.deepEqual(findTestFiles(["b.test.ts", "client.php", "sub", "a.test.ts"]), ["a.test.ts", "b.test.ts"]);
  for (const file of ["sub/a.test.ts", "a.test.tsx", "a.test.mts", "a.test.js", "a.spec.ts"]) {
    assert.throws(() => findTestFiles(["a.test.ts", file]), (error: Error) => error.message.endsWith(file), file);
  }
});

test("skipped and todo tests are found in the report", () => {
  const report = (line: string, skipped: number) =>
    `TAP version 13\n${line}\n# tests 1\n# skipped ${skipped}\n# todo 0\n`;
  assert.deepEqual(readTapResult(report("ok 1 - fine", 0)), { tests: 1, skipped: 0, todo: 0 });
  assert.equal(readTapResult(report("ok 1 - left out # SKIP", 1)).skipped, 1);
  // A skipped suite is not part of the summary counts.
  assert.equal(readTapResult(report("    ok 1 - suite # SKIP no database", 0)).skipped, 1);
  assert.equal(readTapResult(report("not ok 1 - later # TODO", 0)).todo, 1);
  assert.equal(readTapResult(report("ok 1 - about \\# SKIP in a name", 0)).skipped, 0);
  assert.throws(() => readTapResult("TAP version 13\n"), /no "tests" count/);
});

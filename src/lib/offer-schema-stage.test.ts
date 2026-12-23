import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { qualifiedOfferPlan, productionOfferConnection, offerTarget, productionOfferIdentity, verifyOfferPlan } from "./offer-schema-stage";

const sql = readFileSync("prisma/predeploy-offer.sql", "utf8");
const revision = "a".repeat(40);
const prod = productionOfferIdentity("postgresql://test.neon.tech/db?sslmode=require", "br-sample", "db");
const preview = "current@preview:" + "b".repeat(64);

test("only the reviewed additive plan or an empty comparison is accepted", () => {
  assert.equal(verifyOfferPlan(sql), true);
  assert.equal(verifyOfferPlan("-- This is an empty migration.\n"), false);
  for (const other of [sql + "SELECT 1;", sql.replace("INTEGER,", "INTEGER DEFAULT 0,"),
    "UPDATE x SET y = NULL;", sql.replace("Subscription", "Other"), sql.slice(0, 40)]) {
    assert.throws(() => verifyOfferPlan(other));
  }
  const alter = sql.split(";")[0];
  assert.equal(alter.match(/ADD COLUMN/g)?.length, 3);
  assert.doesNotMatch(alter, /DEFAULT|NOT NULL/);
});

test("offer schema binds revision and target, rejecting missing or mismatched identities", () => {
  const target = offerTarget("preview", preview, revision);
  assert.notEqual(target, offerTarget("preview", preview, "c".repeat(40)));
  assert.notEqual(target, offerTarget("preview", "current@preview:" + "d".repeat(64), revision));
  assert.notEqual(target, offerTarget("production", prod, revision));
  for (const env of ["preview", "production", "unknown"]) {
    assert.throws(() => offerTarget(env, "", revision));
    assert.throws(() => offerTarget(env, preview, "main"));
  }
  assert.throws(() => offerTarget("production", preview, revision));
  assert.throws(() => offerTarget("preview", "predeploy-offer", revision));
});

test("production pins the verified branch, host and database independently", () => {
  const url = "postgresql://test.neon.tech/db?sslmode=require";
  assert.notEqual(prod, productionOfferIdentity(url, "br-changed", "db"));
  assert.notEqual(prod, productionOfferIdentity(url.replace("test", "other"), "br-sample", "db"));
  assert.throws(() => productionOfferIdentity(url, "br-sample", "other"));
  assert.throws(() => productionOfferIdentity(url + "&host=other", "br-sample", "db"));
  assert.throws(() => offerTarget("production", "predeploy-offer", revision));
});

test("Prisma and pg must both use the same public schema", () => {
  const url = "postgresql://test.neon.tech/db?sslmode=require";
  for (const extra of ["schema=other", "schema=public&schema=other", "options=-csearch_path=other",
    "dbname=other", "hostaddr=other", "database=other"]) {
    assert.throws(() => productionOfferIdentity(url + "&" + extra, "br-sample", "db"));
  }
  assert.equal(prod, productionOfferIdentity(url + "&schema=public", "br-sample", "db"));
});

test("the owner has no writable schema on the search path and executes qualified DDL", () => {
  const ddl = qualifiedOfferPlan(sql);
  assert.match(ddl, /CREATE TABLE public\."WorkspaceOffer"/);
  assert.match(ddl, /"plan" public\."Plan"/);
  assert.equal(ddl.replaceAll("public.", ""), sql);
  assert.equal(ddl.match(/public\./g)?.length, 9);
  assert.throws(() => qualifiedOfferPlan(sql + "SELECT 1;"));
  assert.match(readFileSync("scripts/offer-preview-owner.ts", "utf8"), /SET search_path = pg_catalog, pg_temp/);
});

test("production uses verified TLS for the identity check and the write", () => {
  const base = "postgresql://test.neon.tech/db";
  for (const extra of ["", "?sslmode=no-verify", "?sslmode=disable", "?sslmode=require&sslmode=disable"]) {
    assert.throws(() => productionOfferConnection(base + extra));
  }
  const config = productionOfferConnection(base + "?sslmode=require");
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.ok(!config.connectionString.includes("sslmode"));
});

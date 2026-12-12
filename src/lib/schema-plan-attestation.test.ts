import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { schemaPlanAttestation, verifySchemaPlanAttestation } from "./schema-plan-attestation";

test("schema apply is bound to the reviewed target, schema and SQL plan", () => {
  const schema = Buffer.from("model ProjectSettings { switcherOwner String }");
  const sql = Buffer.from("ALTER TABLE ProjectSettings ADD COLUMN switcherOwner TEXT;");
  const reviewed = schemaPlanAttestation("current", schema, sql);
  assert.match(reviewed, /^[0-9a-f]{64}$/);
  assert.equal(verifySchemaPlanAttestation(true, reviewed, "current", schema, sql), reviewed);
  assert.throws(() => verifySchemaPlanAttestation(true, "", "current", schema, sql));
  assert.throws(() => verifySchemaPlanAttestation(true, reviewed, "other-target", schema, sql));
  assert.throws(() => verifySchemaPlanAttestation(true, reviewed, "current", Buffer.from("other schema"), sql));
  assert.throws(() => verifySchemaPlanAttestation(true, reviewed, "current", schema, Buffer.from("other SQL")));
  assert.equal(verifySchemaPlanAttestation(false, "", "current", schema, sql), reviewed);
});

test("documented production apply dispatch carries the reviewed plan digest", () => {
  const readme = readFileSync("README.md", "utf8");
  assert.match(readme, /-f apply=true -f schema_sha=<printed commit> -f target_schema=current -f plan_digest=<printed digest>/);
});

test("a preview plan digest cannot be used to apply to production", () => {
  const schema = Buffer.from("model A { id String }");
  const sql = Buffer.from("CREATE TABLE a (id TEXT);");
  const preview = schemaPlanAttestation("current@preview", schema, sql);
  assert.notEqual(preview, schemaPlanAttestation("current", schema, sql));
  assert.throws(() => verifySchemaPlanAttestation(true, preview, "current", schema, sql));
  assert.equal(verifySchemaPlanAttestation(true, preview, "current@preview", schema, sql), preview);
});

test("schema-push workflow keeps production protected and targets preview separately", () => {
  const wf = readFileSync(".github/workflows/schema-push.yml", "utf8");
  assert.match(wf, /environment: \$\{\{ inputs\.target == 'production' && 'Production' \|\| 'Preview-Schema' \}\}/);
  assert.match(wf, /GITHUB_REF" != "refs\/heads\/main"/);
  assert.match(wf, /check-schema-plan-safety/);
});

test("Preview uses only the protected connection and verifies it before planning", () => {
  const wf = readFileSync(".github/workflows/schema-push.yml", "utf8");
  assert.match(wf, /if: inputs.target == 'preview'\s+env:\s+PREVIEW_DATABASE_URL: \$\{\{ secrets.PREVIEW_DATABASE_URL \}\}/);
  assert.match(wf, /if: inputs.target == 'production'\s+env:\s+VERCEL_TOKEN:/);
  assert.match(wf, /preview-schema-target\.ts[\s\S]*prisma migrate diff[\s\S]*schema-plan-attestation\.ts[\s\S]*check-schema-plan-safety\.ts[\s\S]*prisma db execute/);
});

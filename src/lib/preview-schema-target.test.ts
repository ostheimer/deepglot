import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { previewConnection, previewTarget } from "./preview-schema-target";
import { schemaPlanAttestation, verifySchemaPlanAttestation } from "./schema-plan-attestation";

const host = "ep-test.eu.example.neon.tech";
const url = `postgresql://deepglot_preview_schema:${"f".repeat(64)}@${host}/neondb?sslmode=require&sslaccept=strict`;

test("Preview accepts only a direct TLS connection for its dedicated role", () => {
  assert.equal(previewConnection(url).host, host);
  for (const invalid of ["", url + "\nX=1", url + "&options=endpoint%3Dother",
    url.replace("ep-test", "ep-test-pooler"), url.replace("neondb", "other"),
    url.replace("deepglot_preview_schema", "owner"), url.replace("strict", "accept_invalid_certs"),
    url.replace(host, "localhost"), url.replace("postgresql", "http")]) {
    assert.throws(() => previewConnection(invalid), /^Error: Invalid dedicated Preview connection\.$/);
  }
});

test("Preview requires a pinned live identity and binds it to the plan", () => {
  const pin = (branch: string) => createHash("sha256").update([host, branch, "neondb"].join("\n")).digest("hex");
  const expected = pin("br-test");
  const target = previewTarget(host, "br-test", "neondb", expected);
  assert.throws(() => previewTarget(host, "br-test", "neondb", ""));
  assert.throws(() => previewTarget(host, "br-other", "neondb", expected));
  assert.throws(() => previewTarget(host, "br-test", "other", expected));
  assert.throws(() => previewTarget("other", "br-test", "neondb", expected));
  const other = previewTarget(host, "br-other", "neondb", pin("br-other"));
  const bytes = Buffer.from("data");
  const digest = schemaPlanAttestation(target, bytes, bytes);
  assert.throws(() => verifySchemaPlanAttestation(true, digest, other, bytes, bytes));
});

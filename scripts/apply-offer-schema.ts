import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { identity } from "./offer-production-target";
import { executableTarget, qualifiedOfferPlan, offerTarget, productionOfferIdentity, productionOfferConnection, verifyOfferPlan } from "../src/lib/offer-schema-stage";
import { previewConnection, previewTarget } from "../src/lib/preview-schema-target";
import { verifySchemaPlanAttestation } from "../src/lib/schema-plan-attestation";

async function apply() {
  const env = process.env;
  const preview = env.DB_TARGET === "preview";
  if (env.APPLY !== "true" || env.TARGET_SCHEMA_CHOICE !== "predeploy-offer" ||
      env.SCHEMA_SHA !== env.MAIN_REVISION || !env.DEEPGLOT_DATABASE_URL) throw Error();
  const sql = readFileSync("schema-plan.sql");
  if (!verifyOfferPlan(sql.toString())) return;
  const connection = preview ? previewConnection(env.DEEPGLOT_DATABASE_URL) : undefined;
  const db = new Client(connection ?? productionOfferConnection(env.DEEPGLOT_DATABASE_URL));
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout = '4s'");
    await db.query("SET LOCAL statement_timeout = '30s'");
    const row = await identity(db);
    const verified = connection ? previewTarget(connection.host, row.branch,
      row.database, env.PREVIEW_TARGET_SHA256 ?? "") :
      productionOfferIdentity(env.DEEPGLOT_DATABASE_URL, row.branch, row.database);
    const target = offerTarget(env.DB_TARGET ?? "", verified, env.MAIN_REVISION ?? "");
    const digest = verifySchemaPlanAttestation(true, env.PLAN_DIGEST ?? "", executableTarget(target, sql.toString()),
      readFileSync("prisma/predeploy-offer.prisma"), sql);
    if (connection) {
      if (row.role !== connection.user || verified !== env.ATTESTATION_TARGET) throw Error();
      // The owner temporarily exposes a zero-SQL-input routine restricted to this
      // exact reviewed plan. No table ownership or role membership is transferred.
      const result = await db.query("SELECT offer_stage.apply_reviewed($1::text, $2::text) AS applied",
        [digest, createHash("sha256").update(sql).digest("hex")]);
      if (result.rows[0]?.applied !== true) throw Error();
    } else {
      await db.query(qualifiedOfferPlan(sql.toString()));
    }
    await db.query("COMMIT");
  } finally {
    await db.end();
  }
}

apply().catch(() => {
  console.error("Offer schema apply failed. Check target and permissions before retrying.");
  process.exitCode = 1;
});

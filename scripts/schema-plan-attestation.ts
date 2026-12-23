import { readFileSync } from "node:fs";
import { verifySchemaPlanAttestation } from "../src/lib/schema-plan-attestation";
import { executableTarget, qualifiedOfferPlan, offerTarget, verifyOfferPlan } from "../src/lib/offer-schema-stage";
import { productionTarget } from "./offer-production-target";

async function attest() {
  const env = process.env;
  let target = env.ATTESTATION_TARGET ?? env.TARGET_SCHEMA_CHOICE ?? "";
  const schemaPath = env.TARGET_SCHEMA;
  if (!target || !schemaPath) throw Error();
  const sql = readFileSync("schema-plan.sql");
  if (env.TARGET_SCHEMA_CHOICE === "predeploy-offer") {
    verifyOfferPlan(sql.toString());
    if (env.DB_TARGET === "production") {
      if (target !== "predeploy-offer" || !env.DEEPGLOT_DATABASE_URL) throw Error();
      target = await productionTarget(env.DEEPGLOT_DATABASE_URL);
    }
    target = offerTarget(env.DB_TARGET ?? "", target, env.MAIN_REVISION ?? "");
    target = executableTarget(target, sql.toString());
    console.log("Schema-qualified execution plan", qualifiedOfferPlan(sql.toString()));
    console.log("Staged model and database fingerprint", target);
  }
  const digest = verifySchemaPlanAttestation(env.APPLY === "true", env.PLAN_DIGEST ?? "",
    target, readFileSync(schemaPath), sql);
  console.log(`::notice title=Reviewed schema plan digest::${digest}`);
}

attest().catch(() => {
  console.error("Schema target, revision or plan verification failed. Review the diff again.");
  process.exitCode = 1;
});

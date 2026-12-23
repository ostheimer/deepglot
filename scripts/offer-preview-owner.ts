// Render only. The Preview owner reviews the result before opening the short
// execution window and removes both temporary objects immediately afterwards.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { qualifiedOfferPlan, verifyOfferPlan } from "../src/lib/offer-schema-stage";

const [branch, digest] = process.argv.slice(2);
if (!/^br-[a-z0-9-]+$/.test(branch ?? "") || !/^[a-f0-9]{64}$/.test(digest ?? "")) throw Error();
const sql = readFileSync("prisma/predeploy-offer.sql", "utf8");
if (!verifyOfferPlan(sql) || sql.includes("$reviewed$")) throw Error();
const hash = createHash("sha256").update(sql).digest("hex");
const cutoff = new Date(Date.now() + 15 * 60_000).toISOString();
console.log(`BEGIN;
DO $guard$
BEGIN
  IF current_setting('neon.branch_id') IS DISTINCT FROM '${branch}' OR current_database() <> 'neondb'
    OR current_user <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public."Subscription"'::regclass)
    THEN RAISE EXCEPTION 'Wrong Preview target or owner'; END IF;
END $guard$;
CREATE SCHEMA offer_stage;
REVOKE ALL ON SCHEMA offer_stage FROM PUBLIC;
CREATE FUNCTION offer_stage.apply_reviewed(review_digest text, sql_hash text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reviewed$
BEGIN
  IF current_setting('neon.branch_id') IS DISTINCT FROM '${branch}' OR current_database() <> 'neondb'
    OR clock_timestamp() >= '${cutoff}'::timestamptz
    OR session_user <> 'deepglot_preview_schema'
    OR review_digest IS DISTINCT FROM '${digest}' OR sql_hash IS DISTINCT FROM '${hash}'
    THEN RAISE EXCEPTION 'Unapproved Preview apply'; END IF;
${qualifiedOfferPlan(sql)}
  -- Only structure visibility for the control diff. Revoke after checking.
  GRANT REFERENCES ON TABLE public."WorkspaceOffer" TO deepglot_preview_schema;
  RETURN true;
END
$reviewed$;
REVOKE ALL ON FUNCTION offer_stage.apply_reviewed(text,text) FROM PUBLIC;
GRANT USAGE ON SCHEMA offer_stage TO deepglot_preview_schema;
GRANT EXECUTE ON FUNCTION offer_stage.apply_reviewed(text,text) TO deepglot_preview_schema;
COMMIT;`);

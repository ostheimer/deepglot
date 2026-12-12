import { appendFileSync } from "node:fs";
import { Client } from "pg";
import { previewConnection, previewTarget } from "../src/lib/preview-schema-target";

async function verify() {
  const url = process.env.PREVIEW_DATABASE_URL ?? "";
  const connection = previewConnection(url);
  console.log(`::add-mask::${connection.password}`);
  const expected = process.env.PREVIEW_TARGET_SHA256 ?? "";
  previewTarget(connection.host, process.env.PREVIEW_BRANCH_ID ?? "", connection.database, expected);
  const client = new Client(connection);
  await client.connect();
  try {
    const { rows: [identity] } = await client.query(`
      SELECT current_setting('neon.branch_id') AS branch, current_database() AS database,
             current_user AS role, current_schema() AS schema
    `);
    if (identity.role !== connection.user || identity.schema !== "public") throw new Error();
    const target = previewTarget(connection.host, identity.branch, identity.database, expected);
    appendFileSync(process.env.GITHUB_ENV!, `ATTESTATION_TARGET=${target}\nDEEPGLOT_DATABASE_URL=${url}\n`);
    console.log("Verified Preview database", target);
  } finally {
    await client.end();
  }
}

verify().catch(() => {
  console.error("Could not verify the protected Preview database connection.");
  process.exitCode = 1;
});

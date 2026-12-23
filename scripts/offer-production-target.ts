import { Client } from "pg";
import { productionOfferIdentity, productionOfferConnection } from "../src/lib/offer-schema-stage";

export async function identity(db: Client) {
  const { rows: [row] } = await db.query(
    "SELECT current_setting('neon.branch_id') AS branch, current_database() AS database, current_user AS role, current_schema() AS schema"
  );
  if (row.schema !== "public") throw Error("Unexpected default schema");
  return row;
}

export async function productionTarget(url: string) {
  const db = new Client(productionOfferConnection(url));
  await db.connect();
  try {
    const row = await identity(db);
    return productionOfferIdentity(url, row.branch, row.database);
  } finally {
    await db.end();
  }
}

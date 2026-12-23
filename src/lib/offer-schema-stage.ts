import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function verifyOfferPlan(sql: string) {
  if (!sql.split("\n").some(line => line.trim() && !/^\s*--/.test(line))) return false;
  if (sql !== readFileSync("prisma/predeploy-offer.sql", "utf8")) {
    throw Error("Unexpected offer schema diff. Stop and review the target.");
  }
  return true;
}

export function offerTarget(environment: string, verified: string, revision: string) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("Missing main revision");
  if (environment === "preview" && /^current@preview:[a-f0-9]{64}$/.test(verified)) {
    return verified.replace(/^current/, "predeploy-offer") + ":" + revision;
  }
  if (environment === "production" && /^predeploy-offer@production:[a-f0-9]{64}$/.test(verified)) {
    return verified + ":" + revision;
  }
  throw Error("Unverified offer schema target");
}

export function productionOfferIdentity(url: string, branch: string, database: string) {
  const parsed = new URL(url);
  if (!parsed.hostname.endsWith(".neon.tech") || !/^br-[a-z0-9-]+$/.test(branch) ||
      !database || parsed.pathname !== "/" + database || parsed.searchParams.has("host")) {
    throw Error("Missing production identity");
  }
  return "predeploy-offer@production:" + createHash("sha256")
    .update([parsed.hostname, branch, database].join("\n")).digest("hex");
}

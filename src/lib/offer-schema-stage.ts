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

export function productionOfferUrl(url: string) {
  const parsed = new URL(url);
  if (parsed.searchParams.getAll("sslmode").length !== 1 ||
      !["require", "verify-full"].includes(parsed.searchParams.get("sslmode") ?? "") ||
      !["postgresql:", "postgres:"].includes(parsed.protocol) ||
      !parsed.hostname.endsWith(".neon.tech") || !/^\/[a-zA-Z0-9_-]+$/.test(parsed.pathname) ||
      [...parsed.searchParams].some(([key, value]) => key === "schema"
        ? value !== "public"
        : !["sslmode", "channel_binding", "pgbouncer", "connect_timeout", "connection_limit", "pool_timeout"].includes(key))) {
    throw Error("Unexpected production schema or routing options");
  }
  return parsed;
}

export function productionOfferIdentity(url: string, branch: string, database: string) {
  const parsed = productionOfferUrl(url);
  if (!/^br-[a-z0-9-]+$/.test(branch) || !database || parsed.pathname !== "/" + database) {
    throw Error("Missing production identity");
  }
  return "predeploy-offer@production:" + createHash("sha256")
    .update([parsed.hostname, branch, database, "public"].join("\n")).digest("hex");
}

export function productionOfferConnection(url: string) {
  const parsed = productionOfferUrl(url);
  // pg replaces the SSL object when the URL contains sslmode.
  parsed.searchParams.delete("sslmode");
  return { connectionString: parsed.toString(), ssl: { rejectUnauthorized: true } };
}

// Only qualify the fixed reviewed plan, never arbitrary SQL.
export function qualifiedOfferPlan(sql: string) {
  if (!verifyOfferPlan(sql)) return sql;
  return sql.replace(/"(Subscription|WorkspaceOffer|Plan|Organization)"/g, 'public."$1"');
}

export function executableTarget(target: string, sql: string) {
  return target + ":" + createHash("sha256").update(qualifiedOfferPlan(sql)).digest("hex");
}

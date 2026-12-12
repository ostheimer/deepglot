import { createHash } from "node:crypto";

export function previewConnection(value: string) {
  // Accept only the dedicated direct connection. No routing parameters,
  // alternate hosts, user-supplied SSL options or multiline environment values.
  const match = /^postgresql:\/\/deepglot_preview_schema:([a-f0-9]{64})@(ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech)\/neondb\?sslmode=require&sslaccept=strict$/.exec(value);
  if (!match || match[2].split(".")[0].endsWith("-pooler")) {
    throw new Error("Invalid dedicated Preview connection.");
  }
  return {
    host: match[2], database: "neondb", user: "deepglot_preview_schema", password: match[1],
    ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 10000,
  };
}

export function previewTarget(host: string, branch: string, database: string, expected: string) {
  const fingerprint = createHash("sha256").update([host, branch, database].join("\n")).digest("hex");
  if (!/^br-[a-z0-9-]+$/.test(branch) || database !== "neondb" || fingerprint !== expected) {
    throw new Error("Preview database identity mismatch.");
  }
  return "current@preview:" + fingerprint;
}

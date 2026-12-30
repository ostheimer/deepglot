import { after } from "node:test";
import { connectTestDatabase } from "./test-database";

// Import this before `@/lib/db`: that module picks its database when loaded.
export const databaseUrl = connectTestDatabase("DEEPGLOT_BUDGET_TEST_DATABASE_URL");

// Open connections would keep each test file alive until the pool times out.
after(async () => { if (databaseUrl) await (await import("@/lib/db")).db.$disconnect(); });

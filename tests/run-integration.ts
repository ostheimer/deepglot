/**
 * Runs all integration tests, each dedicated database group on its own.
 * On GitHub a missing database, a skipped or a todo test fails the run.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findTestFiles, planIntegrationRun, readTapResult } from "./helpers/integration-groups";
import { isGitHubActions } from "./helpers/test-database";

const directory = path.join("tests", "integration");
const files = findTestFiles(readdirSync(directory, { recursive: true, encoding: "utf8" }));
const groups = planIntegrationRun(files, process.env);
const reports = mkdtempSync(path.join(tmpdir(), "deepglot-integration-"));
const total = { tests: 0, skipped: 0, todo: 0 };
let failed = false;

for (const group of groups) {
  console.log(`\n=== Integration tests: ${group.name} (${group.files.length} files) ===`);
  const report = path.join(reports, `${group.name}.tap`);
  const run = spawnSync(process.execPath, [
    "--import", "tsx", "--test",
    ...(group.serial ? ["--test-concurrency=1"] : []),
    "--test-reporter=tap", "--test-reporter-destination=stdout",
    "--test-reporter=tap", `--test-reporter-destination=${report}`,
    ...group.files.map((file) => path.join(directory, file)),
  ], { env: group.env as NodeJS.ProcessEnv, stdio: "inherit" });
  if (run.status !== 0) failed = true;
  try {
    const result = readTapResult(readFileSync(report, "utf8"));
    total.tests += result.tests;
    total.skipped += result.skipped;
    total.todo += result.todo;
  } catch (error) {
    console.error(error);
    failed = true;
  }
}
rmSync(reports, { recursive: true, force: true });

console.log(`\nIntegration total: ${total.tests} tests, ${total.skipped} skipped, ${total.todo} todo`);
if (isGitHubActions() && (total.tests === 0 || total.skipped > 0 || total.todo > 0)) {
  console.error("GitHub must run every integration test: skipped and todo tests are not allowed.");
  failed = true;
}
process.exitCode = failed ? 1 : 0;

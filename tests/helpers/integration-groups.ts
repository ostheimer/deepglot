import { isGitHubActions, testDatabaseUrl } from "./test-database";

export type IntegrationGroup = {
  name: string;
  files: string[];
  env: Record<string, string | undefined>;
  /** Files sharing one database run one after another. */
  serial: boolean;
};

const DEDICATED = [
  { name: "budget", variable: "DEEPGLOT_BUDGET_TEST_DATABASE_URL", matches: /^ai-budget-/ },
  { name: "order", variable: "DEEPGLOT_ORDER_TEST_DATABASE_URL", matches: /^professional-order/ },
  // Deployment-wide counters need a database no other test writes to.
  { name: "allocation", variable: "DEEPGLOT_ALLOCATION_TEST_DATABASE_URL", matches: /^translation-allocation\.test\.ts$/ },
];

/** Sorts every test file into exactly one group, so that none can be left out. */
export function planIntegrationRun(
  files: string[],
  env: Record<string, string | undefined>,
): IntegrationGroup[] {
  if (isGitHubActions(env) && !env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const groups: IntegrationGroup[] = [{
    name: "general",
    files: files.filter((file) => !DEDICATED.some((group) => group.matches.test(file))),
    env,
    serial: false,
  }];
  for (const { name, variable, matches } of DEDICATED) {
    const url = testDatabaseUrl(variable, env);
    groups.push({
      name,
      files: files.filter((file) => matches.test(file)),
      env: url ? { ...env, DATABASE_URL: url, DEEPGLOT_DATABASE_URL: url, DATABASE_URL_UNPOOLED: url } : env,
      serial: true,
    });
  }
  return groups.filter((group) => group.files.length > 0);
}

export type TapResult = { tests: number; skipped: number; todo: number };

/** Reads the counts from a TAP report; a missing summary is an error. */
export function readTapResult(report: string): TapResult {
  const count = (label: string) => {
    const match = [...report.matchAll(new RegExp(`^# ${label} (\\d+)$`, "gm"))].at(-1);
    if (!match) throw new Error(`Test report has no "${label}" count`);
    return Number(match[1]);
  };
  // Skipped suites do not show up in the counts, only on their result line.
  const marked = (directive: string) =>
    [...report.matchAll(new RegExp(`^\\s*(?:not )?ok \\d+.*(?<!\\\\)# ${directive}\\b`, "gm"))].length;
  return {
    tests: count("tests"),
    skipped: Math.max(count("skipped"), marked("SKIP")),
    todo: Math.max(count("todo"), marked("TODO")),
  };
}

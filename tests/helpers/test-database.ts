/**
 * Guard for the databases that integration tests are allowed to write to.
 *
 * A dedicated test database is always on 127.0.0.1 and carries `deepglot` and
 * `test` in its name, e.g. `deepglot_test_order`. The whole address has to
 * match one strict pattern, so that no other parser can read a different host
 * out of it (user part, port, `?host=`, encoded characters, host lists).
 */
const LOCAL_TEST_DATABASE =
  /^postgres(?:ql)?:\/\/(?:[A-Za-z0-9._~-]+(?::[A-Za-z0-9._~-]*)?@)?127\.0\.0\.1(?::[0-9]{1,5})?\/deepglot_(?:[a-z0-9]+_)*test(?:_[a-z0-9]+)*(?:\?sslmode=disable)?$/;

export function isLocalTestDatabaseUrl(value: string): boolean {
  return LOCAL_TEST_DATABASE.test(value);
}

export function isGitHubActions(env: Record<string, string | undefined> = process.env): boolean {
  return env.GITHUB_ACTIONS === "true";
}

/**
 * Returns the address from `variable`. Without it the tests may be skipped
 * locally, but never on GitHub. A foreign address always fails.
 */
export function testDatabaseUrl(
  variable: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = env[variable];
  if (!value) {
    if (isGitHubActions(env)) throw new Error(`${variable} is not set; GitHub must not skip these tests`);
    return undefined;
  }
  // The address is left out of the message: it may hold a password.
  if (!isLocalTestDatabaseUrl(value)) {
    throw new Error(
      `${variable} must be postgresql://[user[:password]@]127.0.0.1[:port]/deepglot_…test…[?sslmode=disable], ` +
      "with _test as its own part of the database name, e.g. deepglot_test_order",
    );
  }
  return value;
}

/** Like testDatabaseUrl, and makes `@/lib/db` connect to exactly that database. */
export function connectTestDatabase(variable: string): string | undefined {
  const value = testDatabaseUrl(variable);
  if (value) process.env.DEEPGLOT_DATABASE_URL = value;
  return value;
}

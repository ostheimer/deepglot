export type TestLoginEnv = Record<string, string | undefined>;

export type TestLoginConfig = {
  email: string;
  name: string;
  /** Optional password for the test account; null means one-click test login only. */
  password: string | null;
  organizationName: string;
  organizationSlug: string;
  projectName: string;
  projectDomain: string;
};

const DEFAULT_TEST_LOGIN_CONFIG: Omit<TestLoginConfig, "password"> = {
  email: "preview@deepglot.local",
  name: "Deepglot Test",
  organizationName: "Deepglot Test-Workspace",
  organizationSlug: "deepglot-test-workspace",
  projectName: "Deepglot Demo-Projekt",
  projectDomain: "demo.deepglot.local",
};

function normalizeBooleanFlag(value: string | undefined): boolean | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }

  if (normalized === "false") {
    return false;
  }

  return null;
}

/** Test login is off unless DEEPGLOT_ENABLE_TEST_LOGIN is explicitly "true". */
export function isTestLoginEnabled(env: TestLoginEnv = process.env): boolean {
  return normalizeBooleanFlag(env.DEEPGLOT_ENABLE_TEST_LOGIN) === true;
}

/** While test login is off, the test account must not sign in with a password either. */
export function isTestLoginAccountBlocked(
  email: string,
  env: TestLoginEnv = process.env
): boolean {
  if (isTestLoginEnabled(env)) {
    return false;
  }

  return email.trim().toLowerCase() === getTestLoginConfig(env).email.trim().toLowerCase();
}

export function getTestLoginConfig(
  env: TestLoginEnv = process.env
): TestLoginConfig {
  const inferredProjectDomain =
    env.TEST_LOGIN_PROJECT_DOMAIN ||
    env.VERCEL_URL ||
    (env.NODE_ENV === "development" ? "localhost:3000" : undefined) ||
    DEFAULT_TEST_LOGIN_CONFIG.projectDomain;

  return {
    email: env.TEST_LOGIN_EMAIL || DEFAULT_TEST_LOGIN_CONFIG.email,
    name: env.TEST_LOGIN_NAME || DEFAULT_TEST_LOGIN_CONFIG.name,
    password: env.TEST_LOGIN_PASSWORD?.trim() || null,
    organizationName:
      env.TEST_LOGIN_ORGANIZATION_NAME ||
      DEFAULT_TEST_LOGIN_CONFIG.organizationName,
    organizationSlug:
      env.TEST_LOGIN_ORGANIZATION_SLUG ||
      DEFAULT_TEST_LOGIN_CONFIG.organizationSlug,
    projectName: env.TEST_LOGIN_PROJECT_NAME || DEFAULT_TEST_LOGIN_CONFIG.projectName,
    projectDomain: inferredProjectDomain,
  };
}

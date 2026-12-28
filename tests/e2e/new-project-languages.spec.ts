import { expect, test } from "@playwright/test";
import { signInAsTestUser } from "./helpers";
import { EU_LANGUAGE_CODES } from "../../src/lib/language-names";
import { SUPPORTED_TRANSLATION_LANGUAGE_CODES } from "../../src/lib/supported-languages";

test("new projects offer all targets and drop the new source from the submission", async ({ page }) => {
  await signInAsTestUser(page);
  await page.goto("/projects/new");
  await expect(page.locator("#workspace")).not.toHaveValue("");
  const codes = await page.locator("form button span.uppercase").allTextContents();
  expect(codes).toEqual([...new Set<string>([
    ...EU_LANGUAGE_CODES, ...SUPPORTED_TRANSLATION_LANGUAGE_CODES,
  ])].filter((code) => code !== "de"));

  const polish = page.getByRole("button", { name: /Polish/ });
  await polish.click();
  await page.locator("form select:not(#workspace)").selectOption("en");
  await expect(page.getByText("1 language selected: PL")).toBeVisible();
  await polish.click();
  await page.getByRole("button", { name: /Turkish/ }).click();
  await expect(page.getByText("1 language selected: TR")).toBeVisible();

  await page.fill("#name", "Language test");
  await page.fill("#domain", "languages.example");
  await page.route("**/api/projects", (route) => route.fulfill({ status: 400, json: { error: "Test" } }));
  const submitted = page.waitForRequest("**/api/projects");
  await page.locator("form button[type=submit]").click();
  expect((await submitted).postDataJSON()).toMatchObject({ originalLang: "en", languages: ["tr"] });

  const response = await page.request.post("/api/projects", {
    data: { name: "Language test", domain: "languages.example", originalLang: "en", languages: ["tr", "EN"] },
  });
  expect(response.status()).toBe(400);
  expect(await response.json()).toEqual({ error: "The original language cannot be added as a target language." });
});

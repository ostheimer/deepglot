import assert from "node:assert/strict";
import test from "node:test";

import { getPageLocale, type LocaleSearchParams } from "./request-locale";

// Keep Next's page constraint checked even before Webpack generates its validators.
function pageParams(params: LocaleSearchParams): Promise<Record<string, string | string[] | undefined>> {
  return params;
}

test("page locale accepts promised query values and uses the first locale", async () => {
  assert.equal(await getPageLocale(pageParams(Promise.resolve({ __locale: "de" }))), "de");
  assert.equal(await getPageLocale(pageParams(Promise.resolve({ __locale: ["en", "de"] }))), "en");
});

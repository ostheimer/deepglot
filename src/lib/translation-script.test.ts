import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { translateTexts, type TranslationExecutionOptions } from "./translation";
import { AiBudgetError } from "./ai-budget-math";

const source = ["Read the guide", "Choose a colour"];
const bad = "Kılavuzu порталдан okuyun";
const good = "Kılavuzu portaldan okuyun";
const env = { TRANSLATION_PROVIDER: "ollama" };

function fixture(t: TestContext, answers: (string[] | number)[]) {
  const calls: string[][] = [];
  const reserved: string[][] = [];
  let settled = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push(JSON.parse(body.messages[1].content).texts);
    const answer = answers.shift() ?? [];
    if (typeof answer === "number") return new Response("fixture", { status: answer });
    const translations = answer.map(text => ({ text }));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ translations }) } }] });
  });
  const control: NonNullable<TranslationExecutionOptions["spendControl"]> = {
    async beforeAttempt(_, input) {
      reserved.push(input.texts);
      return { zeroCost: true, maxOutputUnits: 500, settle: async () => { settled++; } };
    },
  };
  return {
    calls, reserved, control, settled: () => settled,
    run: async (texts = source, options: TranslationExecutionOptions = {}, targetLang = "tr-TR") =>
      (await translateTexts({ texts, sourceLang: "en", targetLang }, env, null,
        { scriptCheckOriginals: texts, spendControl: control, ...options })).map(r => r.text),
  };
}

test("retry only the suspect segment with the same spend gate and stable ordering", async t => {
  const f = fixture(t, [[bad, "Renk seçin"], [good]]);
  assert.deepEqual(await f.run(), [good, "Renk seçin"]);
  assert.deepEqual(f.calls, [source, [source[0]]]);
  assert.deepEqual(f.reserved, f.calls);
  assert.equal(f.settled(), 2);
});

test("persistent script drift falls back to originals, once per request", async t => {
  const f = fixture(t, [[bad, bad], [bad]]);
  assert.deepEqual(await f.run(), source);
  assert.equal(f.calls.length, 2);
});

test("no paid repair without spend control, preflight slot or sufficient time", async t => {
  const f = fixture(t, [[bad, good], [bad], [bad, good]]);
  assert.deepEqual(await f.run(source, { spendControl: undefined }), [source[0], good]);
  assert.deepEqual(await f.run([source[0]]), [source[0]]);
  assert.deepEqual(await f.run(source, { maxRequestTimeoutMs: 2000 }), [source[0], good]);
  assert.equal(f.calls.length, 3);
});

test("declined reservation gives original without sending another request", async t => {
  const f = fixture(t, [[bad, good]]);
  const spendControl = { beforeAttempt: async (...args: Parameters<typeof f.control.beforeAttempt>) => {
    if (f.calls.length) throw new AiBudgetError("budget_exhausted", "test");
    return f.control.beforeAttempt(...args);
  }};
  assert.deepEqual(await f.run(source, { spendControl }), [source[0], good]);
  assert.equal(f.calls.length, 1);
});

test("keep copied text, original scripts, regional variants and multilingual writing", async t => {
  const f = fixture(t, [[bad, "API 42 · İstanbul β"], ["東京のサイトへようこそ", "API テスト"],
    ["서울 漢字", "한국어 API"], ["Читати", "Україна"], ["東京", "Δοκιμή"], [bad, good]]);
  assert.deepEqual(await f.run(["портал", "API 42 · İstanbul β"]), [bad, "API 42 · İstanbul β"]);
  assert.deepEqual(await f.run(source, {}, "ja"), ["東京のサイトへようこそ", "API テスト"]);
  assert.deepEqual(await f.run(source, {}, "ko"), ["서울 漢字", "한국어 API"]);
  assert.deepEqual(await f.run(source, {}, "uk"), ["Читати", "Україна"]);
  assert.deepEqual(await f.run(source, {}, "unknown"), ["東京", "Δοκιμή"]);
  assert.deepEqual(await f.run(source, { scriptCheckOriginals: undefined }), [bad, good]);
  assert.equal(f.calls.length, 6);
});

test("failed optional provider response cannot discard good siblings or leak the response", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const f = fixture(t, [[bad, good], 400]);
  assert.deepEqual(await f.run(), [source[0], good]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.settled(), 2);
  assert.equal(logged.mock.callCount(), 0);
});

test("do not swallow revoked access or settlement failures during repair", async t => {
  const f = fixture(t, [[bad, good], [bad, good], [good]]);
  const spendControl = { beforeAttempt: async (...args: Parameters<typeof f.control.beforeAttempt>) => {
    if (f.calls.length === 1) throw new AiBudgetError("actor_revoked", "revoked");
    return f.control.beforeAttempt(...args);
  }};
  await assert.rejects(f.run(source, { spendControl }), /revoked/);
  const accounting = { beforeAttempt: async () => ({ zeroCost: true, maxOutputUnits: 500, settle: async () => {
    if (f.calls.length === 3) throw new Error("accounting 503");
  }}) };
  await assert.rejects(f.run(source, { spendControl: accounting }), /accounting 503/);
});

test("a price change before repair releases the unused approval without a dispatch", async t => {
  const f = fixture(t, [[bad, good]]);
  const receipts: unknown[] = [];
  let dispatches = 0;
  const spendControl = { beforeAttempt: async () => ({
    zeroCost: f.calls.length === 0, maxOutputUnits: 500,
    settle: async (usage?: unknown) => { receipts.push(usage); },
  }) };
  assert.deepEqual(await f.run(source, { spendControl, onProviderDispatch: () => { dispatches++; } }),
    [source[0], good]);
  assert.equal(dispatches, 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(receipts[1], { inputUnits: 0, outputUnits: 0 });
});

test("a tighter per-call cap during repair keeps the original and good siblings", async t => {
  const f = fixture(t, [[bad, good]]);
  const spendControl = { beforeAttempt: async (...args: Parameters<typeof f.control.beforeAttempt>) => {
    if (f.calls.length) throw new AiBudgetError("per_call_cap_exceeded", "test");
    return f.control.beforeAttempt(...args);
  }};
  assert.deepEqual(await f.run(source, { spendControl }), [source[0], good]);
  assert.equal(f.calls.length, 1);
});

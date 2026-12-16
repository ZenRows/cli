import { test } from "node:test";
import assert from "node:assert/strict";
import { buildParams, type FetchOptions } from "../src/adapters/protected-fetch.ts";
import { bodyCredits, normalizeInclude } from "../src/cli/commands/fetch.ts";
import { defaultConfig } from "../src/core/config.ts";
import { ToolkitError } from "../src/core/errors.ts";
import { scrape } from "../src/core/http.ts";

const cfg = defaultConfig();

function withFetch(res: () => Response, fn: () => Promise<void>): Promise<void> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => res()) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = orig;
  });
}

test("--include credits is sent as include=credits", () => {
  const opts: FetchOptions = { url: "https://x.com", include: normalizeInclude("credits") };
  assert.equal(buildParams(opts, cfg).include, "credits");
});

test("include is not sent by default", () => {
  assert.equal(buildParams({ url: "https://x.com" }, cfg).include, undefined);
});

test("--include rejects any value but credits", () => {
  for (const bad of ["html", "credits,html", "", "credits,", "Credits"]) {
    assert.throws(
      () => normalizeInclude(bad),
      (e: unknown) => e instanceof ToolkitError && e.code === "INVALID_USAGE",
      bad,
    );
  }
});

test("a screenshot with include is a JSON body, not binary", async () => {
  const wrapped = JSON.stringify({ content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"), encoding: "base64", credits: 5 });
  await withFetch(
    () => new Response(wrapped, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "x-request-credits": "5" } }),
    async () => {
      const r = await scrape("https://api.zenrows.com/v1/", "k", { url: "https://x", screenshot: true, include: "credits" });
      assert.equal(r.isBinary, false);
      assert.equal(r.body, wrapped);
      assert.equal(bodyCredits(r.body), 5);
      assert.equal(r.costCredits, 5);
    },
  );
});

test("bodyCredits is null for a body that is not include=credits", () => {
  for (const body of ["<html></html>", '{"title":"x"}', '{"code":"RESP002"}', "[1]", '{"credits":"5"}']) {
    assert.equal(bodyCredits(body), null, body);
  }
});

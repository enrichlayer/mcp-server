import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { readFileSync } from "node:fs";
import { allToolDefs, createToolHandler } from "../build/tools/registry.js";

const def = { name: "enrich_person_search", path: "/api/v2/search/person" };
const body = { results: [{ url: "https://example.com/in/jane" }] };
const bodyText = JSON.stringify(body, null, 2);

const realFetch = globalThis.fetch;
const realApiKey = process.env.ENRICH_LAYER_API_KEY;

beforeEach(() => {
  process.env.ENRICH_LAYER_API_KEY = "test-key";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realApiKey === undefined) delete process.env.ENRICH_LAYER_API_KEY;
  else process.env.ENRICH_LAYER_API_KEY = realApiKey;
});

function respondWith({ status = 200, payload = body, headers = {} }) {
  globalThis.fetch = async () =>
    new Response(JSON.stringify(payload), { status, headers });
}

async function callTool(onFailure) {
  return createToolHandler(def, onFailure)({ country: "US" });
}

test("legacy Person Profile tool and parameter copy explain freshness pricing", () => {
  const tool = allToolDefs.find(({ name }) => name === "enrich_person_profile");
  assert.equal(tool.path, "/api/v2/profile");
  assert.match(tool.description, /Base cost: 1 credit\./);
  assert.match(tool.description, /use_cache=if-present, there is no freshness surcharge/);
  assert.match(tool.description, /use_cache=if-recent adds 1 credit/);
  const cache = tool.schema.use_cache;
  assert.equal(cache.parse(undefined), undefined);
  assert.match(cache.description, /if-present costs 1 base credit; if-recent adds 1 credit/);
  for (const copy of [tool.description, cache.description]) {
    assert.match(copy, /If omitted, .*your account's configured freshness default/);
    assert.match(copy, /New accounts default to if-recent.*2 credits before optional enrichments/);
  }
});

test("README lists legacy Person Profile's base price and freshness surcharge", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /\| `enrich_person_profile` \| [^|]+ \| 1 base; \+1 with `use_cache=if-recent` \|/);
  assert.match(readme, /`use_cache=if-present` costs only the 1 base credit before optional enrichments/);
  assert.match(readme, /Omitting `use_cache` uses your account's configured freshness default/);
  assert.match(readme, /New accounts default to `if-recent`.*normally costs 2 credits before optional enrichments/);
});

test("a numeric cost header adds a second block with the credits charged", async () => {
  respondWith({ headers: { "x-enrichlayer-credit-cost": "3" } });

  const result = await callTool();

  assert.deepEqual(result, {
    content: [
      { type: "text", text: bodyText },
      { type: "text", text: "Credits charged for this call: 3" },
    ],
  });
});

test("a zero cost is reported as zero", async () => {
  respondWith({ headers: { "x-enrichlayer-credit-cost": "0" } });

  const result = await callTool();

  assert.deepEqual(result, {
    content: [
      { type: "text", text: bodyText },
      { type: "text", text: "Credits charged for this call: 0" },
    ],
  });
});

test("a response without the cost header returns only the API response", async () => {
  respondWith({});

  const result = await callTool();

  assert.deepEqual(result, { content: [{ type: "text", text: bodyText }] });
});

test("a cost header that is not a number returns only the API response", async () => {
  respondWith({ headers: { "x-enrichlayer-credit-cost": "n/a" } });

  const result = await callTool();

  assert.deepEqual(result, { content: [{ type: "text", text: bodyText }] });
});

test("an API error with the cost header reports the credits charged on its own line", async () => {
  respondWith({
    status: 400,
    payload: { message: "Invalid parameter" },
    headers: { "x-enrichlayer-credit-cost": "0" },
  });
  const reports = [];

  await assert.rejects(
    callTool((error, context) => reports.push({ message: error.message, context })),
    {
      name: "Error",
      message: "Enrich Layer API error 400: Invalid parameter\nCredits charged for this call: 0",
    },
  );
  assert.deepEqual(reports, [
    {
      message: "Enrich Layer API error 400: Invalid parameter\nCredits charged for this call: 0",
      context: { name: "enrich_person_search", path: "/api/v2/search/person" },
    },
  ]);
});

test("an API error without the cost header keeps the error text as it was", async () => {
  respondWith({ status: 404, payload: { message: "Not found" } });

  await assert.rejects(callTool(), {
    name: "Error",
    message: "Enrich Layer API error 404: Not found",
  });
});

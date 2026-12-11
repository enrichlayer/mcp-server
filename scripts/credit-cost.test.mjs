import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createToolHandler } from "../build/tools/registry.js";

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

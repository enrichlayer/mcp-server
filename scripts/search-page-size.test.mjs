import assert from "node:assert/strict";
import { test } from "node:test";
import { allToolDefs, createToolHandler } from "../build/tools/registry.js";

const searchTools = ["enrich_company_search", "enrich_person_search"];

const findTool = (name) => allToolDefs.find((def) => def.name === name);

async function sentParams(name, params) {
  const sent = [];
  const handler = createToolHandler(findTool(name), undefined, async (path, query) => {
    sent.push(query);
    return { results: [] };
  });
  await handler(params);
  return sent[0];
}

for (const name of searchTools) {
  test(`${name} asks for 10 results when page_size is left out`, async () => {
    const sent = await sentParams(name, { country: "US" });

    assert.deepEqual(sent, { country: "US", page_size: "10" });
  });

  test(`${name} asks for 10 results when page_size is empty`, async () => {
    const sent = await sentParams(name, { country: "US", page_size: "" });

    assert.deepEqual(sent, { country: "US", page_size: "10" });
  });

  test(`${name} keeps an explicit page_size`, async () => {
    const sent = await sentParams(name, { country: "US", page_size: "25" });

    assert.deepEqual(sent, { country: "US", page_size: "25" });
  });

  test(`${name} passes next_token through and still caps the next page at 10`, async () => {
    const sent = await sentParams(name, { next_token: "cursor-page-2" });

    assert.deepEqual(sent, { next_token: "cursor-page-2", page_size: "10" });
  });

  test(`${name} keeps an explicit page_size together with next_token`, async () => {
    const sent = await sentParams(name, { next_token: "cursor-page-2", page_size: "50" });

    assert.deepEqual(sent, { next_token: "cursor-page-2", page_size: "50" });
  });

  test(`${name} describes the default size, the price and the cost warning`, () => {
    const def = findTool(name);

    assert.equal(def.description.includes("Cost: 3 credits per URL returned."), true);
    assert.equal(def.description.includes("Returns 10 results per call by default (up to 30 credits); set page_size for more (max 100)."), true);
    assert.equal(def.description.includes("Before requesting more than 10, tell the user the expected cost."), true);
    assert.equal(def.schema.page_size.description.includes("Default 10. Each result costs 3 credits."), true);
  });
}

test("tools without a default send only what the caller passed", async () => {
  const sent = await sentParams("enrich_employee_list", { url: "https://example.com/company/acme" });

  assert.deepEqual(sent, { url: "https://example.com/company/acme" });
});

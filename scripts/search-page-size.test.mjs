import assert from "node:assert/strict";
import { test } from "node:test";
import { allToolDefs, createToolHandler } from "../build/tools/registry.js";

const searchTools = ["enrich_company_search", "enrich_person_search"];

const findTool = (name) => allToolDefs.find((def) => def.name === name);

async function sentParams(name, params) {
  const sent = [];
  const handler = createToolHandler(findTool(name), undefined, async (path, query) => {
    sent.push(query);
    return { data: { results: [] }, creditCost: null };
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
}

test("tools without a default send only what the caller passed", async () => {
  const sent = await sentParams("enrich_employee_list", { url: "https://example.com/company/acme" });

  assert.deepEqual(sent, { url: "https://example.com/company/acme" });
});

test("enrich_person_search describes the default size, the price and the cost warning", () => {
  const def = findTool("enrich_person_search");

  assert.equal(
    def.description,
    "Search for people by various criteria including name, location, education, role, company, and more. Returns professional network URLs. Cost: 3 credits per URL returned. Returns 10 results per call by default (up to 30 credits); set page_size for more (max 100). Before requesting more than 10, tell the user the expected cost. If more matches exist, the response includes total_result_count and a next_page URL — pass its next_token back in to page through the full set.",
  );
  assert.equal(def.schema.page_size.description, "Max results per call (1-100). Default 10. Each result costs 3 credits.");
  assert.equal("enrich_profiles" in def.schema, false);
  assert.equal("use_cache" in def.schema, false);
});

test("enrich_company_search describes the base price and the options that add to it", () => {
  const def = findTool("enrich_company_search");

  assert.equal(
    def.description,
    "Search for companies by various criteria including location, industry, size, funding, and more. Returns professional network URLs. Cost: 3 credits per URL returned; enrich_profiles=enrich adds 1 credit per result and use_cache=if-recent adds 1 or 2 credits per result depending on the plan. Returns 10 results per call by default (30 credits at the base cost); set page_size for more (max 100). Before requesting more than 10 or adding those options, tell the user the expected cost. If more matches exist, the response includes total_result_count and a next_page URL — pass its next_token back in to page through the full set.",
  );
  assert.equal(
    def.schema.page_size.description,
    "Max results per call (1-100, or 1-10 if enriched). Default 10. Each result costs at least 3 credits.",
  );
});

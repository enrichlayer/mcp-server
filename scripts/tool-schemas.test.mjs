import assert from "node:assert/strict";
import { test } from "node:test";
import { allToolDefs, createToolHandler } from "../build/tools/registry.js";

const findTool = (name) => allToolDefs.find((def) => def.name === name);

async function sentParams(name, params) {
  let sent;
  const handler = createToolHandler(findTool(name), undefined, async (_path, query) => {
    sent = query;
    return { data: {}, creditCost: null };
  });
  await handler(params);
  return sent;
}

const url = "https://example.com/company/acme";

test("enrich_employee_count reads from cache when only url is given", async () => {
  assert.deepEqual(await sentParams("enrich_employee_count", { url }), { url, use_cache: "if-present" });
});

test("enrich_employee_count keeps an explicit use_cache", async () => {
  const params = { url, use_cache: "if-recent", estimated_employee_count: "include" };

  assert.deepEqual(await sentParams("enrich_employee_count", params), params);
});

test("enrich_work_email does not accept a callback_url", () => {
  assert.deepEqual(Object.keys(findTool("enrich_work_email").schema), ["profile_url"]);
});

test("enrich_person_profile does not offer the deprecated skills parameter", () => {
  assert.equal("skills" in findTool("enrich_person_profile").schema, false);
});

test("list tools pass their pagination cursor through", async () => {
  assert.deepEqual(await sentParams("enrich_employee_list", { url, after: "c1" }), { url, after: "c1" });
  assert.deepEqual(await sentParams("enrich_job_search", { pagination: "c1" }), { pagination: "c1" });
  assert.ok("after" in findTool("enrich_employee_list").schema);
  assert.ok("pagination" in findTool("enrich_job_search").schema);
});

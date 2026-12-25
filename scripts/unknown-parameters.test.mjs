import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const requests = [];
const api = createHttpServer((req, res) => {
  requests.push(req.url);
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
process.env.ENRICH_LAYER_API_BASE_URL = `http://127.0.0.1:${api.address().port}`;
process.env.ENRICH_LAYER_API_KEY = "test-key";
const { createServer } = await import("../build/server.js");
const { allToolDefs } = await import("../build/tools/registry.js");

const client = new Client({ name: "test", version: "1.0.0" });

before(async () => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer().connect(serverSide), client.connect(clientSide)]);
});
beforeEach(() => {
  requests.length = 0;
});
after(async () => {
  await client.close();
  api.close();
});

test("a filter the tool does not have is refused by name, and no request is made", async () => {
  const result = await client.callTool({
    name: "enrich_person_search",
    arguments: { current_role_title: "VP Sales", current_company_country: "IN", current_company_employee_count_min: "40" },
  });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Unknown parameters: current_company_country, current_company_employee_count_min\. Nothing was looked up or charged\./);
  assert.deepEqual(requests, []);
});

test("every tool refuses an unknown parameter before any request", async () => {
  for (const { name } of allToolDefs) {
    const result = await client.callTool({ name, arguments: { no_such_parameter: "x" } });

    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /Unknown parameter: no_such_parameter\./, name);
  }
  assert.deepEqual(requests, []);
});

test("known parameters reach the API unchanged", async () => {
  const result = await client.callTool({ name: "enrich_person_search", arguments: { current_role_title: "VP Sales", country: "IN" } });

  assert.equal(result.isError, undefined);
  assert.deepEqual(requests, ["/api/v2/search/person?country=IN&current_role_title=VP+Sales&page_size=10"]);
});

test("a tool without parameters works with empty arguments", async () => {
  const result = await client.callTool({ name: "enrich_credit_balance", arguments: {} });

  assert.equal(result.isError, undefined);
  assert.equal(requests.length, 1);
});

test("the tool list tells clients that no other parameters are accepted", async () => {
  const { tools } = await client.listTools();

  assert.deepEqual(tools.filter((tool) => tool.inputSchema.additionalProperties !== false).map((tool) => tool.name), []);
});

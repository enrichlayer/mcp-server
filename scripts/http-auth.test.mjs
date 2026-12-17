import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { SignJWT } from "jose";

// http-server.js and verifier.js read these at import time.
process.env.AUTH_JWT_SECRET = "test-secret";
process.env.AUTH_BASE_URL = "https://mcp.example.com";
process.env.MCP_BASE_URL = "https://mcp.example.com";
const { startHttpServer } = await import("../build/http-server.js");

const METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";

const sentry = {
  enabled: false,
  captureStartupFailure() {},
  captureRequestFailure() {},
  async flush() {
    return true;
  },
  async shutdown() {},
};

let started;
let base;

before(async () => {
  started = await startHttpServer({ port: 0, sentry });
  if (!started.server.listening) await once(started.server, "listening");
  base = `http://127.0.0.1:${started.server.address().port}`;
});

after(() => started.shutdown());

function mint({ claims = { api_key: "test-key", scope: "api" }, subject = "client", expires = "1h", secret = "test-secret" } = {}) {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setExpirationTime(expires);
  if (subject) jwt.setSubject(subject);
  return jwt.sign(new TextEncoder().encode(secret));
}

function rpc(token, method, params = {}) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

const rejectedTokens = {
  garbage: async () => "abc",
  expired: () => mint({ expires: Math.floor(Date.now() / 1000) - 60 }),
  "signed with another secret": () => mint({ secret: "other-secret" }),
  "without sub": () => mint({ subject: null }),
  "without api_key": () => mint({ claims: { scope: "api" } }),
};

for (const [name, token] of Object.entries(rejectedTokens)) {
  test(`a token that is ${name} gets 401 with WWW-Authenticate`, async () => {
    const response = await rpc(await token(), "initialize");

    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, "invalid_token");
    const challenge = response.headers.get("www-authenticate");
    assert.match(challenge, /^Bearer error="invalid_token"/);
    assert.ok(challenge.includes(`resource_metadata="https://mcp.example.com${METADATA_PATH}"`));
  });
}

for (const path of [METADATA_PATH, "/.well-known/oauth-protected-resource"]) {
  test(`${path} names the connector URL as the resource`, async () => {
    const response = await fetch(`${base}${path}`);

    assert.equal(response.status, 200);
    assert.equal((await response.json()).resource, "https://mcp.example.com/mcp");
  });
}

for (const method of ["GET", "DELETE"]) {
  test(`${method} /mcp is 405 with Allow: POST`, async () => {
    const response = await fetch(`${base}/mcp`, { method });

    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  });
}

test("a valid token lists 25 tools, all annotated read-only and non-destructive", async () => {
  const response = await rpc(await mint(), "tools/list");

  assert.equal(response.status, 200);
  const event = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
  const { tools } = JSON.parse(event.slice("data: ".length)).result;
  assert.equal(tools.length, 25);
  for (const { name, annotations } of tools) {
    assert.deepEqual(
      [annotations.readOnlyHint, annotations.destructiveHint, annotations.openWorldHint],
      [true, false, true],
      name,
    );
  }
});

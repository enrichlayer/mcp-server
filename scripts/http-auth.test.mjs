import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const MCP_AUDIENCE = "https://mcp.example.com";
const API_AUDIENCE = "https://api.example.com";
const CLIENT_ID = "mcp client+:%&";
const CLIENT_SECRET = "generated secret+:%&";
const ENV_API_KEY = "environment-api-key-that-must-never-be-sent";
const TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const METADATA_PATH = "/.well-known/oauth-protected-resource/v2/mcp";

const signingKeys = await generateKeyPair("ES256");
const strangerKeys = await generateKeyPair("ES256");
const publicJwk = { ...(await exportJWK(signingKeys.publicKey)), kid: "issuer-key", alg: "ES256", use: "sig" };

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

const issuerState = { jwks: 200, exchange: () => undefined };
const exchanges = [];
const apiCalls = [];
let apiStatus = 200;

const issuerServer = await listen(async (req, res) => {
  const reply = (status, payload) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  if (req.url === "/.well-known/jwks.json") return reply(issuerState.jwks, { keys: issuerState.jwks === 200 ? [publicJwk] : "no" });
  if (req.url === "/token" && req.method === "POST") {
    const form = new URLSearchParams(await readBody(req));
    exchanges.push({ authorization: req.headers.authorization, form });
    const custom = issuerState.exchange();
    if (custom) return reply(custom.status, custom.body);
    return reply(200, { access_token: `rest-token-${exchanges.length}`, issued_token_type: TOKEN_TYPE, token_type: "Bearer", expires_in: 600 });
  }
  reply(404, { error: "not_found" });
});
const apiServer = await listen((req, res) => {
  apiCalls.push({ url: req.url, authorization: req.headers.authorization });
  res.writeHead(apiStatus, { "content-type": "application/json" });
  res.end(JSON.stringify(apiStatus === 200 ? { credits: 1 } : { message: "refused" }));
});
const issuerUrl = `http://127.0.0.1:${issuerServer.address().port}`;

// http-server.js and client.js read these when the server starts or loads.
process.env.AUTH_ISSUER = issuerUrl;
process.env.AUTH_MCP_AUDIENCE = MCP_AUDIENCE;
process.env.AUTH_API_AUDIENCE = API_AUDIENCE;
process.env.AUTH_MCP_CLIENT_ID = CLIENT_ID;
process.env.AUTH_MCP_CLIENT_SECRET = CLIENT_SECRET;
process.env.MCP_BASE_URL = "https://mcp.example.com";
process.env.ENRICH_LAYER_API_BASE_URL = `http://127.0.0.1:${apiServer.address().port}`;
process.env.ENRICH_LAYER_API_KEY = ENV_API_KEY;
const { startHttpServer } = await import("../build/http-server.js");
const { issuerConfig } = await import("../build/auth/issuer.js");

const reported = [];
const sentry = {
  enabled: false,
  captureStartupFailure() {},
  captureRequestFailure(error) {
    reported.push(error);
  },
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

after(async () => {
  await started.shutdown();
  issuerServer.closeAllConnections();
  apiServer.closeAllConnections();
  issuerServer.close();
  apiServer.close();
});

let tokenCount = 0;

function mint({ claims = {}, header = {}, key = signingKeys.privateKey, issuer = issuerUrl, audience = MCP_AUDIENCE, expires = "10m", grantId = "grant-1" } = {}) {
  const jwt = new SignJWT({ client_id: "client", grant_id: grantId, scope: "api", ...claims })
    .setProtectedHeader({ alg: "ES256", kid: "issuer-key", typ: "at+jwt", ...header })
    .setSubject("user-one")
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setJti(`jti-${++tokenCount}`)
    .setExpirationTime(expires);
  return jwt.sign(key);
}

function rpc(token, method, params = {}, path = "/v2/mcp") {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function result(response) {
  const event = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(event.slice("data: ".length)).result;
}

const credits = (token) => rpc(token, "tools/call", { name: "enrich_credit_balance", arguments: {} });

const rejectedTokens = {
  garbage: async () => "abc",
  expired: () => mint({ expires: Math.floor(Date.now() / 1000) - 60 }),
  "signed with another key": () => mint({ key: strangerKeys.privateKey }),
  "from another issuer": () => mint({ issuer: "https://other.example.com" }),
  "for another audience": () => mint({ audience: "https://other.example.com" }),
  "of another type": () => mint({ header: { typ: "JWT" } }),
  "without a key id": () => mint({ header: { kid: undefined } }),
  "without a grant id": () => mint({ claims: { grant_id: undefined } }),
  "signed with HS256": () => new SignJWT({ api_key: "key", scope: "api" }).setProtectedHeader({ alg: "HS256" }).setSubject("client").setExpirationTime("1h").sign(new TextEncoder().encode("test-secret")),
  "with alg none": () => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"sub":"user-one"}').toString("base64url")}.`,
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

test("the metadata document names the connector URL as the resource and the issuer as the authorization server", async () => {
  const response = await fetch(`${base}${METADATA_PATH}`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    resource: "https://mcp.example.com/v2/mcp",
    authorization_servers: [issuerUrl],
    scopes_supported: ["api"],
    resource_name: "Enrich Layer MCP Server (v2)",
    resource_documentation: "https://enrichlayer.com/docs",
  });
});

test("the root metadata document and the old path are not served", async () => {
  const root = await fetch(`${base}/.well-known/oauth-protected-resource`);
  const old = await rpc(await mint(), "initialize", {}, "/mcp");

  assert.equal(root.status, 404);
  assert.equal(old.status, 404);
});

for (const method of ["GET", "DELETE"]) {
  test(`${method} /v2/mcp is 405 with Allow: POST`, async () => {
    const response = await fetch(`${base}/v2/mcp`, { method });

    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  });
}

test("a valid token lists 25 tools, all annotated read-only and non-destructive, without an exchange", async () => {
  const exchangesBefore = exchanges.length;
  const response = await rpc(await mint(), "tools/list");

  assert.equal(response.status, 200);
  const { tools } = await result(response);
  assert.equal(tools.length, 25);
  for (const { name, annotations } of tools) {
    assert.deepEqual(
      [annotations.readOnlyHint, annotations.destructiveHint, annotations.openWorldHint],
      [true, false, true],
      name,
    );
  }
  assert.equal(exchanges.length, exchangesBefore);
});

test("a tool call exchanges the token once and calls the API with the exchanged token, never the API key", async () => {
  const token = await mint({ grantId: "grant-cache" });
  const exchangesBefore = exchanges.length;
  const callsBefore = apiCalls.length;

  await result(await credits(token));
  await result(await credits(token));

  assert.equal(exchanges.length, exchangesBefore + 1);
  const exchange = exchanges.at(-1);
  assert.equal(exchange.authorization, `Basic ${Buffer.from("mcp+client%2B%3A%25%26:generated+secret%2B%3A%25%26").toString("base64")}`);
  assert.equal(exchange.form.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange");
  assert.equal(exchange.form.get("subject_token"), token);
  assert.equal(exchange.form.get("audience"), API_AUDIENCE);
  assert.deepEqual(
    apiCalls.slice(callsBefore),
    [
      { url: "/api/v2/credit-balance", authorization: `Bearer rest-token-${exchanges.length}` },
      { url: "/api/v2/credit-balance", authorization: `Bearer rest-token-${exchanges.length}` },
    ],
  );
});

test("two grants do not share an exchanged token", async () => {
  const exchangesBefore = exchanges.length;

  await result(await credits(await mint({ grantId: "grant-a" })));
  await result(await credits(await mint({ grantId: "grant-b" })));

  assert.equal(exchanges.length, exchangesBefore + 2);
});

test("a revoked grant tells the user to sign in again, does not call the API and is not reported", async () => {
  issuerState.exchange = () => ({ status: 400, body: { error: "invalid_grant" } });
  const callsBefore = apiCalls.length;
  const reportedBefore = reported.length;

  try {
    const { content, isError } = await result(await credits(await mint({ grantId: "grant-revoked" })));

    assert.equal(isError, true);
    assert.equal(content[0].text, "Your Enrich Layer sign-in is no longer valid. Disconnect and reconnect the connector to sign in again.");
    assert.equal(apiCalls.length, callsBefore);
    assert.equal(reported.length, reportedBefore);
  } finally {
    issuerState.exchange = () => undefined;
  }
});

test("a failed exchange is reported and never answered with the API key", async () => {
  issuerState.exchange = () => ({ status: 500, body: { error: "server_error" } });
  const callsBefore = apiCalls.length;
  const reportedBefore = reported.length;

  try {
    const { content, isError } = await result(await credits(await mint({ grantId: "grant-failed" })));

    assert.equal(isError, true);
    assert.equal(content[0].text, "The sign-in service refused the token exchange (HTTP 500, server_error)");
    assert.equal(apiCalls.length, callsBefore);
    assert.equal(reported.length, reportedBefore + 1);
  } finally {
    issuerState.exchange = () => undefined;
  }
});

test("an API 401 asks the user to sign in again, is not reported and drops the cached exchange", async () => {
  const token = await mint({ grantId: "grant-401" });
  const exchangesBefore = exchanges.length;
  const reportedBefore = reported.length;
  apiStatus = 401;

  try {
    const { content, isError } = await result(await credits(token));

    assert.equal(isError, true);
    assert.equal(content[0].text, "Your Enrich Layer sign-in is no longer valid. Disconnect and reconnect the connector to sign in again.");
    assert.equal(reported.length, reportedBefore);
  } finally {
    apiStatus = 200;
  }
  await result(await credits(token));
  assert.equal(exchanges.length, exchangesBefore + 2);
});

test("an unreachable key set is a server error and not an invalid token", async () => {
  const { ServerError } = await import("@modelcontextprotocol/sdk/server/auth/errors.js");
  const { tokenVerifier } = await import("../build/auth/token.js");
  const verifier = tokenVerifier(issuerConfig());
  issuerState.jwks = 503;

  try {
    await assert.rejects(verifier.verifyAccessToken(await mint()), ServerError);
  } finally {
    issuerState.jwks = 200;
  }
});

test("the issuer settings are all required and the issuer must not end with a slash", () => {
  const settings = {
    AUTH_ISSUER: "https://auth.example.com",
    AUTH_MCP_AUDIENCE: MCP_AUDIENCE,
    AUTH_API_AUDIENCE: API_AUDIENCE,
    AUTH_MCP_CLIENT_ID: CLIENT_ID,
    AUTH_MCP_CLIENT_SECRET: CLIENT_SECRET,
  };

  assert.throws(() => issuerConfig({}), /missing: AUTH_ISSUER, AUTH_MCP_AUDIENCE, AUTH_API_AUDIENCE, AUTH_MCP_CLIENT_ID, AUTH_MCP_CLIENT_SECRET/);
  assert.throws(() => issuerConfig({ ...settings, AUTH_MCP_CLIENT_SECRET: "" }), /missing: AUTH_MCP_CLIENT_SECRET\./);
  assert.throws(() => issuerConfig({ ...settings, AUTH_ISSUER: "https://auth.example.com/" }), /must not end with a slash/);
  assert.throws(() => issuerConfig({ ...settings, AUTH_ISSUER: "http://auth.example.com" }), /must be an https URL/);
  assert.equal(issuerConfig(settings).issuer, "https://auth.example.com");
});

test("the server refuses to start when MCP_BASE_URL ends with a slash", async () => {
  process.env.MCP_BASE_URL = "https://mcp.example.com/";

  try {
    await assert.rejects(startHttpServer({ port: 0, sentry }), { message: "MCP_BASE_URL must not end with a slash: https://mcp.example.com/" });
  } finally {
    process.env.MCP_BASE_URL = "https://mcp.example.com";
  }
});

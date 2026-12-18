import { createRequire } from "node:module";
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import type { Express, NextFunction, Request, Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createServer } from "./server.js";
import { SignInRequiredError } from "./client.js";
import { authContext } from "./auth/context.js";
import { tokenExchanger } from "./auth/exchange.js";
import { issuerConfig } from "./auth/issuer.js";
import { tokenCredentials, tokenVerifier } from "./auth/token.js";
import {
  createMcpSentry,
  safeErrorForLog,
  type McpSentry,
} from "./sentry.js";

const { version } = createRequire(import.meta.url)("../package.json") as {
  version: string;
};

const MCP_PATH = "/v2/mcp";
const RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;
const HTTP_SHUTDOWN_TIMEOUT_MS = 2_000;

interface HttpErrorLike {
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
}

function errorStatus(error: unknown): number {
  if (!error || typeof error !== "object") {
    return 500;
  }
  const candidate = error as HttpErrorLike;
  if (typeof candidate.status === "number") {
    return candidate.status;
  }
  if (typeof candidate.statusCode === "number") {
    return candidate.statusCode;
  }
  return 500;
}

function isMalformedJson(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      (error as HttpErrorLike).type === "entity.parse.failed",
  );
}

export function createHttpApp(sentry: McpSentry): Express {
  const issuer = issuerConfig();
  const mcpBaseUrl = process.env.MCP_BASE_URL?.trim();
  if (!mcpBaseUrl) throw new Error("Set MCP_BASE_URL to the public address of this server, without a trailing slash.");
  if (mcpBaseUrl.endsWith("/")) throw new Error(`MCP_BASE_URL must not end with a slash: ${mcpBaseUrl}`);
  const exchanger = tokenExchanger(issuer);
  const app = createMcpExpressApp({ host: "0.0.0.0" });

  // RFC 9728: the document of this path only; the root document belongs to another server on the same host.
  app.get(RESOURCE_METADATA_PATH, (_req, res) => {
    res.json({
      // Must equal the URL the user enters in Claude, path included.
      resource: `${mcpBaseUrl}${MCP_PATH}`,
      authorization_servers: [issuer.issuer],
      scopes_supported: ["api"],
      resource_name: "Enrich Layer MCP Server (v2)",
      resource_documentation: "https://enrichlayer.com/docs",
    });
  });

  app.post(
    MCP_PATH,
    requireBearerAuth({
      verifier: tokenVerifier(issuer),
      requiredScopes: ["api"],
      resourceMetadataUrl: `${mcpBaseUrl}${RESOURCE_METADATA_PATH}`,
    }),
    async (req, res) => {
      try {
        const credentials = tokenCredentials(req.auth!, exchanger);
        await authContext.run({ credentials }, async () => {
          try {
            const server = createServer({
              onToolFailure: (error, tool) => {
                // A revoked grant is a matter for the user, not a fault of this server.
                if (error instanceof SignInRequiredError) return;
                sentry.captureRequestFailure(error, {
                  method: req.method,
                  path: req.path,
                  component: `tool:${tool.name}`,
                });
              },
            });
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: undefined, // stateless mode
            });
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
          } catch (error) {
            sentry.captureRequestFailure(error, {
              method: req.method,
              path: req.path,
              statusCode: 500,
            });
            console.error("Error handling MCP request:", safeErrorForLog(error));
            if (!res.headersSent) {
              res.status(500).json({
                jsonrpc: "2.0",
                error: { code: -32603, message: "Internal server error" },
                id: null,
              });
            }
          }
        });
      } catch (error) {
        sentry.captureRequestFailure(error, {
          method: req.method,
          path: req.path,
          statusCode: 500,
        });
        console.error("Error preparing MCP request:", safeErrorForLog(error));
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    },
  );

  // Stateless mode has no stream to open (GET) and no session to end (DELETE).
  const methodNotAllowed = (_req: Request, res: Response): void => {
    res.status(405).set("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST." },
      id: null,
    });
  };
  app.get(MCP_PATH, methodNotAllowed);
  app.delete(MCP_PATH, methodNotAllowed);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", server: "enrich-layer-mcp", version });
  });

  app.use(
    (
      error: unknown,
      req: Request,
      res: Response,
      _next: NextFunction,
    ) => {
      const status = errorStatus(error);
      if (status >= 400 && status < 500) {
        if (!res.headersSent) {
          res.status(status).json({
            jsonrpc: "2.0",
            error: {
              code: isMalformedJson(error) ? -32700 : -32600,
              message: isMalformedJson(error) ? "Parse error" : "Invalid request",
            },
            id: null,
          });
        }
        return;
      }
      sentry.captureRequestFailure(error, {
        method: req.method,
        path: req.path,
        statusCode: status,
      });
      console.error("Unhandled MCP request error:", safeErrorForLog(error));
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    },
  );

  return app;
}

export interface HttpServerOptions {
  port?: number;
  sentry?: McpSentry;
}

export interface StartedHttpServer {
  server: Server;
  sentry: McpSentry;
  shutdown(): Promise<void>;
}

export async function startHttpServer(
  options: HttpServerOptions = {},
): Promise<StartedHttpServer> {
  const sentry = options.sentry ?? createMcpSentry();
  const port = options.port ?? parseInt(process.env.PORT || "3000", 10);

  let server: Server;
  try {
    const app = createHttpApp(sentry);
    server = app.listen(port, "0.0.0.0", () => {
      console.log(`Enrich Layer MCP HTTP server listening on port ${port}`);
    });
  } catch (error) {
    sentry.captureStartupFailure(error, "startup");
    console.error("Unable to start Enrich Layer MCP HTTP server:", safeErrorForLog(error));
    await sentry.shutdown();
    throw error;
  }

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);

    if (server.listening) {
      await new Promise<void>((resolve) => {
        let resolved = false;
        const finish = (): void => {
          if (resolved) {
            return;
          }
          resolved = true;
          clearTimeout(forceCloseTimer);
          resolve();
        };
        const forceCloseTimer = setTimeout(() => {
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
          finish();
        }, HTTP_SHUTDOWN_TIMEOUT_MS);
        server.close(() => finish());
      });
    }
    await sentry.shutdown();
  };

  const onSignal = (): void => {
    void shutdown().catch((error) => {
      sentry.captureStartupFailure(error, "shutdown");
      console.error("Enrich Layer MCP HTTP server shutdown failed:", safeErrorForLog(error));
      process.exitCode = 1;
    });
  };

  server.once("error", (error) => {
    sentry.captureStartupFailure(error, "listen");
    console.error("Enrich Layer MCP HTTP server failed:", safeErrorForLog(error));
    process.exitCode = 1;
    void shutdown().catch((shutdownError) => {
      sentry.captureStartupFailure(shutdownError, "shutdown");
      console.error(
        "Enrich Layer MCP HTTP server shutdown failed:",
        safeErrorForLog(shutdownError),
      );
      process.exitCode = 1;
    });
  });

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  return { server, sentry, shutdown };
}

const isMainModule =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) {
  try {
    await startHttpServer();
  } catch {
    process.exitCode = 1;
  }
}

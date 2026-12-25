import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape } from "zod";
import { type ApiResult, creditsChargedLine, makeRequest } from "../client.js";
import { toolDefs as companyToolDefs } from "./company.js";
import { toolDefs as personToolDefs } from "./person.js";
import { toolDefs as contactToolDefs } from "./contact.js";
import { toolDefs as schoolToolDefs } from "./school.js";
import { toolDefs as jobToolDefs } from "./job.js";
import { toolDefs as searchToolDefs } from "./search.js";
import { toolDefs as metaToolDefs } from "./meta.js";

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  /** REST endpoint the tool wraps — must exist in spec/enrichlayer-api.yaml (checked by npm run check:spec) */
  path: string;
  schema: ZodRawShape;
  /** Values sent to the API when the caller leaves the parameter out or empty */
  defaults?: Record<string, string>;
}

export interface ToolFailureContext {
  name: string;
  path: string;
}

export type ToolFailureReporter = (
  error: unknown,
  context: ToolFailureContext,
) => void;

type ToolRequester = (
  path: string,
  params: Record<string, string | undefined>,
) => Promise<ApiResult>;

export const allToolDefs: ToolDef[] = [
  ...companyToolDefs,
  ...personToolDefs,
  ...contactToolDefs,
  ...schoolToolDefs,
  ...jobToolDefs,
  ...searchToolDefs,
  ...metaToolDefs,
];

function withDefaults(
  params: Record<string, string | undefined>,
  defaults: Record<string, string> = {},
) {
  const filled = { ...params };
  for (const [key, value] of Object.entries(defaults)) {
    if (filled[key] === undefined || filled[key] === "") filled[key] = value;
  }
  return filled;
}

export function createToolHandler(
  def: Pick<ToolDef, "name" | "path" | "defaults">,
  onFailure?: ToolFailureReporter,
  request: ToolRequester = makeRequest,
) {
  return async (params: Record<string, string | undefined>) => {
    try {
      const { data, creditCost } = await request(def.path, withDefaults(params, def.defaults));
      const content = [{ type: "text" as const, text: JSON.stringify(data, null, 2) }];
      if (creditCost !== null) {
        content.push({ type: "text" as const, text: creditsChargedLine(creditCost) });
      }
      return { content };
    } catch (error) {
      try {
        onFailure?.(error, { name: def.name, path: def.path });
      } catch {
        // Reporting must never change the tool failure returned to the MCP client.
      }
      throw error;
    }
  };
}

/** Refuses parameters the tool does not have: dropping one would run, and charge for, a different query than the caller asked for. */
function strictSchema(shape: ZodRawShape) {
  return z
    .object(shape, {
      errorMap: (issue, ctx) => ({
        message:
          issue.code === z.ZodIssueCode.unrecognized_keys
            ? `Unknown parameter${issue.keys.length > 1 ? "s" : ""}: ${issue.keys.join(", ")}. Nothing was looked up or charged.`
            : ctx.defaultError,
      }),
    })
    .strict();
}

export function registerAll(server: McpServer, onFailure?: ToolFailureReporter) {
  for (const def of allToolDefs) {
    server.registerTool(
      def.name,
      {
        description: def.description,
        inputSchema: strictSchema(def.schema),
        annotations: { title: def.title, readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      createToolHandler(def, onFailure),
    );
  }
}

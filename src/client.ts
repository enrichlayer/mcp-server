import { getCurrentCredentials } from "./auth/context.js";

const BASE_URL = process.env.ENRICH_LAYER_API_BASE_URL || "https://enrichlayer.com";
const TIMEOUT_MS = 30_000;
const CREDIT_COST_HEADER = "x-enrichlayer-credit-cost";

export interface ApiResult {
  data: unknown;
  creditCost: number | null;
}

/** The signed-in user's grant is gone or was refused; they have to sign in again. Not a fault of this server. */
export class SignInRequiredError extends Error {
  constructor() {
    super("Your Enrich Layer sign-in is no longer valid. Disconnect and reconnect the connector to sign in again.");
    this.name = "SignInRequiredError";
  }
}

export function creditsChargedLine(creditCost: number): string {
  return `Credits charged for this call: ${creditCost}`;
}

function readCreditCost(headers: Headers): number | null {
  const raw = headers.get(CREDIT_COST_HEADER);
  if (raw === null || raw.trim() === "") return null;
  const cost = Number(raw);
  return Number.isFinite(cost) ? cost : null;
}

export async function makeRequest(
  path: string,
  params: Record<string, string | undefined>,
): Promise<ApiResult> {
  // A signed-in request never falls back to the API key of the environment.
  const credentials = getCurrentCredentials();
  let authorization: string;
  if (credentials) {
    authorization = await credentials.authorization();
  } else {
    const apiKey = process.env.ENRICH_LAYER_API_KEY;
    if (!apiKey) {
      throw new Error(
        "ENRICH_LAYER_API_KEY environment variable is not set. " +
          "Get your API key at https://enrichlayer.com/dashboard?utm_source=mcp&utm_medium=integration&utm_campaign=dashboard",
      );
    }
    authorization = `Bearer ${apiKey}`;
  }

  // Build query string, skipping empty values
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      qs.set(key, value);
    }
  }

  const url = `${BASE_URL}${path}${qs.toString() ? `?${qs.toString()}` : ""}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: authorization,
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    const body = await response.text();
    const creditCost = readCreditCost(response.headers);

    if (!response.ok) {
      if (credentials && (response.status === 401 || response.status === 403)) {
        credentials.rejected(authorization);
      }
      if (credentials && response.status === 401) throw new SignInRequiredError();
      let detail = body;
      try {
        const parsed = JSON.parse(body);
        detail = parsed.message || parsed.error || body;
      } catch {
        // use raw body
      }
      const message = `Enrich Layer API error ${response.status}: ${detail}`;
      throw new Error(
        creditCost === null ? message : `${message}\n${creditsChargedLine(creditCost)}`,
      );
    }

    return { data: JSON.parse(body), creditCost };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Enrich Layer API request timed out after ${TIMEOUT_MS / 1000}s`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

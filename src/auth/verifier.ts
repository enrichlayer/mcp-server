import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { errors as joseErrors, jwtVerify } from "jose";

interface TokenExtra {
  api_key: string;
}

const AUTH_JWT_SECRET = new TextEncoder().encode(process.env.AUTH_JWT_SECRET);

if (!process.env.AUTH_JWT_SECRET) {
  console.warn(
    "WARNING: AUTH_JWT_SECRET is not set — JWT verification will fail",
  );
}

export async function verifyAccessToken(token: string): Promise<AuthInfo> {
  const { payload } = await jwtVerify(token, AUTH_JWT_SECRET, {
    algorithms: ["HS256"],
  }).catch((error: unknown) => {
    // The SDK middleware answers 401 only for InvalidTokenError; anything else
    // becomes a 500, and clients refresh a token only on a 401.
    if (error instanceof joseErrors.JWTExpired) {
      throw new InvalidTokenError("Access token has expired");
    }
    if (error instanceof joseErrors.JOSEError) {
      throw new InvalidTokenError("Access token is invalid");
    }
    throw error;
  });

  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new InvalidTokenError("Access token is missing the sub claim");
  }
  if (typeof payload.api_key !== "string" || !payload.api_key) {
    throw new InvalidTokenError("Access token is missing the api_key claim");
  }

  return {
    token,
    clientId: payload.sub,
    scopes: typeof payload.scope === "string" ? payload.scope.split(" ") : [],
    expiresAt: payload.exp,
    extra: {
      api_key: payload.api_key,
    },
  };
}

export function getApiKey(auth: AuthInfo): string {
  const extra = auth.extra as TokenExtra | undefined;
  if (!extra?.api_key) {
    throw new Error("Missing api_key in access token");
  }
  return extra.api_key;
}

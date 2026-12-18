import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidTokenError, OAuthError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, errors, jwtVerify, type JWTPayload } from "jose";
import { SignInRequiredError } from "../client.js";
import type { RequestCredentials } from "./context.js";
import { TokenExchangeError, type TokenExchanger } from "./exchange.js";
import { issuerEndpoint, type IssuerConfig } from "./issuer.js";

const CLAIMS = ["sub", "client_id", "grant_id", "scope", "exp", "iat", "jti"];
const STRING_CLAIMS = ["sub", "client_id", "grant_id", "scope", "jti"] as const;
const INVALID = "The access token is invalid or has expired";

function issuerUnavailable(): ServerError {
  return new ServerError("The signing keys of the sign-in service are unavailable");
}

function isKeySet(text: string): boolean {
  try {
    const { keys } = JSON.parse(text) as { keys?: unknown };
    return Array.isArray(keys) && keys.every((key) => key !== null && typeof key === "object" && !Array.isArray(key));
  } catch {
    return false;
  }
}

/**
 * Verifies the ES256 access tokens of the sign-in service. Any other
 * algorithm, `none` included, is refused before a key is looked up.
 */
export function tokenVerifier(config: IssuerConfig): OAuthTokenVerifier {
  const keys = createRemoteJWKSet(issuerEndpoint(config, "/.well-known/jwks.json"), {
    // An outage of the sign-in service is a server error, not an invalid token,
    // so clients keep their valid credentials instead of signing in again.
    [customFetch]: async (url, init) => {
      let response: Response;
      let text: string;
      try {
        response = await fetch(url, init);
        text = await response.text();
      } catch {
        throw issuerUnavailable();
      }
      if (response.status !== 200 || !isKeySet(text)) throw issuerUnavailable();
      return new Response(text, { status: 200 });
    },
  });
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let header: ReturnType<typeof decodeProtectedHeader>;
      try {
        header = decodeProtectedHeader(token);
      } catch {
        throw new InvalidTokenError(INVALID);
      }
      // A key id is required so a key rotation can never make two issuer keys candidates.
      if (header.alg !== "ES256" || typeof header.kid !== "string" || !header.kid) throw new InvalidTokenError(INVALID);
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          algorithms: ["ES256"],
          typ: "at+jwt",
          issuer: config.issuer,
          audience: config.mcpAudience,
          requiredClaims: CLAIMS,
        }));
      } catch (error) {
        if (error instanceof OAuthError) throw error;
        if (error instanceof errors.JWKSTimeout) throw issuerUnavailable();
        throw new InvalidTokenError(INVALID);
      }
      for (const name of STRING_CLAIMS) {
        if (typeof payload[name] !== "string" || !payload[name]) throw new InvalidTokenError(`The access token has no usable ${name} claim`);
      }
      return {
        token,
        clientId: payload.client_id as string,
        scopes: (payload.scope as string).split(" ").filter(Boolean),
        expiresAt: payload.exp,
        extra: { grantId: payload.grant_id as string },
      };
    },
  };
}

/**
 * The credentials for REST calls made for one verified token: the token
 * exchanged for the REST API. A failed exchange fails the call; it is never
 * answered with an API key instead.
 */
export function tokenCredentials(authInfo: AuthInfo, exchanger: TokenExchanger): RequestCredentials {
  const grantId = authInfo.extra?.grantId as string;
  return {
    async authorization() {
      try {
        return `Bearer ${await exchanger.accessToken(authInfo.token, grantId)}`;
      } catch (error) {
        if (error instanceof TokenExchangeError && error.isGrantRefused) throw new SignInRequiredError();
        throw error;
      }
    },
    rejected(authorization) {
      if (authorization.startsWith("Bearer ")) exchanger.forget(authInfo.token, grantId, authorization.slice("Bearer ".length));
    },
  };
}

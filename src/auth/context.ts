import { AsyncLocalStorage } from "node:async_hooks";

/** The Authorization header for the REST calls made on behalf of one signed-in request. */
export interface RequestCredentials {
  authorization(): Promise<string>;
  /** Called with a header the API refused, so a cached exchange of it is not served again. */
  rejected(authorization: string): void;
}

interface AuthContext {
  credentials: RequestCredentials;
}

export const authContext = new AsyncLocalStorage<AuthContext>();

export function getCurrentCredentials(): RequestCredentials | undefined {
  return authContext.getStore()?.credentials;
}

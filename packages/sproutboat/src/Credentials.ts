import { Credentials } from "@distilled.cloud/sproutboat";
import { lazyCredentials } from "alchemy/Auth/Resolve";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  SPROUTBOAT_AUTH_PROVIDER_NAME,
  type SproutboatResolvedCredentials,
} from "./AuthProvider.ts";

export {
  Credentials,
  CredentialsFromEnv,
  DEFAULT_BASE_URL,
  type Config as CredentialsConfig,
} from "@distilled.cloud/sproutboat";

/**
 * Build a `Credentials` layer that resolves Sproutboat credentials through
 * the Alchemy auth provider, using the configured profile (`default`, or
 * `ALCHEMY_PROFILE`).
 *
 * Maps onto `@distilled.cloud/sproutboat`'s `{ apiKey, baseUrl }` shape.
 */
export const fromAuthProvider = () =>
  Layer.effect(
    Credentials,
    // `Credentials` has no error channel: a failed resolution dies, and the
    // engine reports it as `CredentialsRequired`.
    lazyCredentials<SproutboatResolvedCredentials>()(SPROUTBOAT_AUTH_PROVIDER_NAME, (creds) => ({
      apiKey: creds.apiKey,
      baseUrl: creds.baseUrl,
    })).pipe(Effect.map(Effect.orDie)),
  );

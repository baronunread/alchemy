import { DEFAULT_BASE_URL } from "@distilled.cloud/sproutboat/Credentials";
import { getEnv, getEnvRedactedRequired } from "alchemy/Auth/Env";
import {
  makeStoredAuthProvider,
  storedSecret,
  storedValueText,
  type StoredAuthConfig,
} from "alchemy/Auth/StoredAuthProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export const SPROUTBOAT_AUTH_PROVIDER_NAME = "Sproutboat";
export const SPROUTBOAT_API_KEY_ENV = "SPROUTBOAT_API_KEY";
export const SPROUTBOAT_BASE_URL_ENV = "SPROUTBOAT_BASE_URL";

export type SproutboatAuthConfig = StoredAuthConfig;

export type SproutboatResolvedCredentials = {
  type: "apiKey";
  apiKey: Redacted.Redacted<string>;
  baseUrl: string;
  source: { type: SproutboatAuthConfig["method"] | "env"; details?: string };
};

const sproutboatAuth = makeStoredAuthProvider<SproutboatResolvedCredentials>({
  provider: SPROUTBOAT_AUTH_PROVIDER_NAME,
  fields: [
    { name: "apiKey", label: "Sproutboat team API key", secret: true },
    {
      name: "baseUrl",
      label: "Sproutboat API endpoint",
      optional: true,
      placeholder: DEFAULT_BASE_URL,
    },
  ],
  toResolved: (values) => ({
    type: "apiKey",
    apiKey: storedSecret(values.apiKey) ?? Redacted.make(""),
    baseUrl: trimSlash(storedValueText(values.baseUrl) ?? DEFAULT_BASE_URL),
    source: { type: "stored" },
  }),
  readEnvironment: Effect.all({
    apiKey: getEnvRedactedRequired(SPROUTBOAT_API_KEY_ENV),
    baseUrl: getEnv(SPROUTBOAT_BASE_URL_ENV),
  }).pipe(
    Effect.map(({ apiKey, baseUrl }) => ({
      type: "apiKey" as const,
      apiKey,
      baseUrl: trimSlash(baseUrl ?? DEFAULT_BASE_URL),
      source: {
        type: "env" as const,
        details: baseUrl
          ? `${SPROUTBOAT_API_KEY_ENV}, ${SPROUTBOAT_BASE_URL_ENV}`
          : SPROUTBOAT_API_KEY_ENV,
      },
    })),
  ),
  environment: [
    { name: SPROUTBOAT_API_KEY_ENV, required: true, secret: true },
    { name: SPROUTBOAT_BASE_URL_ENV, required: false },
  ],
});

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/**
 * Layer that registers the Sproutboat auth provider into the
 * `AuthProviders` registry.
 *
 * Auth is a team API key (`sbk_…`, Settings → API keys in the Sproutboat
 * dashboard), read from `SPROUTBOAT_API_KEY` in CI or stored in an Alchemy
 * profile with `alchemy profile edit --add Sproutboat`. The key needs the
 * grants of the Deploy preset: `app: read, write, delete_own` and
 * `secret: list, write`. `delete_own` deletes only the apps the same key
 * created, so `alchemy destroy` of an app another key created (a rotated key,
 * an adopted app) fails with `Forbidden` unless the key holds `app:delete`
 * (the Admin preset). An optional `SPROUTBOAT_BASE_URL` points at another
 * Sproutboat Cloud, and `SPROUTBOAT_APP_DOMAIN` the domain it serves apps under
 * (default `sproutboat.app`).
 */
export const SproutboatAuth = sproutboatAuth.layer;

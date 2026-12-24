import { DEFAULT_BASE_URL } from "@distilled.cloud/sproutboat/Credentials";
import { AuthError } from "alchemy/Auth/AuthProvider";
import { getEnv, getEnvRedacted } from "alchemy/Auth/Env";
import {
  makeStoredAuthProvider,
  storedSecret,
  type StoredAuthConfig,
} from "alchemy/Auth/StoredAuthProvider";
import { reveal } from "alchemy/Util/Redaction";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export const SPROUTBOAT_AUTH_PROVIDER_NAME = "Sproutboat";
/** Team API key: the name the SDK and the docs use. */
export const SPROUTBOAT_API_KEY_ENV = "SPROUTBOAT_API_KEY";
/** Other names a team API key is read from, in order, when {@link SPROUTBOAT_API_KEY_ENV} is unset. */
export const SPROUTBOAT_API_KEY_ENV_ALIASES = ["SPROUTBOAT_API_TOKEN", "SPROUTBOAT_TOKEN"] as const;
/** API endpoint of another Sproutboat Cloud. */
export const SPROUTBOAT_BASE_URL_ENV = "SPROUTBOAT_BASE_URL";
/** Another name for {@link SPROUTBOAT_BASE_URL_ENV}, the one the Sproutboat CLI uses. */
export const SPROUTBOAT_BASE_URL_ENV_ALIASES = ["SPROUTBOAT_API_URL"] as const;
/**
 * The team slug the key must belong to. Optional for a deploy; the live tests
 * require it and refuse to touch a team it does not name, so a staging or
 * production key can never run the suite by accident.
 */
export const SPROUTBOAT_TEAM_ENV = "SPROUTBOAT_TEAM";

export type SproutboatAuthConfig = StoredAuthConfig;

export type SproutboatResolvedCredentials = {
  type: "apiKey";
  apiKey: Redacted.Redacted<string>;
  baseUrl: string;
  source: { type: SproutboatAuthConfig["method"] | "env"; details?: string };
};

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/**
 * The first non-empty value of `names`, through `read`, with the name it came
 * from. Environment aliases resolve here, not in three separate branches.
 */
const firstEnv = <A>(
  names: ReadonlyArray<string>,
  read: (name: string) => Effect.Effect<A | undefined, AuthError>,
) =>
  Effect.gen(function* () {
    for (const name of names) {
      const value = yield* read(name);
      if (value !== undefined && value !== "") return { name, value };
    }
    return undefined;
  });

const readApiKey = firstEnv(
  [SPROUTBOAT_API_KEY_ENV, ...SPROUTBOAT_API_KEY_ENV_ALIASES],
  getEnvRedacted,
);

const readBaseUrl = firstEnv([SPROUTBOAT_BASE_URL_ENV, ...SPROUTBOAT_BASE_URL_ENV_ALIASES], getEnv);

const readEnvironment = Effect.gen(function* () {
  const apiKey = yield* readApiKey;
  if (apiKey === undefined) {
    const names = [SPROUTBOAT_API_KEY_ENV, ...SPROUTBOAT_API_KEY_ENV_ALIASES];
    return yield* AuthError.make({
      message: `Set ${names.slice(0, -1).join(", ")} or ${names[names.length - 1]} to a Sproutboat team API key.`,
    });
  }
  const baseUrl = yield* readBaseUrl;
  return {
    type: "apiKey" as const,
    apiKey: apiKey.value,
    baseUrl: trimSlash(baseUrl?.value ?? DEFAULT_BASE_URL),
    source: {
      type: "env" as const,
      details: [apiKey.name, baseUrl?.name].filter((name) => name !== undefined).join(", "),
    },
  };
});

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
    baseUrl: trimSlash(reveal(values.baseUrl) ?? DEFAULT_BASE_URL),
    source: { type: "stored" },
  }),
  readEnvironment,
  environment: [
    {
      name: SPROUTBOAT_API_KEY_ENV,
      required: true,
      secret: true,
      alternatives: [...SPROUTBOAT_API_KEY_ENV_ALIASES],
      description:
        "Team API key (Settings, API keys). SPROUTBOAT_API_TOKEN and SPROUTBOAT_TOKEN are accepted too.",
    },
    {
      name: SPROUTBOAT_BASE_URL_ENV,
      required: false,
      alternatives: [...SPROUTBOAT_BASE_URL_ENV_ALIASES],
      description: `API endpoint of another Sproutboat Cloud. Defaults to ${DEFAULT_BASE_URL}.`,
    },
  ],
});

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
 * (the Admin preset). Environment credentials win over a profile even when a
 * profile is selected, so a CI job needs nothing but the environment.
 * `SPROUTBOAT_API_TOKEN` and `SPROUTBOAT_TOKEN` are accepted in place of
 * `SPROUTBOAT_API_KEY`, and `SPROUTBOAT_API_URL` in place of
 * `SPROUTBOAT_BASE_URL`, which points at another Sproutboat Cloud.
 * `SPROUTBOAT_APP_DOMAIN` names the domain that Cloud serves apps under
 * (default `sproutboat.app`), and `SPROUTBOAT_TEAM` pins the team slug a
 * deploy or the live test suite must find itself in.
 */
export const SproutboatAuth = sproutboatAuth.layer;

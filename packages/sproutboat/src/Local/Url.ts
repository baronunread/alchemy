import { moduleExtension } from "alchemy/Util/Node";

/**
 * The provider group module (`../Local.ts`) every Sproutboat local provider is registered in; the dev sidecar imports it on first
 * use (see `alchemy/Local/Sidecar.ts`).
 */
export const LOCAL_PROVIDERS_URL = import.meta.resolve(
  // `import.meta.resolve(<string>)` is a runtime API: the extension is the one of this file, `.ts` from `src/` and `.js` from `lib/`.
  `../Local${moduleExtension(import.meta.url)}`,
  import.meta.url,
);

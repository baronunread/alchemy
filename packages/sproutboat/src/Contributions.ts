import * as Contributions from "alchemy/Contributions";

export default Contributions.make({
  name: "sproutboat",
  auth: Contributions.lazy(
    () => import("./AuthProvider.ts"),
    (module) => module.SproutboatAuth,
  ),
});

import * as SproutdHetzner from "@alchemy.run/sproutd/Hetzner";

// One Hetzner Server that runs sproutd, and every Worker of the stack on it.
// There is no bucket: sproutd keeps each app's data on the Server's disk.
export const Default = SproutdHetzner.Server("Default", { serverType: "cx23", location: "nbg1" });

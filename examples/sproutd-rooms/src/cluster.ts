import * as SproutdHetzner from "@alchemy.run/sproutd/Hetzner";

// One Hetzner Server that runs sproutd, and every Worker of the stack on it.
// There is no bucket: sproutd keeps each app's data on the Server's disk.
// cpx22 is not the cheapest type (cx23 is), but cx23 is usually out of stock.
export const Default = SproutdHetzner.Server("Default", { serverType: "cpx22", location: "nbg1" });

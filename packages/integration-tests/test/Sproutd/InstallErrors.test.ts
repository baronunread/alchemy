/**
 * What `Sproutd.Install` makes of an ssh session's stderr, without a box: the
 * strings the suite's live runs actually saw, and the ones they did not.
 */
import { boxIsGone } from "@alchemy.run/sproutd/Install";
import { describe, expect, it } from "@alchemy.run/test";

describe("boxIsGone", { tags: ["unit", "provider:sproutd"] }, () => {
  it("takes a timeout for a box that is gone, on Linux and on macOS", () => {
    expect(boxIsGone("ssh: connect to host 192.0.2.1 port 22: Connection timed out")).toBe(true);
    expect(boxIsGone("ssh: connect to host 192.0.2.1 port 22: Operation timed out")).toBe(true);
  });

  it("takes a name that no longer resolves, or an unreachable network, for a gone box", () => {
    expect(
      boxIsGone("ssh: Could not resolve hostname 203.0.113.10: Name or service not known"),
    ).toBe(true);
    expect(boxIsGone("ssh: connect to host 203.0.113.10 port 22: No route to host")).toBe(true);
  });

  it("keeps a refusal and a host-key failure for the caller to see", () => {
    expect(boxIsGone("ssh: connect to host 192.0.2.1 port 22: Connection refused")).toBe(false);
    expect(boxIsGone("Host key verification failed.")).toBe(false);
  });
});

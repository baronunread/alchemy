/**
 * What a sproutd delete makes of an ssh session's stderr, without a box: the
 * strings the suite's live runs actually saw, and the ones they did not.
 */
import { boxIsGone } from "@alchemy.run/sproutd/Install";
import { reachabilityOf } from "@alchemy.run/sproutd/internal/BoxSsh";
import { describe, expect, it } from "@alchemy.run/test";

const linuxTimeout = "ssh: connect to host 192.0.2.1 port 22: Connection timed out";
const macTimeout = "ssh: connect to host 192.0.2.1 port 22: Operation timed out";
const noRoute = "ssh: connect to host 203.0.113.10 port 22: No route to host";

describe("boxIsGone", { tags: ["unit", "provider:sproutd"] }, () => {
  it("takes a name that no longer resolves for a gone box, always", () => {
    expect(
      boxIsGone("ssh: Could not resolve hostname box.example: Name or service not known"),
    ).toBe(true);
    expect(
      boxIsGone("ssh: Could not resolve hostname box.example: nodename nor servname provided"),
    ).toBe(true);
  });

  it("does not take a timeout or no route for a gone box you have (a VPN down looks the same)", () => {
    for (const stderr of [linuxTimeout, macTimeout, noRoute]) {
      expect(reachabilityOf(stderr)).toBe("unreachable");
      expect(boxIsGone(stderr)).toBe(false);
    }
  });

  it("takes a timeout for gone when the stack owns the box, or the delete is forced", () => {
    for (const stderr of [linuxTimeout, macTimeout, noRoute]) {
      expect(boxIsGone(stderr, { ownsBox: true })).toBe(true);
      expect(boxIsGone(stderr, { force: true })).toBe(true);
    }
  });

  it("keeps a refusal and a host-key failure for the caller to see", () => {
    for (const stderr of [
      "ssh: connect to host 192.0.2.1 port 22: Connection refused",
      "Host key verification failed.",
    ]) {
      expect(reachabilityOf(stderr)).toBe("other");
      expect(boxIsGone(stderr, { ownsBox: true, force: true })).toBe(false);
    }
  });
});

import { describe, expect, it } from "vitest";

import { afterReauthenticate } from "./sync.js";

describe("what the outbox does when the server refuses the token (docs/ADR-0016)", () => {
  it("renews a refreshable session and sends the queue again, once", () => {
    expect(afterReauthenticate("refreshed", false)).toBe("retry");
    // A second refusal straight after a successful refresh is not refreshed again: that loop
    // would never end against a server that refuses every token.
    expect(afterReauthenticate("refreshed", true)).toBe("sign_in");
  });

  it("keeps the session and the queue when there is no network to refresh over", () => {
    expect(afterReauthenticate("offline", false)).toBe("wait");
  });

  it("leaves a session the refresh ended to the keeper, which has already signed the rep out", () => {
    expect(afterReauthenticate("ended", false)).toBe("ended");
  });

  it("asks for a sign-in when nothing can be renewed", () => {
    expect(afterReauthenticate(null, false)).toBe("sign_in");
    expect(afterReauthenticate("no_refresh_token", false)).toBe("sign_in");
    expect(afterReauthenticate("still_valid", false)).toBe("sign_in");
  });
});

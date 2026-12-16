import { describe, expect, it } from "vitest";

import { INSTALLATION_KEY, installationId, mintInstallationId, registrationPath, routeForPush } from "./push.js";

function memory() {
  const map = new Map<string, string>();
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
}

describe("installationId", () => {
  it("mints an id the server's route accepts", () => {
    expect(mintInstallationId()).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it("is stable: minted once and then read back", () => {
    const s = memory();
    const first = installationId(s);
    expect(installationId(s)).toBe(first);
    expect(s.map.get(INSTALLATION_KEY)).toBe(first);
  });

  it("replaces a stored value of the wrong shape", () => {
    const s = memory();
    s.setItem(INSTALLATION_KEY, "bad id!");
    expect(installationId(s)).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it("still answers when storage is blocked", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(installationId(blocked)).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });
});

describe("routeForPush", () => {
  const id = "0f0e0d0c-0b0a-4909-8807-060504030201";

  it("opens the notification a push names", () => {
    expect(routeForPush({ notificationId: id, kind: "approval_pending", route: "/push/x" })).toBe(`/push/${id}`);
  });

  it("builds the route from the id itself and never trusts a route in the payload", () => {
    expect(routeForPush({ notificationId: id, route: "/admin/delete-everything" })).toBe(`/push/${id}`);
    expect(routeForPush({ route: `/push/${id}` })).toBeNull();
  });

  it("refuses anything that is not a uuid", () => {
    expect(routeForPush({ notificationId: "../../etc" })).toBeNull();
    expect(routeForPush({ notificationId: 42 })).toBeNull();
    expect(routeForPush(undefined)).toBeNull();
  });
});

describe("registrationPath", () => {
  it("encodes the installation id into the path", () => {
    expect(registrationPath("abc_DEF-123")).toBe("/v1/me/devices/abc_DEF-123");
  });
});

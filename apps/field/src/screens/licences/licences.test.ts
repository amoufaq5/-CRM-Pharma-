import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { checkContact, loadRegister, recordBody, renderCheck, renderRegister, resetLicencesForTest } from "./screens.js";

/** The prescriber licence screens against a scripted server (docs/ADR-0018), in both languages. */

function transport(replies: Record<string, { kind: string; status?: number; body?: unknown }>) {
  const calls: string[] = [];
  runtime.transport = {
    request: (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      const key = Object.keys(replies)
        .sort((a, b) => b.length - a.length)
        .find((k) => path.startsWith(k));
      return Promise.resolve(key === undefined ? { kind: "status", status: 404, detail: "no route" } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

const POLICY = { required_for: "drug_samples", warn_days: 30, configured: true };

describe("the licence screens", () => {
  beforeEach(() => {
    resetLicencesForTest();
    setLocale("en");
    state.online = true;
    state.roles = [];
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("tells a rep a doctor's licence ran out, and whether the company requires one", async () => {
    const calls = transport({
      "/v1/hcp-licences": {
        kind: "ok",
        status: 200,
        body: {
          policy: POLICY,
          standing: { standing: "expired", licence_number: "DHA-1", issuing_authority: "DHA", valid_from: "2024-01-01", valid_to: "2026-03-31" },
        },
      },
    });
    await checkContact("contact_1");
    expect(calls).toEqual(["GET /v1/hcp-licences?contact=contact_1"]);
    const html = renderCheck();
    expect(html).toContain("Licence ran out · DHA-1 (DHA)");
    expect(html).toContain("A licence is required to hand over any drug sample.");
    setLocale("ar");
    expect(renderCheck()).toContain("انتهى الترخيص");
  });

  it("shows the register only to compliance and administrators", async () => {
    expect(renderRegister()).toContain("Only a compliance officer or an administrator");
    state.roles = ["compliance"];
    transport({
      "/v1/admin/hcp-licences/policy": { kind: "ok", status: 200, body: POLICY },
      "/v1/admin/hcp-licences/expiring": {
        kind: "ok",
        status: 200,
        body: { days: 30, data: [{ licence_id: "l1", hcp_name: "Dr Ada", licence_number: "DHA-1", valid_to: "2026-12-20", days_left: 10 }] },
      },
      "/v1/admin/hcp-licences": {
        kind: "ok",
        status: 200,
        body: {
          data: [
            {
              id: "l1", erp_contact_id: "c1", hcp_name: "Dr Ada", licence_number: "DHA-1", issuing_authority: "DHA",
              country: "AE", region: "Dubai", valid_from: "2025-01-01", valid_to: "2026-12-20", revoked_at: null, revocation_reason: null,
            },
          ],
        },
      },
    });
    await loadRegister();
    const html = renderRegister();
    expect(html).toContain("Dr Ada · DHA-1");
    expect(html).toContain("DHA, AE, Dubai");
    expect(html).toContain("Dr Ada · DHA-1 · runs out 2026-12-20 (10 day(s))");
    expect(html).toContain("Import from a CSV file");
  });

  it("builds a record body, leaving empty optional fields out", () => {
    const values: Record<string, string> = {
      "lic-n-contact": "c1", "lic-n-name": "Dr Ada", "lic-n-number": "DHA-1", "lic-n-authority": "DHA",
      "lic-n-country": "ae", "lic-n-from": "2025-01-01", "lic-n-to": "", "lic-n-reason": "from the licence copy",
    };
    expect(recordBody((n) => values[n] ?? "")).toEqual({
      body: {
        erpContactId: "c1", hcpName: "Dr Ada", licenceNumber: "DHA-1", issuingAuthority: "DHA", country: "AE",
        validFrom: "2025-01-01", reason: "from the licence copy",
      },
    });
    expect(recordBody(() => "")).toEqual({ error: expect.stringContaining("ten characters") });
  });
});

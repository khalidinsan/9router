import { afterEach, describe, expect, it, vi } from "vitest";
import antigravity from "../../src/lib/oauth/providers/antigravity.js";

// Chat always sends the shared consumer project, so an eligible account that
// Google gives no project must still be able to sign in; a refused one must not.
function google({ load, onboard }) {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const target = String(url);
    if (target.includes("userinfo")) return Response.json({ id: "123", email: "a@example.com", verified_email: true });
    if (target.includes("loadCodeAssist")) return Response.json(load);
    return onboard();
  }));
}
afterEach(() => vi.unstubAllGlobals());

const eligible = { allowedTiers: [{ id: "standard-tier", isDefault: true }] };

describe("Antigravity sign-in without a project", () => {
  it("accepts an eligible account when onboarding assigns no project", async () => {
    google({ load: eligible, onboard: async () => Response.json({ done: true, response: {} }) });
    await expect(antigravity.postExchange({ access_token: "t" })).resolves.toMatchObject({ email: "a@example.com", projectId: "" });
  });

  it("accepts it when onboarding itself fails", async () => {
    google({ load: eligible, onboard: async () => new Response("{}", { status: 500 }) });
    await expect(antigravity.postExchange({ access_token: "t" })).resolves.toMatchObject({ projectId: "" });
  });

  it("still refuses an ineligible account", async () => {
    google({ load: { ...eligible, ineligibleTiers: [{ tierId: "standard-tier", reasonCode: "RESTRICTED_AGE" }] }, onboard: async () => Response.json({ done: true }) });
    await expect(antigravity.postExchange({ access_token: "t" })).rejects.toThrow("did not confirm Antigravity access");
  });
});

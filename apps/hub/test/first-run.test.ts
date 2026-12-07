import { describe, expect, it } from "vitest";
import { panel } from "./helpers.js";

describe("first run", () => {
  it("shows a getting-started checklist until the first session", async () => {
    const p = await panel();
    const body = await (await p.get("/panel")).text();
    expect(body).toContain("Get started");
    expect(body).toContain("Add counselors");
    expect(body).toContain("https://hub.test/mcp");
    // Tests run with mock counselors and a seeded agent token, so the first two steps are done.
    expect(body).toMatch(/✓ Add counselors/);
    expect(body).toMatch(/✓ Connect an agent/);
    expect(body).not.toMatch(/✓ Ask your agent/);
  });
});

import { describe, expect, it } from "vitest";

import {
  KANVIS_CONSULT_URL,
  KANVIS_COURSE_URL,
  KANVIS_ENTERPRISE_URL,
  KANVIS_HOMEPAGE_URL,
  KANVIS_PERSONAL_SYSTEM_URL,
  KANVIS_WORKFLOWS_URL,
} from "./website";

describe("Kanvis website integration", () => {
  it("uses the current public site", () => {
    const home = new URL(KANVIS_HOMEPAGE_URL);
    expect(home.origin).toBe("https://kanvis-chen.github.io");
    expect(home.pathname).toBe("/kanvis-site/");
  });

  it("opens each workbench path on the matching official page", () => {
    const routed = [
      [KANVIS_WORKFLOWS_URL, "#products", "workflows"],
      [KANVIS_COURSE_URL, "#projects", "courses"],
      [KANVIS_PERSONAL_SYSTEM_URL, "#partner", "personal_system"],
      [KANVIS_ENTERPRISE_URL, "#services", "enterprise"],
      [KANVIS_CONSULT_URL, "#services", "consult"],
    ] as const;

    for (const [value, hash, content] of routed) {
      const url = new URL(value);
      expect(url.pathname).toBe("/kanvis-site/");
      expect(url.hash).toBe(hash);
      expect(url.searchParams.get("utm_source")).toBe("kanvis_studio");
      expect(url.searchParams.get("utm_content")).toBe(content);
    }
  });
});

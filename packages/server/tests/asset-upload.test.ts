import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveMaxUploadBytes, startPanelServer } from "../src/panel-server.js";

const tempDirs: string[] = [];

afterEach(async () => {
  delete process.env.KANVIS_MAX_UPLOAD_BYTES;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Asset streaming upload limit", () => {
  it("defaults to 50 GB and supports unlimited via KANVIS_MAX_UPLOAD_BYTES=0", () => {
    delete process.env.KANVIS_MAX_UPLOAD_BYTES;
    expect(resolveMaxUploadBytes()).toBe(50 * 1024 * 1024 * 1024);

    process.env.KANVIS_MAX_UPLOAD_BYTES = "0";
    expect(resolveMaxUploadBytes()).toBe(Number.POSITIVE_INFINITY);

    process.env.KANVIS_MAX_UPLOAD_BYTES = "1048576";
    expect(resolveMaxUploadBytes()).toBe(1048576);
  });

  it("streams image uploads cleanly and rejects files above configured limit with 413 + cleanup", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "kanvis-upload-test-"));
    tempDirs.push(projectDir);

    const handle = await startPanelServer({ projectDir });
    try {
      const origin = new URL(handle.runtime.url).origin;

      // 1. Valid upload within limit succeeds
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      const okRes = await fetch(`${origin}/api/assets/upload?name=sample.png&kind=image&mime=image/png`, {
        method: "POST",
        headers: { origin, "content-type": "image/png" },
        body: pngBytes,
      });
      expect(okRes.status).toBe(201);
      const okData = await okRes.json() as { sizeBytes: number; asset: { relativePath: string } };
      expect(okData.sizeBytes).toBe(pngBytes.length);

      // 2. Exceeding configured limit returns 413 UPLOAD_TOO_LARGE and leaves no .part file
      process.env.KANVIS_MAX_UPLOAD_BYTES = "1024";
      const tooBig = Buffer.alloc(2048, 0x41);
      const bigRes = await fetch(`${origin}/api/assets/upload?name=huge.png&kind=image&mime=image/png`, {
        method: "POST",
        headers: { origin, "content-type": "image/png" },
        body: tooBig,
      });
      expect(bigRes.status).toBe(413);
      const bigData = await bigRes.json() as { code: string; error: string };
      expect(bigData.code).toBe("UPLOAD_TOO_LARGE");

      const assetFiles = await readdir(path.join(projectDir, "assets"));
      expect(assetFiles.some((f) => f.endsWith(".part"))).toBe(false);
    } finally {
      await handle.close();
    }
  });
});

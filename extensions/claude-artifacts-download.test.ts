import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadFile } from "./claude-artifacts/api.ts";
import * as auth from "./claude-artifacts/auth.ts";

afterEach(() => jest.restoreAllMocks());

const slug = "45972840-56ce-4f43-9efd-649ece228a18";
const html = "<!doctype html><title>Published page</title>";
const png = new Uint8Array([137, 80, 78, 71]);
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function mockPublishedFiles(source = html) {
  spyOn(auth, "freshAccessToken").mockResolvedValue("native-token");
  spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.origin === "https://api.anthropic.com" && url.pathname === `/api/frame/${slug}`) {
      return Response.json({ ver: "v1", assetToken: "asset-token", files: [
        { path: "index.html", contentType: "text/html", sha256: hash(html) },
        { path: "assets/brand.png", contentType: "image/png", sha256: hash(png) },
      ] });
    }
    if (url.origin !== `https://${slug}.frame.claudeusercontent.com` || url.searchParams.get("__frame_t") !== "asset-token") {
      throw new Error("Unexpected content endpoint or asset token");
    }
    if (url.pathname === "/_f/v1/index.html") return new Response(`<!-- frame-runtime -->${html}`);
    if (url.pathname === "/_f/v1/_src/index.html") return new Response(source);
    if (url.pathname === "/_f/v1/assets/brand.png") return new Response(png);
    throw new Error("Unexpected content path");
  });
}

test("downloads stored index.html and ordinary assets with verified checksums", async () => {
  mockPublishedFiles();
  const directory = await mkdtemp(join(tmpdir(), "artifact-download-"));
  try {
    for (const [path, name, content] of [["index.html", "index.html", html], ["assets/brand.png", "brand.png", png]] as const) {
      const destination = join(directory, name);
      expect(await downloadFile(slug, path, destination)).toMatchObject({ sha256: hash(content), checksum_verified: true });
      expect(await readFile(destination)).toEqual(Buffer.from(content));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("rejects a corrupt stored index.html without leaving a file", async () => {
  mockPublishedFiles("corrupt page");
  const directory = await mkdtemp(join(tmpdir(), "artifact-download-"));
  try {
    await expect(downloadFile(slug, "index.html", join(directory, "index.html")))
      .rejects.toThrow("Published file checksum mismatch; partial download removed.");
    expect(await readdir(directory)).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

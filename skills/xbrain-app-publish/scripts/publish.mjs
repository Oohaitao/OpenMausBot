import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

async function publish() {
  const [, , manifestPath, outputDir] = process.argv;
  const host = process.env.XBRAIN_APP_PUBLISH_URL;
  const tokenFile = process.env.XBRAIN_APP_PUBLISH_TOKEN_FILE;
  if (!manifestPath || !outputDir || !host || !tokenFile) throw new Error("manifest, output folder, URL and token file are required");
  const endpoint = new URL("/api/v1/applications/releases", host);
  if (!["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error("invalid_publish_origin");
  }
  const token = (await readFile(tokenFile, "utf8")).trim();
  if (token.length < 32 || !/^[\x21-\x7e]+$/.test(token)) throw new Error("invalid_publish_credential");
  if (!(await stat(outputDir)).isDirectory()) throw new Error("application_output_not_directory");
  const manifest = await readFile(manifestPath, "utf8");
  const declaration = JSON.parse(manifest);
  if (declaration.visibility !== "public") throw new Error("application_public_manifest_required");
  if (typeof declaration.entry !== "string" || !declaration.entry.split("/").every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part))) {
    throw new Error("invalid_application_entry");
  }
  const entryBytes = await readFile(join(resolve(outputDir), declaration.entry));
  const localEntryHash = createHash("sha256").update(entryBytes).digest("hex");
  const temp = await mkdtemp(join(tmpdir(), "xbrain-app-"));
  try {
    const archive = join(temp, "app.tar.gz");
    try {
      await execFile("tar", ["--format=ustar", "-czf", archive, "-C", resolve(outputDir), "."]);
    } catch {
      throw new Error("application_packaging_failed");
    }
    const form = new FormData();
    form.set("manifest", manifest);
    form.set("archive", new Blob([await readFile(archive)], { type: "application/gzip" }), "app.tar.gz");
    const response = await fetch(endpoint, {
      method: "POST", headers: { Authorization: "Bearer " + token }, body: form, redirect: "error", signal: AbortSignal.timeout(120_000),
    }).catch(() => { throw new Error("application_publish_unreachable"); });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(/^[a-z_]+$/.test(result.error) ? result.error : "application_publish_http_" + response.status);
    // The server verifies the staged entry on the configured Origin before
    // activation. An active result is additionally read back without credentials.
    if (!/^[0-9a-f-]{36}$/.test(result.appId) || !/^[0-9a-f]{64}$/.test(result.version)
        || !["active", "pending_activation"].includes(result.result)
        || result.verification?.status !== "verified"
        || result.verification?.entrySha256 !== localEntryHash) {
      throw new Error("application_release_receipt_unconfirmed");
    }
    let readback = { status: "pending_activation" };
    if (result.result === "active") {
      try {
        const url = new URL(result.url);
        if (url.protocol !== "https:" || url.username || url.password
            || !url.hostname.startsWith(result.appId + ".")
            || !url.pathname.startsWith("/" + result.appId + "/" + result.version + "/")) {
          throw new Error("invalid_application_url");
        }
        const page = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
        if (!page.ok || !page.headers.get("content-type")?.toLowerCase().startsWith("text/html") || !page.body) {
          await page.body?.cancel();
          throw new Error("application_entry_unavailable");
        }
        const reader = page.body.getReader();
        const hash = createHash("sha256");
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > entryBytes.length) throw new Error("application_entry_size_mismatch");
            hash.update(value);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        if (size !== entryBytes.length || hash.digest("hex") !== result.verification.entrySha256) {
          throw new Error("application_entry_hash_mismatch");
        }
        readback = { status: "verified", httpStatus: page.status, observedAt: new Date().toISOString() };
      } catch {
        // Keep the real server receipt: the version may already be active.
        // Never retry a publish automatically or claim that it was rolled back.
        readback = { status: "unconfirmed", error: "application_public_readback_failed" };
        process.exitCode = 1;
      }
    }
    process.stdout.write(JSON.stringify({
      appId: result.appId, targets: result.targets, version: result.version, versionId: result.versionId,
      url: result.url, result: result.result, reused: result.reused,
      verification: result.verification, readback,
    }) + "\n");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

publish().catch((error) => {
  const message = typeof error.message === "string" && /^[a-z0-9_ ,]+$/.test(error.message) ? error.message : "application_publish_failed";
  process.stderr.write(message + "\n");
  process.exitCode = 1;
});

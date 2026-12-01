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
    process.stdout.write(JSON.stringify({
      appId: result.appId, targets: result.targets, version: result.version, versionId: result.versionId,
      url: result.url, result: result.result, reused: result.reused,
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

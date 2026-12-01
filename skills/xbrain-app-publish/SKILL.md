---
name: xbrain-app-publish
description: Build or update a static app for the X-Brain or Alpha-X Application Center, package its manifest and finished assets, and publish through the scoped X-Brain release endpoint when requested.
---

# Publish an Application Center app

1. Choose the requested host and app key. Keep the app key and Bot identity stable across updates. Keep the application in its own source directory and emit an HTML entry with relative JS, CSS, and image paths.
2. Read [the manifest and SDK contract](references/contract.md) before choosing capabilities. Drive the interface with host responses and show loading and failure states for missing data.
3. Build the application with its own toolchain, then package only the finished static files. If the project uses plain HTML, CSS, and JS, the output folder can contain those files directly.
4. For an authorized release, call the bundled client with the manifest and output folder:

```sh
node scripts/publish.mjs ./manifest.json ./dist
```

Run the client from this skill's directory or use its absolute path. Report its app ID, targets, version, release status, and URL when present. If it reports `pending_activation`, direct the operator to the X-Brain Application Center to review the version and bind its menu. Keep the manifest, archive and credentials separate. Report the actual build/test commands and their outcomes when you run them; never invent evidence. The manifest must explicitly declare public static code/assets only. Report the server verification and client readback separately. If readback is unconfirmed, keep the real release receipt and inspect the registered version instead of blindly republishing. Do not write a duplicate GBrain memory: X-Brain queues a verified release reference through its existing shared-memory policy once the application is active and project-bound.

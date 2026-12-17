#!/usr/bin/env node
// Copies third-party content listed in vendor.json from upstream at a pinned
// commit, unchanged, via the shared vendor core.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runVendor } from "./lib/vendor-core.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await runVendor({ root });

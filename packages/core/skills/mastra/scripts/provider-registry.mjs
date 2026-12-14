#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Mirrors getModelIdentifier() in mastra-ai/mastra packages/cli/src/commands/init/utils.ts,
// the defaults `mastra init` writes. Update both together.
const RECOMMENDED_MODELS = {
  openai: "gpt-6.1-sol",
  anthropic: "claude-sonnet-5-5",
  google: "gemini-3.8-flash",
};

function findRegistryPath() {
  const rel = join('node_modules', '@mastra', 'core', 'dist', 'provider-registry.json');
  // Resolve like Node does from the caller's directory first, so an app uses its own install.
  const cwd = process.cwd();
  for (let dir = cwd; ; dir = dirname(dir)) {
    const candidate = join(dir, rel);
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) break;
  }

  // Fall back to walking up from the script location.
  let dir = __dirname;
  for (let i = 0; i < 10; i++) {
    const p = join(dir, rel);
    if (existsSync(p)) return p;
    dir = dirname(dir);
  }

  // Package managers with isolated linkers expose dependencies inside each workspace.
  // The depth limit covers apps/* and packages/@scope/* layouts without walking a whole disk.
  const maxSearchDepth = 4;
  const matches = new Map();
  const directoriesToSearch = [{ dir: cwd, depth: 0 }];
  for (let index = 0; index < directoriesToSearch.length; index++) {
    const { dir, depth } = directoriesToSearch[index];
    const candidate = join(dir, rel);
    if (existsSync(candidate)) {
      const realPath = realpathSync(candidate);
      if (!matches.has(realPath)) matches.set(realPath, candidate);
    }
    if (depth === maxSearchDepth) continue;

    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
          directoriesToSearch.push({ dir: join(dir, entry.name), depth: depth + 1 });
        }
      }
    } catch {
      continue;
    }
  }

  if (matches.size > 1) {
    console.error("Error: Multiple @mastra/core installations found:");
    for (const path of matches.values()) console.error(`  ${path}`);
    console.error("Run this command from the application directory you intend to use.");
    process.exit(1);
  }

  return matches.values().next().value ?? join(cwd, rel);
}

function loadRegistry() {
  const path = findRegistryPath();
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    console.error(`Error: Could not load provider registry at ${path}`);
    console.error(e.message);
    process.exit(1);
  }
}

/**
 * Extract version numbers from a model name for sorting.
 * Returns an array of numeric segments, e.g. "gpt-5.4" → [5, 4].
 * Handles dot-separated (3.5), hyphen-separated (3-7), and mixed formats.
 * Models without detectable version numbers return null.
 */
function extractVersion(name) {
  // Use named capture to grab version-like sequences along with their context.
  // We capture digits separated by dots/hyphens, plus any trailing letter for filtering.
  const regex = /(\d+(?:[.\-]\d+)*)([a-zA-Z])?/g;
  const candidates = [];
  let match;
  while ((match = regex.exec(name)) !== null) {
    const numStr = match[1];
    const suffix = match[2] || "";
    candidates.push({ numStr, suffix, index: match.index });
  }
  if (candidates.length === 0) return null;

  // Process candidates: filter and clean up non-version parts
  const processed = [];
  for (const c of candidates) {
    let parts = c.numStr.split(/[.\-]/).map(Number);
    // If followed by a size suffix (b/B/k/K/m/M/t/T) — e.g. "8b", "70B", "1t" —
    // strip the last numeric part (param count) but keep earlier parts as the version
    if (/^[bBkKmMtT]$/.test(c.suffix)) {
      parts = parts.slice(0, -1);
      if (parts.length === 0) continue;
    }
    // Strip date-like segments (>= 2020 or YYYYMMDD-style 8-digit numbers)
    parts = parts.filter((p) => p < 2020);
    if (parts.length === 0) continue;
    // Skip very large standalone numbers (parameter counts, IDs)
    if (parts.length === 1 && parts[0] >= 100 && candidates.length > 1) continue;
    // Skip trailing date-like patterns (MM-DD) in the latter half of the name
    if (
      parts.length === 2 &&
      parts[0] >= 1 && parts[0] <= 12 &&
      parts[1] >= 1 && parts[1] <= 31 &&
      c.index > name.length / 2 &&
      candidates.length > 1
    ) continue;
    processed.push(parts);
  }

  if (processed.length === 0) return null;

  // Return the first valid version candidate (versions appear early in model names)
  return processed[0];
}

function compareVersionsDesc(a, b) {
  const va = extractVersion(a);
  const vb = extractVersion(b);

  // Models without versions go to the end
  if (!va && !vb) return a.localeCompare(b);
  if (!va) return 1;
  if (!vb) return -1;

  // Compare version tuples numerically, descending
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const ai = va[i] ?? 0;
    const bi = vb[i] ?? 0;
    if (bi !== ai) return bi - ai;
  }
  // Same version — secondary sort by full name descending
  return b.localeCompare(a);
}

function printUsage() {
  console.log(`Usage: provider-registry.mjs [options]

Options:
  --list               List all available model providers
  --provider <name>    List all models for a provider (sorted newest first)
  --help               Show this help message

Examples:
  node provider-registry.mjs --list
  node provider-registry.mjs --provider openai
  node provider-registry.mjs --provider anthropic
  node provider-registry.mjs --provider mastra

Mastra Gateway (--provider mastra) fetches the live model catalog used with v2 (msk-gateway-) keys and uses:
  MASTRA_GATEWAY_API_KEY   Gateway API key (optional for listing; may limit the list)
  MASTRA_GATEWAY_URL       Gateway base URL (default https://gateway-api.mastra.ai)`);
}

// Only recommend a default the installed registry lists and has not deprecated.
function recommendedModel(registry, key) {
  const model = RECOMMENDED_MODELS[key];
  const provider = registry.providers[key];
  if (!model || !provider?.models.includes(model)) return null;
  if (Array.isArray(provider.deprecatedModels) && provider.deprecatedModels.includes(model)) return null;
  return model;
}

function listProviders(registry) {
  const entries = Object.entries(registry.providers)
    .map(([key, val]) => ({ key, name: val.name || key }))
    .sort((a, b) => a.key.localeCompare(b.key));

  const maxKey = Math.max(...entries.map((e) => e.key.length));
  const maxName = Math.max(...entries.map((e) => e.name.length));

  console.log(`${"PROVIDER".padEnd(maxKey)}  ${"NAME".padEnd(maxName)}  MODELS`);
  console.log(`${"─".repeat(maxKey)}  ${"─".repeat(maxName)}  ${"─".repeat(6)}`);
  for (const entry of entries) {
    const modelCount = registry.providers[entry.key].models.length;
    console.log(`${entry.key.padEnd(maxKey)}  ${entry.name.padEnd(maxName)}  ${modelCount}`);
  }
  console.log(`\n${entries.length} providers`);
  const recommended = Object.keys(RECOMMENDED_MODELS)
    .map((key) => [key, recommendedModel(registry, key)])
    .filter(([, model]) => model);
  if (recommended.length > 0) {
    console.log(`\nRecommended defaults (same as mastra init):`);
    for (const [key, model] of recommended) console.log(`  ${key}/${model}`);
  }
  console.log(`\nMastra Gateway (mastra): run --provider mastra for its live catalog.`);
}

// Mirrors MastraGateway in @mastra/core for v2 (msk-gateway-) keys: fetch /v1/models and keep chat models.
async function listGatewayModels() {
  const raw = process.env.MASTRA_GATEWAY_URL ?? "https://gateway-api.mastra.ai";
  // Loop instead of /\/+$/ to match core and avoid a quadratic regex on long runs of "/".
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "/") end--;
  const base = raw.slice(0, end).replace(/\/v1$/, "");
  const key = process.env.MASTRA_GATEWAY_API_KEY;

  let response;
  try {
    response = await fetch(`${base}/v1/models`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    console.error(`Error: Could not reach Mastra Gateway at ${base}: ${e.message}`);
    process.exit(1);
  }
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? " Check MASTRA_GATEWAY_API_KEY." : "";
    console.error(`Error: Gateway model catalog unavailable (HTTP ${response.status}).${hint}`);
    process.exit(1);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!body || !Array.isArray(body.data)) {
    console.error("Error: Gateway model catalog has an invalid response");
    process.exit(1);
  }

  const models = body.data
    .filter((item) => item && typeof item.id === "string" && Array.isArray(item.endpoints) && item.endpoints.includes("chat"))
    .map((item) => item.id)
    .sort((a, b) => a.localeCompare(b));

  console.log(`Gateway — ${models.length} chat models (use as mastra/<provider>/<model>)\n`);
  for (const model of models) console.log(`  mastra/${model}`);
  if (!key) console.error("\nNote: set MASTRA_GATEWAY_API_KEY to use these models; your key may limit the list.");
}

function listModels(registry, providerName) {
  const provider = registry.providers[providerName];
  if (!provider) {
    console.error(`Error: Provider "${providerName}" not found.`);
    console.error(`Run with --list to see available providers.`);
    process.exit(1);
  }

  const models = [...provider.models].sort(compareVersionsDesc);

  console.log(`${provider.name || providerName} — ${models.length} models\n`);
  const recommended = recommendedModel(registry, providerName);
  if (recommended) console.log(`Recommended default (same as mastra init): ${providerName}/${recommended}\n`);
  for (const model of models) {
    console.log(`  ${model}`);
  }
}

const args = process.argv.slice(2);

if (args.includes("--help") || args.length === 0) {
  printUsage();
  process.exit(0);
}

if (args.includes("--list")) {
  listProviders(loadRegistry());
  process.exit(0);
}

const providerIdx = args.indexOf("--provider");
if (providerIdx !== -1) {
  const name = args[providerIdx + 1];
  if (!name) {
    console.error("Error: --provider requires a provider name.");
    process.exit(1);
  }
  if (name === "mastra") {
    await listGatewayModels();
    process.exit(0);
  }
  listModels(loadRegistry(), name);
  process.exit(0);
}

console.error("Error: Unknown arguments:", args.join(" "));
printUsage();
process.exit(1);

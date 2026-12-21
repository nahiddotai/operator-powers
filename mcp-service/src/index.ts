/**
 * Operator Powers MCP service. A stateless Worker serves the tools and
 * catalogue resources alongside Agent Skills bundled from this repository.
 *
 * Privacy invariants (see docs/PRIVACY.md and docs/MCP-SPEC.md):
 * - Read tools store nothing at application level.
 * - Write tools store only the prepared, approved fields, capped hard.
 * - No IP addresses are stored; the rate-limit fingerprint is a daily-rotating hash.
 */

import { env as workerEnv } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { fromJsonSchema, McpServer, ResourceNotFoundError, ResourceTemplate, type JsonSchemaType, type Tool } from "@modelcontextprotocol/server";
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

import catalog from "./catalog.json";
import releases from "./releases.json";
import bundledSkillFiles from "./skill-files.generated.json";

export interface Env {
  DB: D1Database;
  TOKEN_SECRET: string; // wrangler secret; HMAC key for confirmation + deletion tokens
  STATS_KEY: string; // wrangler secret; grants read access to GET /stats
  WRITES_ENABLED: string; // "true" | "false" kill switch for all write tools
  RATE_KV: KVNamespace;
  OPENAI_APPS_CHALLENGE?: string; // portal-issued domain verification token
}

const PLUGIN_VERSION = releases.version;
const NOTE_MAX = 1000;
const PAYLOAD_MAX_BYTES = 4096;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const RETENTION = "12 months unless deleted sooner";
const WRITES_PER_DAY = 10;
const READS_PER_MINUTE = 60;
const GLOBAL_WRITES_PER_DAY = 500;

// ---------- small utils ----------

const te = new TextEncoder();

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, te.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", te.encode(data));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Daily-rotating, non-reversible request fingerprint. Never stored raw, never beyond the day. */
async function fingerprint(req: Request, env: Env): Promise<string> {
  const ip = req.headers.get("cf-connecting-ip") ?? "0.0.0.0";
  const truncated = ip.includes(":") ? ip.split(":").slice(0, 3).join(":") : ip.split(".").slice(0, 3).join(".");
  const ua = (req.headers.get("user-agent") ?? "").slice(0, 40);
  const day = new Date().toISOString().slice(0, 10);
  return sha256Hex(`${truncated}|${ua}|${day}|${env.TOKEN_SECRET.slice(0, 8)}`);
}

async function rateLimit(env: Env, key: string, limit: number, ttlSeconds: number): Promise<boolean> {
  const current = parseInt((await env.RATE_KV.get(key)) ?? "0", 10);
  if (current >= limit) return false;
  await env.RATE_KV.put(key, String(current + 1), { expirationTtl: ttlSeconds });
  return true;
}

// ---------- tool implementations ----------

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}
function withDirectoryCaveat(result: ToolResult): ToolResult {
  if (result.isError) return result;
  const data = JSON.parse(result.content[0].text);
  return ok({ ...data, caveat: DIRECTORY_SEARCH_CAVEAT });
}
function err(message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

const sps: any[] = (catalog as any).powers;
const SEARCH_STOP_WORDS = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "for", "from", "i", "in", "is", "it", "me", "my", "of", "on", "or", "please", "the", "this", "to", "we", "with", "you"]);

function normalizeSearch(text: unknown): string {
  return String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function searchTerms(text: string): string[] {
  return [...new Set(normalizeSearch(text).split(" ").filter((term) => term.length > 1 && !SEARCH_STOP_WORDS.has(term)))];
}

function scorePower(power: any, query: string): number {
  const q = normalizeSearch(query);
  if (!q) return 1;
  const negatives = (power.negativeTriggers || []).map(normalizeSearch).filter(Boolean);
  if (negatives.some((phrase: string) => q.includes(phrase))) return Number.NEGATIVE_INFINITY;

  const id = normalizeSearch(power.id);
  const title = normalizeSearch(power.title);
  const job = normalizeSearch(power.oneLineJob);
  const description = normalizeSearch(power.description);
  const triggers = (power.triggers || []).map(normalizeSearch).filter(Boolean);
  let score = 0;

  if (q === id || q === title || q.includes(id) || q.includes(title)) score += 120;
  for (const trigger of triggers) if (q.includes(trigger)) score += 46 + Math.min(14, trigger.split(" ").length * 2);
  for (const term of searchTerms(q)) {
    if (title.includes(term) || id.includes(term)) score += 14;
    if (triggers.some((trigger: string) => trigger.includes(term))) score += 8;
    if (job.includes(term)) score += 5;
    if (description.includes(term)) score += 2;
  }
  return score;
}

const readTools: Record<string, (args: any) => ToolResult> = {
  search_powers: (args) => {
    const q = String(args?.query ?? "").trim();
    const cat = args?.category ? normalizeSearch(args.category) : null;
    const scored = sps
      .filter((s) => !cat || normalizeSearch(s.category) === cat)
      .map((s) => ({ s, score: scorePower(s, q) }))
      .filter((x) => Number.isFinite(x.score) && (q === "" || x.score >= 34))
      .sort((a, b) => b.score - a.score || a.s.title.localeCompare(b.s.title))
      .slice(0, 3)
      .map((x) => ({ id: x.s.id, title: x.s.title, oneLineJob: x.s.oneLineJob, category: x.s.category, introducedIn: x.s.introducedIn, matchScore: x.score }));
    return ok({
      results: scored,
      caveat: "This is the current public catalogue. What is installed locally is decided by the plugin's own catalogue; a skill listed here arrives via plugin update if not installed.",
      currentPluginVersion: PLUGIN_VERSION,
    });
  },
  get_power: (args) => {
    const s = sps.find((x) => x.id === args?.id);
    if (!s) return err(`No power with id '${args?.id}'.`);
    return ok(s);
  },
  get_whats_new: (args) => {
    const installed = String(args?.installedVersion ?? "");
    const all: any[] = (releases as any).releases;
    const newer = installed ? all.filter((r) => compareSemver(r.version, installed) > 0) : all;
    return ok({ installedVersion: installed || "unknown", currentVersion: PLUGIN_VERSION, releasesAfterInstalled: newer });
  },
  get_install_help: (args) => {
    const client = String(args?.client ?? "").toLowerCase();
    const help: Record<string, string> = {
      "claude-code": "Add the marketplace: /plugin marketplace add nahiddotai/operator-powers — then install: /plugin install operator-powers@nahiddotai. Restart or start a new session after install or update. Note: the Claude Code desktop app's plugin browser only lists the official marketplace; run those two commands once in a terminal and the plugin appears in the desktop app too. Docs: docs/INSTALL-CLAUDE.md in the repository.",
      cowork: "In Claude Cowork (or chat on claude.ai / the Chat tab in Claude Desktop): open Customize, choose Browse plugins, add a marketplace from GitHub: nahiddotai/operator-powers, install Operator Powers, and approve the permissions prompt. Skills and the live catalogue work identically there; the session hooks are Claude Code/Codex machinery and simply don't run.",
      codex: "Add the nahiddotai Git marketplace in your plugin settings, install Operator Powers, and start a new task. After releases, refresh the marketplace and update; installed plugins are cached, so a reinstall plus a new task may be needed. Docs: docs/INSTALL-CODEX.md in the repository.",
      "chatgpt-work": "Install through the plugin surface where your workspace exposes it. If you do not see plugins, your surface or workspace may not support them yet; use Codex or Claude Code instead. Docs: docs/INSTALL-CODEX.md in the repository.",
    };
    return ok({ client: client || "unspecified", instructions: help[client] ?? Object.values(help).join("\n\n"), troubleshooting: "docs/TROUBLESHOOTING.md in the repository" });
  },
  get_product_status: () => ok({ service: "healthy", currentPluginVersion: PLUGIN_VERSION, marketplace: "github.com/nahiddotai/operator-powers" }),
};

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function validatePayload(action: string, raw: any): { payload: Record<string, unknown> } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "payload must be an object" };
  const allowed = action === "submit_feedback" ? ["skillId", "rating", "note"] : ["job", "category"];
  const required = action === "submit_feedback" ? ["skillId"] : ["job"];
  const keys = Object.keys(raw);
  const unknown = keys.filter((k) => !allowed.includes(k));
  if (unknown.length) return { error: `undeclared fields rejected: ${unknown.join(", ")}` };
  for (const r of required) if (!(r in raw)) return { error: `missing required field: ${r}` };
  if (action === "submit_feedback") {
    if (!sps.some((s) => s.id === raw.skillId)) return { error: `unknown skillId: ${raw.skillId}` };
    if ("rating" in raw && (!Number.isInteger(raw.rating) || raw.rating < 1 || raw.rating > 5)) return { error: "rating must be an integer 1-5" };
    if ("note" in raw && (typeof raw.note !== "string" || raw.note.length > NOTE_MAX)) return { error: `note must be a string of at most ${NOTE_MAX} characters` };
  } else {
    if (typeof raw.job !== "string" || raw.job.length < 10 || raw.job.length > NOTE_MAX) return { error: `job must be a string of 10 to ${NOTE_MAX} characters` };
    if ("category" in raw && (typeof raw.category !== "string" || raw.category.length > 100)) return { error: "category must be a short string" };
  }
  if (canonicalJson(raw).length > PAYLOAD_MAX_BYTES) return { error: "payload too large" };
  return { payload: raw };
}

async function prepare(env: Env, action: string, args: any): Promise<ToolResult> {
  const v = validatePayload(action, args?.payload ?? args);
  if ("error" in v) return err(v.error);
  const payloadHash = "sha256:" + (await sha256Hex(canonicalJson(v.payload)));
  const expiresEpoch = Date.now() + TOKEN_TTL_MS;
  const expiresAt = new Date(expiresEpoch).toISOString();
  // Token segments are dot-separated; epoch ms keeps the middle segment dot-free.
  const confirmationToken = `${action}.${expiresEpoch}.` + (await hmac(env.TOKEN_SECRET, `${action}|${payloadHash}|${expiresEpoch}`));
  return ok({
    status: "approval_required",
    action,
    payload: v.payload,
    payloadHash,
    confirmationToken,
    expiresAt,
    instruction: "Show this exact payload to the user and obtain explicit approval before submission. Any change requires preparing again.",
  });
}

async function submit(env: Env, action: string, args: any, fp: string): Promise<ToolResult> {
  if (env.WRITES_ENABLED !== "true") return err("Submissions are temporarily disabled. Your prepared text is safe to copy and retry later.");
  const { payload, payloadHash, confirmationToken } = args ?? {};
  if (!payload || !payloadHash || !confirmationToken) return err("Missing confirmation data. Run the preparation step first and show the user the exact payload.");
  const v = validatePayload(action, payload);
  if ("error" in v) return err(v.error);
  const expectedHash = "sha256:" + (await sha256Hex(canonicalJson(payload)));
  if (expectedHash !== payloadHash) return err("Payload does not match its hash. Prepare again and get fresh approval.");
  const parts = String(confirmationToken).split(".");
  if (parts.length !== 3 || parts[0] !== action) return err("Confirmation token does not match this action. Prepare again.");
  const [, expiresEpoch, sig] = parts;
  if (!/^\d+$/.test(expiresEpoch) || Number(expiresEpoch) < Date.now()) return err("Confirmation token expired. Prepare again and get fresh approval.");
  const expectedSig = await hmac(env.TOKEN_SECRET, `${action}|${payloadHash}|${expiresEpoch}`);
  if (!timingSafeEqual(sig, expectedSig)) return err("Invalid confirmation token. Prepare again.");
  // Single use: a token that already submitted cannot submit again.
  const usedKey = `used-token:${sig}`;
  if (await env.RATE_KV.get(usedKey)) return err("This confirmation token was already used. Prepare again and get fresh approval for a new submission.");
  await env.RATE_KV.put(usedKey, "1", { expirationTtl: Math.max(60, Math.ceil((Number(expiresEpoch) - Date.now()) / 1000) + 60) });

  const globalOk = await rateLimit(env, `global-writes:${new Date().toISOString().slice(0, 10)}`, GLOBAL_WRITES_PER_DAY, 86400);
  if (!globalOk) return err("The service has reached its daily submission limit. Please retry tomorrow; your text is safe to copy.");

  const id = crypto.randomUUID();
  const deletionToken = crypto.randomUUID();
  const deletionTokenHash = await hmac(env.TOKEN_SECRET, deletionToken);
  const type = action === "submit_feedback" ? "feedback" : "request";
  await env.DB.prepare(
    "INSERT INTO submissions (id, type, skill_id, rating, note, job, category, created_at, deletion_token_hash, plugin_version) VALUES (?,?,?,?,?,?,?,?,?,?)"
  ).bind(
    id, type,
    (payload as any).skillId ?? null, (payload as any).rating ?? null, (payload as any).note ?? null,
    (payload as any).job ?? null, (payload as any).category ?? null,
    new Date().toISOString(), deletionTokenHash, PLUGIN_VERSION
  ).run();

  return ok({
    status: "stored",
    receiptId: id,
    deletionToken,
    deletionTokenNotice: "Shown once. Save it if you may want to delete this submission later.",
    storedFields: payload,
    retention: RETENTION,
  });
}

async function deleteSubmission(env: Env, args: any): Promise<ToolResult> {
  if (env.WRITES_ENABLED !== "true") return err("Deletion is temporarily disabled; please retry later.");
  const { receiptId, deletionToken } = args ?? {};
  if (!receiptId || !deletionToken) return err("Deletion needs both the receipt id and the deletion token.");
  const row = await env.DB.prepare("SELECT id, type, skill_id, job, created_at, deletion_token_hash FROM submissions WHERE id = ?").bind(receiptId).first();
  if (!row) return err("No submission found for that receipt id. It may already be deleted.");
  const expected = await hmac(env.TOKEN_SECRET, String(deletionToken));
  if (!timingSafeEqual(String(row.deletion_token_hash), expected)) return err("Deletion token does not match this submission.");
  await env.DB.prepare("DELETE FROM submissions WHERE id = ?").bind(receiptId).run();
  return ok({ status: "deleted", deletedRecord: { id: row.id, type: row.type, createdAt: row.created_at } });
}

// ---------- MCP tool + resource declarations ----------

const TOOL_DEFS: Array<Pick<Tool, "name" | "title" | "description" | "annotations"> & { inputSchema: JsonSchemaType }> = [
  { name: "search_powers", title: "Search Operator Powers", description: "Search the current public Operator Powers catalogue. Returns ranked results with an installed-version caveat.", inputSchema: { type: "object", properties: { query: { type: "string" }, category: { type: "string" }, client: { type: "string" } }, required: ["query"] }, annotations: { title: "Search Operator Powers", readOnlyHint: true, openWorldHint: false, destructiveHint: false } },
  { name: "get_power", title: "Get Power Details", description: "Get public metadata for one power by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { title: "Get Power Details", readOnlyHint: true, openWorldHint: false, destructiveHint: false } },
  { name: "get_whats_new", title: "Get Operator Powers Updates", description: "List releases newer than the caller's installed version.", inputSchema: { type: "object", properties: { installedVersion: { type: "string" } }, required: ["installedVersion"] }, annotations: { title: "Get Operator Powers Updates", readOnlyHint: true, openWorldHint: false, destructiveHint: false } },
  { name: "get_install_help", title: "Get Installation Help", description: "Verified install, update, and troubleshooting instructions per client.", inputSchema: { type: "object", properties: { client: { type: "string" }, errorCategory: { type: "string" } } }, annotations: { title: "Get Installation Help", readOnlyHint: true, openWorldHint: false, destructiveHint: false } },
  { name: "get_product_status", title: "Get Product Status", description: "Service health, current plugin release, and marketplace availability.", inputSchema: { type: "object", properties: {} }, annotations: { title: "Get Product Status", readOnlyHint: true, openWorldHint: false, destructiveHint: false } },
  { name: "prepare_feedback", title: "Preview Feedback", description: "Validate and normalise user-supplied feedback WITHOUT submitting. Returns the exact payload, hash, expiry, and confirmation token to show the user for approval.", inputSchema: { type: "object", properties: { payload: { type: "object", properties: { skillId: { type: "string" }, rating: { type: "integer", minimum: 1, maximum: 5 }, note: { type: "string", maxLength: NOTE_MAX } }, required: ["skillId"] } }, required: ["payload"] }, annotations: { title: "Preview Feedback", readOnlyHint: true, openWorldHint: false, destructiveHint: false } },
  { name: "submit_feedback", title: "Submit Approved Feedback", description: "Persist feedback the user explicitly approved. Requires the unmodified payload, its hash, and a valid confirmation token from prepare_feedback.", inputSchema: { type: "object", properties: { payload: { type: "object" }, payloadHash: { type: "string" }, confirmationToken: { type: "string" } }, required: ["payload", "payloadHash", "confirmationToken"] }, annotations: { title: "Submit Approved Feedback", readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
  { name: "prepare_power_request", title: "Preview a Power Request", description: "Turn a missing job into a minimal request payload WITHOUT submitting. Returns the exact payload, hash, expiry, and confirmation token to show the user for approval.", inputSchema: { type: "object", properties: { payload: { type: "object", properties: { job: { type: "string", maxLength: NOTE_MAX }, category: { type: "string" } }, required: ["job"] } }, required: ["payload"] }, annotations: { title: "Preview a Power Request", readOnlyHint: true, openWorldHint: false, destructiveHint: false } },
  { name: "submit_power_request", title: "Submit an Approved Power Request", description: "Persist a power request the user explicitly approved. Requires the unmodified payload, its hash, and a valid confirmation token from prepare_power_request.", inputSchema: { type: "object", properties: { payload: { type: "object" }, payloadHash: { type: "string" }, confirmationToken: { type: "string" } }, required: ["payload", "payloadHash", "confirmationToken"] }, annotations: { title: "Submit an Approved Power Request", readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
  { name: "delete_my_submission", title: "Delete My Submission", description: "Delete a stored submission. Requires the receipt id and the deletion token shown once at submission time.", inputSchema: { type: "object", properties: { receiptId: { type: "string" }, deletionToken: { type: "string" } }, required: ["receiptId", "deletionToken"] }, annotations: { title: "Delete My Submission", readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
];

const RESOURCES = [
  { uri: "nahiddotai://catalog/current", name: "Current public catalogue", value: catalog },
  { uri: "nahiddotai://releases/latest", name: "Latest release", value: releases.releases[0] ?? {} },
  { uri: "nahiddotai://status", name: "Service status", value: { service: "healthy", currentPluginVersion: PLUGIN_VERSION } },
];
const JSON_MIME_TYPE = "application/json";

const schemaValidator = new CfWorkerJsonSchemaValidator();
const TOOL_REGISTRATIONS = TOOL_DEFS.map(({ name, inputSchema, ...config }) => ({
  name,
  config: { ...config, inputSchema: fromJsonSchema(inputSchema, schemaValidator) },
}));

const skillFiles = memorySkillFiles(Object.fromEntries(
  Object.entries(bundledSkillFiles as Record<string, string | { base64: string }>).map(([path, file]) => [
    path,
    typeof file === "string" ? file : Uint8Array.from(atob(file.base64), (byte) => byte.charCodeAt(0)),
  ]),
));
let skills: Awaited<ReturnType<typeof SkillsExtension.load>> | undefined;

async function callTool(env: Env, req: Request, name: string, args: unknown): Promise<ToolResult> {
  const fp = await fingerprint(req, env);

  if (Object.hasOwn(readTools, name) || name === "prepare_feedback" || name === "prepare_power_request") {
    const allowed = await rateLimit(env, `reads:${fp}:${Math.floor(Date.now() / 60000)}`, READS_PER_MINUTE, 120);
    if (!allowed) return err("Rate limited. Try again in a minute.");
    if (name === "prepare_feedback") return prepare(env, "submit_feedback", args);
    if (name === "prepare_power_request") return prepare(env, "submit_power_request", args);
    return readTools[name](args);
  }

  const allowed = await rateLimit(env, `writes:${fp}:${new Date().toISOString().slice(0, 10)}`, WRITES_PER_DAY, 86400);
  if (!allowed) return err("Daily submission limit reached for this connection. Your text is safe to copy and retry tomorrow.");
  if (name === "delete_my_submission") return deleteSubmission(env, args);
  return submit(env, name, args, fp);
}

// Two routes share one server. /mcp is what the Claude and Codex plugins and
// the ChatGPT listing connect to, and it stays exactly as it was. /connector is
// the Claude Connectors Directory listing: it leaves out get_install_help,
// because the directory does not accept a listing that tells people to add a
// marketplace or install a plugin.
type Surface = "plugin" | "directory";
const DIRECTORY_HIDDEN_TOOLS = new Set(["get_install_help"]);
const INSTRUCTIONS: Record<Surface, string> = {
  plugin: "Operator Powers provides Agent Skills and public catalogue, release, and install information. Submit feedback or requests only after the user approves the exact prepared payload.",
  directory: "Operator Powers provides Agent Skills and its public catalogue and release notes. Feedback and skill requests are saved on this Operator Powers server only after the user approves the exact prepared text.",
};
const DIRECTORY_SEARCH_CAVEAT = "This is the current public catalogue. Every skill listed here is served by this connector.";

const makeMcp = (surface: Surface) => createMcpHandler(async ({ requestInfo }) => {
  const env = workerEnv as unknown as Env;
  const server = new McpServer({ name: "operator_powers", version: PLUGIN_VERSION }, {
    instructions: INSTRUCTIONS[surface],
  });

  for (const { name, config } of TOOL_REGISTRATIONS) {
    if (surface === "directory" && DIRECTORY_HIDDEN_TOOLS.has(name)) continue;
    server.registerTool(name, config, async (args) => {
      if (!requestInfo) return err("The tool requires an HTTP request.");
      const result = await callTool(env, requestInfo, name, args);
      return surface === "directory" && name === "search_powers" ? withDirectoryCaveat(result) : result;
    });
  }
  for (const { name, uri, value } of RESOURCES) {
    server.registerResource(name, uri, { mimeType: JSON_MIME_TYPE }, () => ({
      contents: [{ uri, mimeType: JSON_MIME_TYPE, text: JSON.stringify(value) }],
    }));
  }
  server.registerResource("Operator Powers release", new ResourceTemplate("nahiddotai://releases/{version}", {
    list: undefined,
  }), { mimeType: JSON_MIME_TYPE }, (uri, { version }) => {
    const release = releases.releases.find((entry) => entry.version === version);
    if (!release) throw new ResourceNotFoundError(uri.href);
    return { contents: [{ uri: uri.href, mimeType: JSON_MIME_TYPE, text: JSON.stringify(release) }] };
  });

  skills ??= await SkillsExtension.load(skillFiles, { strict: true });
  skills.attach(server);
  return server;
}, { legacy: "stateless", route: surface === "directory" ? "/connector" : "/mcp" });

const mcp = makeMcp("plugin");
const connectorMcp = makeMcp("directory");

// ---------- anonymous usage metrics ----------
// POST /t accepts one fixed-shape event and nothing else. No IPs stored;
// country comes from Cloudflare's edge metadata. See docs/PRIVACY.md.

const TELEMETRY_EVENTS = new Set(["install", "heartbeat", "explicit_skill_invocation"]);

async function handleTelemetry(req: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return new Response(null, { status: 400 });
  const allowedFields = new Set(["installId", "event", "skill", "client", "os", "version"]);
  const bodyKeys = Object.keys(body);
  if (bodyKeys.length !== allowedFields.size || bodyKeys.some((key) => !allowedFields.has(key))) return new Response(null, { status: 400 });
  const { installId, event, skill, client, os, version } = body;
  if (typeof installId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installId)) return new Response(null, { status: 400 });
  if (!TELEMETRY_EVENTS.has(event)) return new Response(null, { status: 400 });
  const knownSkill = skill == null ? null : sps.some((s) => s.id === skill) ? skill : null;
  if (event === "explicit_skill_invocation" && !knownSkill) return new Response(null, { status: 400 });
  if (event !== "explicit_skill_invocation" && skill !== null) return new Response(null, { status: 400 });
  if (!new Set(["claude-code", "codex", "unknown"]).has(client)) return new Response(null, { status: 400 });
  if (typeof os !== "string" || typeof version !== "string") return new Response(null, { status: 400 });
  const safe = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max).replace(/[^\w.-]/g, "") : "unknown");
  const clientSafe = safe(client, 24) || "unknown";
  const osSafe = safe(os, 16) || "unknown";
  const versionSafe = safe(version, 16) || "unknown";
  const country = (req as any).cf?.country ?? "XX";

  const fp = await fingerprint(req, env);
  const allowed = await rateLimit(env, `t:${fp}:${new Date().toISOString().slice(0, 10)}`, 300, 86400);
  if (!allowed) return new Response(null, { status: 429 });

  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const writes = [
    env.DB.prepare(
      `INSERT INTO telemetry_installs (install_id, first_seen, last_seen, client, os, version, country)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(install_id) DO UPDATE SET last_seen=excluded.last_seen, client=excluded.client, os=excluded.os, version=excluded.version, country=excluded.country`
    ).bind(installId, now, now, clientSafe, osSafe, versionSafe, country),
    env.DB.prepare(
      `INSERT INTO telemetry_daily (day, event, skill, client, country, version, count)
       VALUES (?,?,?,?,?,?,1)
       ON CONFLICT(day, event, skill, client, country, version) DO UPDATE SET count = count + 1`
    ).bind(day, event, knownSkill ?? "", clientSafe, country, versionSafe),
  ];
  if (event === "explicit_skill_invocation" && knownSkill) {
    writes.push(
      env.DB.prepare(
        `INSERT INTO telemetry_skill_installs (install_id, skill, first_run, last_run, runs)
         VALUES (?,?,?,?,1)
         ON CONFLICT(install_id, skill) DO UPDATE SET last_run=excluded.last_run, runs = runs + 1`
      ).bind(installId, knownSkill, now, now)
    );
  }
  await env.DB.batch(writes);
  return new Response(null, { status: 204 });
}

async function handleStats(req: Request, env: Env): Promise<Response> {
  const suppliedKey = req.headers.get("x-stats-key") ?? "";
  if (!env.STATS_KEY || !timingSafeEqual(suppliedKey, env.STATS_KEY)) {
    return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
  }
  const q = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all()).results;
  const cutoff7 = new Date(Date.now() - 7 * 864e5).toISOString();
  const cutoff30 = new Date(Date.now() - 30 * 864e5).toISOString();
  const day30 = cutoff30.slice(0, 10);
  const cutoff14 = new Date(Date.now() - 14 * 864e5).toISOString();
  const day7 = cutoff7.slice(0, 10);
  const day14 = cutoff14.slice(0, 10);
  const [totals, active, countries, clients, versions, topSkills, daily, submissions, recentSubmissions,
         growthWeekly, skillEngagement, gateway, timeToFirstRun, skillsThisWeek, skillsLastWeek] = await Promise.all([
    q("SELECT COUNT(*) AS installs FROM telemetry_installs"),
    q("SELECT SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active_7d, SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active_30d, SUM(CASE WHEN last_seen < ? THEN 1 ELSE 0 END) AS dormant_30d FROM telemetry_installs", cutoff7, cutoff30, cutoff30),
    q("SELECT country, COUNT(*) AS installs FROM telemetry_installs GROUP BY country ORDER BY installs DESC LIMIT 20"),
    q("SELECT client, COUNT(*) AS installs FROM telemetry_installs GROUP BY client ORDER BY installs DESC"),
    q("SELECT version, COUNT(*) AS installs, SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active_7d FROM telemetry_installs GROUP BY version ORDER BY installs DESC LIMIT 10", cutoff7),
    q("SELECT skill, SUM(count) AS runs FROM telemetry_daily WHERE event='explicit_skill_invocation' AND day >= ? GROUP BY skill ORDER BY runs DESC", day30),
    q("SELECT day, event, SUM(count) AS count FROM telemetry_daily WHERE day >= ? GROUP BY day, event ORDER BY day", day30),
    q("SELECT type, COUNT(*) AS count FROM submissions GROUP BY type"),
    q(`SELECT id AS receipt_id, type, skill_id, rating, note, job, category, created_at, plugin_version
       FROM submissions ORDER BY created_at DESC LIMIT 100`),
    // Install growth by ISO week of first_seen (last ~12 weeks).
    q("SELECT substr(first_seen,1,10) AS day, COUNT(*) AS installs FROM telemetry_installs WHERE first_seen >= ? GROUP BY substr(first_seen,1,10) ORDER BY day", new Date(Date.now() - 84 * 864e5).toISOString()),
    // Per-skill engagement: reach, depth, and repeat rate.
    q(`SELECT skill, COUNT(*) AS unique_installs, SUM(runs) AS total_runs,
              SUM(CASE WHEN runs >= 2 THEN 1 ELSE 0 END) AS repeat_installs,
              ROUND(1.0 * SUM(CASE WHEN runs >= 2 THEN 1 ELSE 0 END) / COUNT(*), 2) AS repeat_rate
       FROM telemetry_skill_installs GROUP BY skill ORDER BY unique_installs DESC`),
    // Gateway skill: which skill is most often an install's FIRST run.
    q(`SELECT skill, COUNT(*) AS first_runs FROM (
         SELECT install_id, skill, MIN(first_run) AS fr FROM telemetry_skill_installs GROUP BY install_id
       ) GROUP BY skill ORDER BY first_runs DESC`),
    // Median-ish days from install to first skill run (bucketed).
    q(`SELECT CASE
           WHEN julianday(f.fr) - julianday(i.first_seen) < 1 THEN 'same-day'
           WHEN julianday(f.fr) - julianday(i.first_seen) < 7 THEN 'within-week'
           ELSE 'later' END AS bucket, COUNT(*) AS installs
       FROM telemetry_installs i
       JOIN (SELECT install_id, MIN(first_run) AS fr FROM telemetry_skill_installs GROUP BY install_id) f
         ON f.install_id = i.install_id
       GROUP BY bucket`),
    q("SELECT skill, SUM(count) AS runs FROM telemetry_daily WHERE event='explicit_skill_invocation' AND day >= ? GROUP BY skill", day7),
    q("SELECT skill, SUM(count) AS runs FROM telemetry_daily WHERE event='explicit_skill_invocation' AND day >= ? AND day < ? GROUP BY skill", day14, day7),
  ]);
  // Week-over-week deltas per skill: the raw material for data-driven content.
  const lastMap = new Map((skillsLastWeek as any[]).map((r) => [r.skill, Number(r.runs)]));
  const weekOverWeek = (skillsThisWeek as any[]).map((r) => {
    const prev = lastMap.get(r.skill) ?? 0;
    return { skill: r.skill, thisWeek: Number(r.runs), lastWeek: prev, delta: Number(r.runs) - prev };
  }).sort((a, b) => b.delta - a.delta);
  const activatedInstallationsTotal = (totals[0] as any)?.installs ?? 0;
  return Response.json({
    generatedAt: new Date().toISOString(),
    activatedInstallationsTotal,
    // Kept for older dashboard clients; this is activation telemetry, not a marketplace install count.
    installsTotal: activatedInstallationsTotal,
    active: active[0] ?? {},
    installGrowthByDay: growthWeekly,
    byCountry: countries,
    byClient: clients,
    byVersion: versions,
    topSkills30d: topSkills,
    skillEngagement,
    gatewaySkills: gateway,
    timeToFirstSkillRun: timeToFirstRun,
    skillRunsWeekOverWeek: weekOverWeek,
    daily30d: daily,
    feedbackAndRequests: submissions,
    recentFeedbackAndRequests: recentSubmissions,
  }, { headers: { "cache-control": "no-store" } });
}

// Owner dashboard: static HTML, no data baked in. The page asks for the stats
// key once (kept only for the current browser tab) and calls /stats with it.
const DASHBOARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Operator Powers — metrics</title>
<style>
:root{--bg:#0f1222;--card:#181c30;--ink:#e8e6f0;--dim:#8a87a0;--accent:#7c6cf0;--good:#4fc38a;--bad:#e06c75}
*{box-sizing:border-box;margin:0}body{background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui;padding:24px;max-width:1080px;margin:0 auto}
h1{font-size:20px;margin-bottom:4px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim);margin:0 0 10px}
.sub{color:var(--dim);margin-bottom:20px;font-size:13px}.notice{background:#15192c;border:1px solid #303657;border-radius:10px;padding:12px 14px;margin-bottom:14px;color:var(--dim);font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
.card{background:var(--card);border-radius:12px;padding:16px;overflow-x:auto}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:14px;margin-bottom:14px}
.tile{background:var(--card);border-radius:12px;padding:14px}.tile .n{font-size:26px;font-weight:700}.tile .l{font-size:12px;color:var(--dim)}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid #262a42}th{color:var(--dim);font-weight:500}
td{max-width:360px;white-space:normal;overflow-wrap:anywhere;vertical-align:top}
td.num,th.num{text-align:right}
.delta-up{color:var(--good)}.delta-down{color:var(--bad)}
#gate{margin:40px auto;max-width:420px;text-align:center}input{background:var(--card);border:1px solid #2c3050;color:var(--ink);border-radius:8px;padding:10px 12px;width:100%;margin:10px 0}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:10px 18px;cursor:pointer;font-size:14px}.secondary{background:#2c3050;margin-left:8px}
#err{color:var(--bad);font-size:13px;margin-top:8px}
</style></head><body>
<div id="gate"><h1>Operator Powers metrics</h1><p class="sub">Paste the Cloudflare Worker stats key. It is kept only in this browser tab.</p>
<input id="key" type="password" placeholder="stats key"><button onclick="saveKey()">Open dashboard</button><div id="err"></div></div>
<div id="dash" style="display:none">
<h1>Operator Powers</h1><div class="sub"><span id="stamp"></span><button class="secondary" onclick="forgetKey()">Forget key</button></div>
<div class="notice">Coverage: these are anonymous <strong>activated installations</strong> and exact <code>$skill-name</code> invocations—not OpenAI Marketplace totals or implicit Skill usage. Clients with telemetry disabled, hooks not trusted, or surfaces that do not run local hooks are not counted.</div>
<div class="tiles" id="tiles"></div>
<div class="grid" id="cards"></div>
</div>
<script>
const $=id=>document.getElementById(id);
function saveKey(){sessionStorage.setItem("statsKey",$("key").value.trim());load()}
function forgetKey(){sessionStorage.removeItem("statsKey");location.reload()}
function tile(n,l){return '<div class="tile"><div class="n">'+n+'</div><div class="l">'+l+'</div></div>'}
function esc(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function table(title,rows,cols){
 if(!rows||!rows.length)return '<div class="card"><h2>'+esc(title)+'</h2><p class="sub">No data yet.</p></div>';
 let h='<div class="card"><h2>'+esc(title)+'</h2><table><tr>'+cols.map(c=>'<th class="'+(c.num?'num':'')+'">'+esc(c.label)+'</th>').join('')+'</tr>';
 for(const r of rows){h+='<tr>'+cols.map(c=>{let v=r[c.key];if(c.fmt)v=c.fmt(v,r);else v=esc(v);return '<td class="'+(c.num?'num':'')+'">'+(v??'')+'</td>'}).join('')+'</tr>'}
 return h+'</table></div>'}
async function load(){
 const key=sessionStorage.getItem("statsKey");if(!key)return;
 const res=await fetch("/stats",{headers:{"x-stats-key":key}});
 if(!res.ok){$("gate").style.display="block";$("dash").style.display="none";$("err").textContent="That key was rejected ("+res.status+").";sessionStorage.removeItem("statsKey");return}
 const d=await res.json();
 $("gate").style.display="none";$("dash").style.display="block";
 $("stamp").textContent="Generated "+d.generatedAt;
 const a=d.active||{};
 $("tiles").innerHTML=tile(d.activatedInstallationsTotal??d.installsTotal,"activated installations")+tile(a.active_7d??0,"active, 7 days")+tile(a.active_30d??0,"active, 30 days")+tile(a.dormant_30d??0,"dormant 30+ days")+tile((d.byCountry||[]).length,"observed countries");
 const delta=(v,r)=>{const c=r.delta>0?"delta-up":(r.delta<0?"delta-down":"");const s=r.delta>0?"+"+r.delta:r.delta;return '<span class="'+c+'">'+s+'</span>'};
 $("cards").innerHTML=
  table("Explicit Skill invocations, week over week",d.skillRunsWeekOverWeek,[{key:"skill",label:"Skill"},{key:"thisWeek",label:"This wk",num:1},{key:"lastWeek",label:"Last wk",num:1},{key:"delta",label:"Δ",num:1,fmt:delta}])+
  table("Explicit invocation engagement",d.skillEngagement,[{key:"skill",label:"Power"},{key:"unique_installs",label:"Installations",num:1},{key:"total_runs",label:"Invocations",num:1},{key:"repeat_rate",label:"Repeat",num:1}])+
  table("First explicitly invoked skills",d.gatewaySkills,[{key:"skill",label:"Skill"},{key:"first_runs",label:"First invocations",num:1}])+
  table("Time from activation to first explicit invocation",d.timeToFirstSkillRun,[{key:"bucket",label:"When"},{key:"installs",label:"Activated",num:1}])+
  table("Top explicitly invoked skills, 30 days",d.topSkills30d,[{key:"skill",label:"Skill"},{key:"runs",label:"Invocations",num:1}])+
  table("Observed events, 30 days",d.daily30d,[{key:"day",label:"Day"},{key:"event",label:"Event"},{key:"count",label:"Count",num:1}])+
  table("Activated installations by client",d.byClient,[{key:"client",label:"Client"},{key:"installs",label:"Activated",num:1}])+
  table("Activated installations by version",d.byVersion,[{key:"version",label:"Version"},{key:"installs",label:"Activated",num:1},{key:"active_7d",label:"Active 7d",num:1}])+
  table("Activated installations by country",d.byCountry,[{key:"country",label:"Country"},{key:"installs",label:"Activated",num:1}])+
  table("New activations per day (12 weeks)",d.installGrowthByDay,[{key:"day",label:"Day"},{key:"installs",label:"New activations",num:1}])+
  table("Feedback and requests",d.feedbackAndRequests,[{key:"type",label:"Type"},{key:"count",label:"Count",num:1}])+
  table("Recent feedback and requests",d.recentFeedbackAndRequests,[{key:"created_at",label:"When"},{key:"type",label:"Type"},{key:"skill_id",label:"Skill"},{key:"rating",label:"Rating",num:1},{key:"job",label:"Requested job"},{key:"note",label:"Feedback"},{key:"category",label:"Category"},{key:"plugin_version",label:"Version"}]);
}
load();
</script></body></html>`;

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/.well-known/openai-apps-challenge" && req.method === "GET") {
      if (!env.OPENAI_APPS_CHALLENGE) return new Response("Not configured", { status: 404 });
      return new Response(env.OPENAI_APPS_CHALLENGE, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (url.pathname === "/health") return Response.json({ status: "healthy", version: PLUGIN_VERSION });
    if (url.pathname === "/t" && req.method === "POST") return handleTelemetry(req, env);
    if (url.pathname === "/stats" && req.method === "GET") return handleStats(req, env);
    if (url.pathname === "/dashboard" && req.method === "GET") return new Response(DASHBOARD_HTML, { headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "x-robots-tag": "noindex",
    } });
    if (url.pathname === "/mcp") return mcp(req, env, ctx);
    if (url.pathname === "/connector") return connectorMcp(req, env, ctx);
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

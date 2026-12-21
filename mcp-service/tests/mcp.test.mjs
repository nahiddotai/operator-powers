import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_readConfig, unstable_splitSqlQuery } from "wrangler";

const service = new URL("../", import.meta.url);
const plugin = new URL("../../plugins/operator-powers/", import.meta.url);
const catalogue = JSON.parse(readFileSync(new URL("catalog/powers.json", plugin)));
const release = JSON.parse(readFileSync(new URL("catalog/release.json", plugin)));
const bundle = JSON.parse(readFileSync(new URL("src/skill-files.generated.json", service)));
const workDir = mkdtempSync(join(tmpdir(), "operator-powers-mcp-"));
const url = new URL("http://localhost/mcp");
const statsKey = "operator-powers-isolated-stats-key";
let worker;
let db;
let kv;
let modern;

function runWorker(writesEnabled = "true") {
  // Wrangler packages the real entry point. The test runtime uses its date and
  // flags only. It never gets the production binding IDs or local secret files.
  const { compatibility_date, compatibility_flags } = unstable_readConfig({
    config: fileURLToPath(new URL("wrangler.jsonc", service)),
  });
  return new Miniflare(convertV4MiniflareOptions({
    script: readFileSync(join(workDir, "index.js"), "utf8"),
    modules: true,
    compatibilityDate: compatibility_date,
    compatibilityFlags: compatibility_flags,
    d1Databases: { DB: "isolated-operator-powers-db" },
    kvNamespaces: { RATE_KV: "isolated-operator-powers-kv" },
    d1Persist: false,
    kvPersist: false,
    cf: false,
    bindings: {
      TOKEN_SECRET: "operator-powers-isolated-token-secret",
      STATS_KEY: statsKey,
      OPENAI_APPS_CHALLENGE: "test-domain-challenge",
      WRITES_ENABLED: writesEnabled,
    },
  }));
}

async function connect(runtime, versionNegotiation = { mode: { pin: "2026-07-28" } }, endpoint = url) {
  const client = new Client({ name: "operator-powers-tests", version: "1.0.0" }, { versionNegotiation });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (input, init) => runtime.dispatchFetch(input, init),
  });
  await client.connect(transport);
  return client;
}

async function call(client, name, args = {}, expectedError = undefined) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0]?.text;
  if (expectedError) {
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.match(text, expectedError);
    return;
  }
  assert.notEqual(result.isError, true, text);
  return JSON.parse(text);
}

async function submissions() {
  return (await db.prepare("SELECT id, type, skill_id, rating, note, job, category FROM submissions ORDER BY type").all())
    .results;
}

function approval(prepared) {
  assert.equal(prepared.status, "approval_required");
  const { payload, payloadHash, confirmationToken } = prepared;
  return { payload, payloadHash, confirmationToken };
}

before(async () => {
  execFileSync(process.execPath, [
    "node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run", "--outdir", workDir,
  ], {
    cwd: service,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    stdio: "inherit",
  });
  worker = runWorker();
  db = await worker.getD1Database("DB");
  kv = await worker.getKVNamespace("RATE_KV");
  const schema = readFileSync(new URL("schema.sql", service), "utf8");
  await db.batch(unstable_splitSqlQuery(schema).map((statement) => db.prepare(statement)));
  modern = await connect(worker);
});

after(async () => {
  try {
    await modern?.close();
    await worker?.dispose();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("raw Streamable HTTP advertises skills and keeps the legacy handshake compatible", async () => {
  const revision = "2026-07-28";
  const extension = "io.modelcontextprotocol/skills";
  const clientInfo = { name: "wire-probe", version: "1.0.0" };
  const meta = {
    "io.modelcontextprotocol/protocolVersion": revision,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  let id = 0;

  async function rpc(method, params, headers = {}) {
    const response = await worker.dispatchFetch(url, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const body = await response.text();
    const message = response.headers.get("content-type")?.includes("text/event-stream")
      ? body.split(/\r?\n/).find((line) => line.startsWith("data: "))?.slice(6)
      : body;
    const json = JSON.parse(message);
    assert.equal(json.id, id);
    return { status: response.status, ...json };
  }

  function modernRpc(method, params = {}) {
    return rpc(method, { ...params, _meta: meta }, {
      "MCP-Protocol-Version": revision,
      "Mcp-Method": method,
      ...(method === "resources/read" ? { "Mcp-Name": params.uri } : {}),
    });
  }

  const discover = await modernRpc("server/discover");
  assert.equal(discover.status, 200, JSON.stringify(discover.error));
  assert.ok(discover.result.supportedVersions.includes(revision));
  assert.ok(discover.result.capabilities.resources);
  assert.deepEqual(discover.result.capabilities.extensions[extension], { directoryRead: true });

  const listing = await modernRpc("skills/list");
  assert.equal(listing.status, 200);
  assert.equal(listing.result.skills.length, catalogue.powers.length);
  const uri = "skill://plain-ai-explainer/SKILL.md";
  const skill = listing.result.skills.find((entry) => entry.uri === uri);
  assert.equal(skill.frontmatter.name, "plain-ai-explainer");
  assert.deepEqual((await modernRpc("skills/get", { uri })).result.skill, skill);
  const { contents: [file] } = (await modernRpc("resources/read", { uri })).result;
  const metadata = skill.resources.find((resource) => resource.uri === uri);
  assert.equal(file.uri, uri);
  assert.equal(Buffer.byteLength(file.text), metadata.size);
  assert.equal(`sha256:${createHash("sha256").update(file.text).digest("hex")}`, metadata.digest);
  const unknown = await modernRpc("skills/get", { uri: "skill://missing/SKILL.md" });
  assert.equal(unknown.error.code, -32602);
  const invalid = await rpc("skills/list", {}, { "MCP-Protocol-Version": revision, "Mcp-Method": "skills/list" });
  assert.equal(invalid.status, 400);

  for (const protocolVersion of ["2025-06-18", "2025-11-25"]) {
    const legacy = await rpc("initialize", { protocolVersion, capabilities: {}, clientInfo });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.result.protocolVersion, protocolVersion);
    assert.deepEqual(legacy.result.capabilities.extensions[extension], { directoryRead: true });
    const headers = { "MCP-Protocol-Version": protocolVersion };
    assert.equal((await rpc("tools/list", {}, headers)).result.tools.length, 10);
    assert.equal((await rpc("skills/list", {}, headers)).result.skills.length, catalogue.powers.length);
  }
});

test("current MCP discovery serves all catalogue skills and every verified file", async () => {
  assert.equal(modern.getServerVersion().name, "operator_powers");
  assert.equal(modern.getServerVersion().version, release.version);
  const skills = new SkillsClient(modern);
  assert.equal(skills.supported, true);
  assert.equal(skills.directoryRead, true);
  const listing = await skills.list();
  assert.deepEqual(
    listing.skills.map(({ frontmatter }) => frontmatter.name).sort(),
    catalogue.powers.map(({ id }) => id).sort(),
  );

  const servedPaths = [];
  for (const skill of listing.skills) {
    const lookup = await skills.get(skill.uri);
    assert.deepEqual(lookup.skill, skill);
    for (const { uri } of skill.resources) {
      const relativePath = decodeURIComponent(uri.slice("skill://".length));
      const file = await skills.read(skill, uri);
      const expected = bundle[relativePath];
      assert.ok(expected !== undefined, relativePath);
      const bytes = typeof expected === "string" ? Buffer.from(expected) : Buffer.from(expected.base64, "base64");
      assert.equal(file.verified, true);
      assert.deepEqual(Buffer.from(file.bytes), bytes, relativePath);
      servedPaths.push(relativePath);
    }
  }
  assert.deepEqual(servedPaths.sort(), Object.keys(bundle).sort());

  const requiredResources = {
    "start-here": ["references/powers.json", "references/routing-contracts.md"],
    "find-a-power": ["references/powers.json", "references/routing-contracts.md"],
    "request-a-power": ["references/powers.json"],
    "whats-new": ["references/release.json"],
    "plain-ai-explainer": ["references/approved-agents-md-thread.md", "scripts/check_thread.py"],
  };
  for (const [name, references] of Object.entries(requiredResources)) {
    const { skill } = await skills.get(`skill://${name}/SKILL.md`);
    const main = await skills.read(skill);
    for (const ref of references) {
      assert.ok(main.text.includes(ref), `${name} should mention ${ref}`);
      assert.equal((await skills.read(skill, ref)).verified, true);
    }
  }
  const startHere = await skills.get("skill://start-here/SKILL.md");
  assert.deepEqual(JSON.parse((await skills.read(startHere.skill, "references/powers.json")).text), catalogue);
  const releaseNotes = await skills.get("skill://whats-new/SKILL.md");
  assert.deepEqual(JSON.parse((await skills.read(releaseNotes.skill, "references/release.json")).text), release);
  const audit = await skills.get("skill://operator-audit/SKILL.md");
  assert.match((await skills.read(audit.skill)).text, /summary the user deliberately provides/);
  assert.deepEqual(catalogue.powers.find(({ id }) => id === "operator-audit").permissions, {
    localReads: "none", localWrites: "none", network: false, externalWrites: false,
  });

  await assert.rejects(skills.get("skill://missing/SKILL.md"));
  await assert.rejects(modern.readResource({ uri: "skill://meeting-miner/evals/evals.json" }));
  await assert.rejects(modern.readResource({ uri: "skill://missing/SKILL.md" }));
  assert.deepEqual((await kv.list()).keys, []);
  assert.deepEqual(await submissions(), []);
});

test("the 2025 client keeps its tool names, approval annotations, and catalogue resources", async (t) => {
  const legacy = await connect(worker, { mode: "legacy" });
  t.after(() => legacy.close());
  assert.equal(legacy.getServerVersion().name, "operator_powers");
  const init20250618 = await worker.dispatchFetch(url, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy-probe", version: "1.0.0" } },
    }),
  });
  assert.ok(init20250618.ok);
  assert.match(await init20250618.text(), /"protocolVersion"\s*:\s*"2025-06-18"/);
  const { tools } = await legacy.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "delete_my_submission", "get_install_help", "get_power", "get_product_status", "get_whats_new",
    "prepare_feedback", "prepare_power_request", "search_powers", "submit_feedback", "submit_power_request",
  ]);
  for (const tool of tools) {
    assert.ok(tool.title);
    assert.equal(tool.annotations.readOnlyHint, !/^(submit_|delete_)/.test(tool.name));
    assert.equal(tool.annotations.destructiveHint, tool.name === "delete_my_submission");
  }
  assert.deepEqual((await modern.listTools()).tools, tools);

  const result = await call(legacy, "search_powers", { query: "meeting miner" });
  assert.equal(result.results[0].id, "meeting-miner");
  assert.equal((await call(legacy, "get_power", { id: "operator-audit" })).permissions.localReads, "none");
  assert.equal((await call(legacy, "get_whats_new", { installedVersion: "1.0.1" })).currentVersion, release.version);
  assert.match((await call(legacy, "get_install_help", { client: "claude-code" })).instructions, /Claude Code/);
  assert.equal((await call(legacy, "get_product_status")).service, "healthy");
  const { resources } = await legacy.listResources();
  assert.ok(resources.some(({ uri }) => uri === "nahiddotai://catalog/current"));
  const { contents: [catalogueResource] } = await legacy.readResource({ uri: "nahiddotai://catalog/current" });
  assert.deepEqual(JSON.parse(catalogueResource.text), catalogue);
  const { contents: [historicRelease] } = await legacy.readResource({ uri: "nahiddotai://releases/1.0.1" });
  assert.equal(JSON.parse(historicRelease.text).version, "1.0.1");
});

test("the directory connector route serves the same skills without install help", async (t) => {
  const directory = await connect(worker, undefined, new URL("http://localhost/connector"));
  const legacyDirectory = await connect(worker, { mode: "legacy" }, new URL("http://localhost/connector"));
  t.after(() => Promise.all([directory.close(), legacyDirectory.close()]));

  const { tools } = await legacyDirectory.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "delete_my_submission", "get_power", "get_product_status", "get_whats_new",
    "prepare_feedback", "prepare_power_request", "search_powers", "submit_feedback", "submit_power_request",
  ]);
  assert.deepEqual((await directory.listTools()).tools, tools);
  await assert.rejects(legacyDirectory.callTool({ name: "get_install_help", arguments: { client: "claude-code" } }), /not found/);
  assert.doesNotMatch(legacyDirectory.getInstructions() ?? "", /install/i);

  const search = await call(legacyDirectory, "search_powers", { query: "meeting miner" });
  assert.equal(search.results[0].id, "meeting-miner");
  assert.doesNotMatch(search.caveat, /plugin|install/i);

  const skills = new SkillsClient(directory);
  const skill = await skills.get("skill://meeting-miner/SKILL.md");
  assert.ok(skill);

  // The plugin route is unchanged.
  const plugin = await connect(worker, { mode: "legacy" });
  t.after(() => plugin.close());
  assert.ok((await plugin.listTools()).tools.some(({ name }) => name === "get_install_help"));
  assert.match((await call(plugin, "search_powers", { query: "meeting miner" })).caveat, /plugin update/);
});

test("feedback and requests require a matching approval payload, persist in D1, and can be deleted", async () => {
  const feedback = { skillId: "operator-audit", rating: 5, note: "Synthetic feedback from the isolated test." };
  const request = { job: "Turn a synthetic test case into a reusable checklist.", category: "Setup and Systems" };

  const approvedFeedback = approval(await call(modern, "prepare_feedback", { payload: feedback }));
  const approvedRequest = approval(await call(modern, "prepare_power_request", { payload: request }));
  assert.deepEqual(approvedFeedback.payload, feedback);
  assert.deepEqual(approvedRequest.payload, request);
  assert.deepEqual(await submissions(), []);

  await call(modern, "submit_feedback", {
    ...approvedFeedback, payload: { ...feedback, rating: 4 },
  }, /does not match its hash/);
  await call(modern, "submit_feedback", {
    ...approvedFeedback, confirmationToken: "submit_feedback.0.expired",
  }, /expired/);
  await call(modern, "submit_power_request", {
    ...approvedRequest, confirmationToken: approvedFeedback.confirmationToken,
  }, /does not match this action/);
  assert.deepEqual(await submissions(), []);

  const storedFeedback = await call(modern, "submit_feedback", approvedFeedback);
  const storedRequest = await call(modern, "submit_power_request", approvedRequest);
  assert.equal(storedFeedback.status, "stored");
  assert.equal(storedRequest.status, "stored");
  assert.deepEqual(await submissions(), [
    { id: storedFeedback.receiptId, type: "feedback", skill_id: feedback.skillId, rating: 5, note: feedback.note, job: null, category: null },
    { id: storedRequest.receiptId, type: "request", skill_id: null, rating: null, note: null, ...request },
  ]);
  await call(modern, "submit_feedback", approvedFeedback, /already used/);
  await call(modern, "delete_my_submission", {
    receiptId: storedFeedback.receiptId, deletionToken: "wrong-token",
  }, /does not match/);
  for (const { receiptId, deletionToken } of [storedFeedback, storedRequest]) {
    assert.equal((await call(modern, "delete_my_submission", { receiptId, deletionToken })).status, "deleted");
  }
  assert.deepEqual(await submissions(), []);
  assert.equal((await kv.list({ prefix: "used-token:" })).keys.length, 2);
  const [globalCounter] = (await kv.list({ prefix: "global-writes:" })).keys;
  assert.equal(await kv.get(globalCounter.name), "2");
  const deletes = { receiptId: storedFeedback.receiptId, deletionToken: storedFeedback.deletionToken };
  await call(modern, "delete_my_submission", deletes, /No submission found/);
  await call(modern, "delete_my_submission", deletes, /Daily submission limit/);
});

test("the write switch blocks submissions while skills stay available", async (t) => {
  const readOnlyWorker = runWorker("false");
  t.after(() => readOnlyWorker.dispose());
  const client = await connect(readOnlyWorker);
  t.after(() => client.close());
  const skill = await new SkillsClient(client).get("skill://operator-audit/SKILL.md");
  assert.equal(skill.skill.frontmatter.name, "operator-audit");
  const prepared = approval(await call(client, "prepare_feedback", { payload: { skillId: "operator-audit" } }));
  await call(client, "submit_feedback", prepared, /temporarily disabled/);
});

test("the existing health, dashboard, telemetry, and domain verification routes respond", async () => {
  const fetch = (path, init) => worker.dispatchFetch(new URL(path, url), init);
  assert.deepEqual(await (await fetch("/health")).json(), { status: "healthy", version: release.version });
  assert.equal(await (await fetch("/.well-known/openai-apps-challenge")).text(), "test-domain-challenge");
  const dashboard = await fetch("/dashboard");
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.headers.get("Content-Security-Policy"), /default-src 'none'/);
  assert.equal((await fetch("/stats")).status, 403);
  assert.equal((await fetch("/stats", { headers: { "x-stats-key": statsKey } })).status, 200);
  const installId = "533edd61-b48f-4679-a7b1-a6faec3dc590";
  const telemetry = await fetch("/t", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ installId, event: "install", skill: null, client: "codex", os: "darwin", version: release.version }),
  });
  assert.ok(telemetry.ok, await telemetry.text());
  assert.ok(await db.prepare("SELECT install_id FROM telemetry_installs WHERE install_id = ?").bind(installId).first());
  assert.equal((await fetch("/missing")).status, 404);
});

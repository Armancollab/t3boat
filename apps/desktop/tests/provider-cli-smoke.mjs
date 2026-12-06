// Optional Linux integration check. Requires openssl, claude and codex on PATH.
// Both CLIs run with an isolated home, synthetic credentials and a loopback TLS gateway.
import { providerFiles } from "../src-tauri/src/machine/providers.mjs";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:https";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { join } from "node:path";
const home = mkdtempSync("/tmp/t3boat-cli-"),
  ram = mkdtempSync("/dev/shm/t3boat-cli-");
const ca = join(ram, "ca.crt"),
  key = join(ram, "key"),
  leaf = join(ram, "leaf.pem");
const ssl = spawnSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    join(ram, "ca.key"),
    "-out",
    ca,
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-days",
    "1",
  ],
  { stdio: "ignore" },
);
assert.equal(ssl.status, 0);
for (const args of [
  [
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    key,
    "-out",
    join(ram, "req"),
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  ],
  [
    "x509",
    "-req",
    "-in",
    join(ram, "req"),
    "-CA",
    ca,
    "-CAkey",
    join(ram, "ca.key"),
    "-days",
    "1",
    "-CAcreateserial",
    "-copy_extensions",
    "copy",
    "-out",
    leaf,
  ],
])
  assert.equal(spawnSync("openssl", args, { stdio: "ignore" }).status, 0);
const credentials = { apiKey: "fixture-ONLY-789-endpoint", headers: { "X-Test": "fixture-tenant-header" } };
const requests = [];
const server = createServer({ cert: readFileSync(leaf), key: readFileSync(key) }, async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const data = body ? JSON.parse(body) : {};
  const valid =
    req.headers.authorization === "Bearer " + credentials.apiKey &&
    req.headers["x-test"] === credentials.headers["X-Test"];
  const path = req.url.split("?")[0];

  if (!valid) {
    res.writeHead(401).end("{}");
    return;
  }
  if (!["/v1/messages", "/v1/responses"].includes(path)) {
    res.writeHead(404).end("{}");
    return;
  }
  requests.push({ path, model: data.model });
  const claude = path.endsWith("/messages");
  const message = {
    type: "message",
    id: "msg_test",
    role: "assistant",
    model: data.model,
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const output = {
    id: "msg_test",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "ok", annotations: [] }],
  };
  const response = {
    id: "resp_test",
    object: "response",
    status: "completed",
    model: data.model,
    created_at: 1,
    output: [output],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  if (!data.stream) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(claude ? message : response));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const events = claude
    ? [
        { type: "message_start", message: { ...message, content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]
    : [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...output, status: "in_progress", content: [] },
        },
        { type: "response.output_text.delta", item_id: "msg_test", output_index: 0, content_index: 0, delta: "ok" },
        { type: "response.output_item.done", output_index: 0, item: output },
        { type: "response.completed", response },
      ];
  for (const e of events) res.write("event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n");
  res.end();
});
async function run(path, args, env) {
  const child = spawn(path, args, { cwd: home, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.resume();
  const timeout = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }, 45000);
  const [rc] = await once(child, "exit");
  clearTimeout(timeout);

  assert.equal(rc, 0);
  assert.ok(stdout.includes("ok"));
}
try {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "https://127.0.0.1:" + server.address().port;
  const p = { type: "anthropic-compatible", name: "fixture", baseUrl: base, models: [{ slug: "custom-probe-model" }] };
  mkdirSync(join(home, ".t3/userdata"), { recursive: true });
  mkdirSync(join(home, ".t3boat"));
  providerFiles(home, ram).apply({
    claudeAgent: { credentials, profile: p, id: "claudefix" },
    codex: { credentials, profile: { ...p, type: "openai-compatible", baseUrl: base + "/v1" }, id: "codexfix" },
  });
  const instances = JSON.parse(readFileSync(join(home, ".t3/userdata/settings.json"))).providerInstances;
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    USER: "agent",
    LANG: "C.UTF-8",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    SSL_CERT_FILE: ca,
    NODE_EXTRA_CA_CERTS: ca,
    CODEX_CA_CERTIFICATE: ca,
    CODEX_DISABLE_TELEMETRY: "1",
  };
  await run(
    instances.claudeAgent.config.binaryPath,
    ["-p", "--model", "custom-probe-model", "--no-session-persistence", "Answer ok"],
    env,
  );
  await run(
    instances.codex.config.binaryPath,
    ["exec", "--ephemeral", "--skip-git-repo-check", "-m", "custom-probe-model", "Answer ok"],
    env,
  );
  assert.ok(requests.some((r) => r.path === "/v1/responses" && r.model === "custom-probe-model"));
  assert.ok(requests.some((r) => r.path === "/v1/messages" && r.model === "custom-probe-model"));
  const hits = [];
  for (const name of readdirSync(home, { recursive: true })) {
    const f = join(home, name);
    let stat;
    try {
      stat = statSync(f);
    } catch {
      continue;
    }
    if (stat.isFile() && stat.size < 32000000) {
      const contents = readFileSync(f);
      if (contents.includes(credentials.apiKey) || contents.includes(credentials.headers["X-Test"])) hits.push(name);
    }
  }
  assert.deepEqual(hits, [], "provider secrets written to persistent home");
  console.log("Both CLIs completed with the custom model and headers. The persistent home passed the credential scan.");
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(home, { force: true, recursive: true });
  rmSync(ram, { force: true, recursive: true });
}

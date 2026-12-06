import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerFiles, testConnection } from "../src-tauri/src/machine/providers.mjs";

const credentials = { apiKey: "test-key-canary", headers: { "X-Org": "test-header-canary" } };
const profile = {
  name: "gateway",
  type: "openai-compatible",
  baseUrl: "https://gateway.example/v1",
  models: [{ slug: "remote", name: "Remote" }],
};
test(
  "apply, update, cold boot and removal preserve local settings and isolate secrets",
  { skip: process.platform !== "linux" },
  () => {
    const home = mkdtempSync(join(tmpdir(), "t3boat-"));
    const ram = mkdtempSync("/dev/shm/t3boat-test-");
    try {
      mkdirSync(join(home, ".t3boat"));
      mkdirSync(join(home, ".t3/userdata"), { recursive: true });
      const settings = join(home, ".t3/userdata/settings.json");
      writeFileSync(
        settings,
        JSON.stringify({ providerInstances: { codex: { driver: "codex", config: { customModels: ["local"] } } } }),
      );
      const files = providerFiles(home, ram);
      const entries = {
        codex: { id: "a", profile, credentials },
        claudeAgent: { id: "b", profile: { ...profile, type: "anthropic-compatible" }, credentials },
      };
      files.apply(entries);
      files.apply(entries);
      assert.deepEqual(files.status(), { codex: "a", claudeAgent: "b" });
      const config = JSON.parse(readFileSync(settings)).providerInstances;
      assert.deepEqual(config.codex.config.customModels, ["local", { slug: "remote", name: "Remote" }]);
      assert.equal(config.claudeAgent.environment[0].value, profile.baseUrl);
      const toml = readFileSync(join(home, ".t3boat/providers/a/codex-home/config.toml"), "utf8");
      assert.match(toml, /shell_snapshot = false/);
      assert.match(toml, /shell_snapshot_v2 = false/);
      assert.match(toml, /exclude = \["T3BOAT_\*"\]/);
      assert.match(toml, /wire_api = "responses"/);
      assert.match(toml, /"X-Org" = "T3BOAT_HEADER_0"/);
      for (const name of readdirSync(home, { recursive: true })) {
        const f = join(home, name);
        if (statSync(f).isFile()) assert.doesNotMatch(readFileSync(f, "utf8"), /test-(key|header)-canary/);
      }
      for (const driver of Object.keys(entries)) {
        const f = join(ram, "t3boat-providers", entries[driver].id);
        assert.equal(statSync(f).mode & 0o777, 0o600);
        assert.match(readFileSync(f, "utf8"), /test-key-canary/);
        rmSync(f);
      }
      assert.deepEqual(files.status(), { codex: "", claudeAgent: "" });
      files.apply(entries);
      files.apply({});
      assert.deepEqual(files.status(), {});
      assert.deepEqual(JSON.parse(readFileSync(settings)).providerInstances.codex.config.customModels, ["local"]);
      assert.throws(() => providerFiles(home, home).apply(entries), /tmpfs/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ram, { recursive: true, force: true });
    }
  },
);

test("checks the harness protocol, token budget and redaction", async () => {
  for (const claude of [true, false]) {
    const p = { ...profile, type: claude ? "anthropic-compatible" : "openai-compatible" };
    const probe = await testConnection({ profile: p, credentials }, async (url, opts) => {
      assert.ok(url.endsWith(claude ? "/v1/messages" : "/responses"));
      assert.equal(opts.redirect, "error");
      assert.equal(opts.headers.authorization, "Bearer " + credentials.apiKey);
      assert.equal(JSON.parse(opts.body)[claude ? "max_tokens" : "max_output_tokens"], 1);
      return Response.json(claude ? { type: "message", content: [] } : { object: "response", status: "completed" });
    });
    assert.equal(probe.status, 200);
    assert.ok(probe.latencyMs >= 0);
  }
  const refused = await testConnection(
    { profile, credentials },
    async () => new Response(credentials.apiKey, { status: 401 }),
  );
  assert.equal(refused.status, 401);
  assert.ok(!JSON.stringify(refused).includes(credentials.apiKey));
});

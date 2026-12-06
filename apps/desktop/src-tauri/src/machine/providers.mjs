// Executed on the sandbox by its authenticated watchdog.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const drivers = ["claudeAgent", "codex"];
const read = (path, fallback) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
function atomic(path, data, mode = 0o600) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, data, { flag: "wx", mode });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function providerFiles(home, runtime) {
  const dir = join(home, ".t3boat");
  const settingsPath = join(home, ".t3", "userdata", "settings.json");
  const journal = join(dir, "provider-routes.json");
  const volatile = join(runtime, "t3boat-providers");
  const codexHome = join(dir, "codex-home");
  const wrapper = (driver) => join(dir, "provider-" + driver);
  function status() {
    return Object.fromEntries(Object.entries(read(journal, {})).map(([driver, r]) =>
      [driver, existsSync(join(volatile, driver)) ? r.id : ""]));
  }
  function apply(entries) {
    if (statfsSync(runtime).type !== 0x01021994) throw Error("Provider runtime must be tmpfs");
    mkdirSync(volatile, { recursive: true, mode: 0o700 });
    const previous = read(journal, {});
    const settings = read(settingsPath, {});
    const instances = settings.providerInstances ??= {};
    const next = {};
    for (const driver of drivers) {
      const item = entries[driver];
      const old = previous[driver];
      if (!item && !old) continue;
      const instance = instances[driver] ??= { driver };
      const config = instance.config ??= {};
      const file = join(volatile, driver);
      const executable = driver === "codex" ? "codex" : "claude";
      const path = config.binaryPath;
      if (item && path && ![wrapper(driver), executable, ...(driver === "claudeAgent" ? [join(dir, "claude")] : [])].includes(path))
        throw Error("Instance has a custom binary path");
      // Only undo values we installed. Users can add other models or settings meanwhile.
      const models = (config.customModels ?? []).filter(m => !old?.models.some(a => JSON.stringify(a) === JSON.stringify(m)));
      const env = (instance.environment ?? []).filter(v => !(old?.endpoint && v.name === "ANTHROPIC_BASE_URL" && v.value === old.endpoint));
      if (item) {
        const { profile, credentials, id } = item;
        const claude = driver === "claudeAgent";
        if (claude && env.some(v => v.name === "ANTHROPIC_BASE_URL")) throw Error("Instance already specifies an endpoint");
        const custom = profile.models.filter(m => !models.some(v => (v.slug ?? v) === m.slug))
          .map(m => m.name ? { slug: m.slug, name: m.name } : m.slug);
        const vars = {};
        const headers = Object.entries(credentials.headers);
        if (claude) {
          vars.ANTHROPIC_BASE_URL = profile.baseUrl;
          vars.ANTHROPIC_AUTH_TOKEN = credentials.apiKey;
          vars.ANTHROPIC_CUSTOM_HEADERS = headers.map(([k,v]) => k + ": " + v).join("\n");
          env.push({ name: "ANTHROPIC_BASE_URL", value: profile.baseUrl, sensitive: false });
        } else {
          vars.CODEX_HOME = codexHome;
          vars.T3BOAT_PROVIDER_KEY = credentials.apiKey;
          const toml = ['model_provider = "t3boat"', ...(profile.models[0] ? ["model = " + JSON.stringify(profile.models[0].slug)] : []),
            "[model_providers.t3boat]", 'name = "t3boat"', "base_url = " + JSON.stringify(profile.baseUrl),
            'env_key = "T3BOAT_PROVIDER_KEY"', 'wire_api = "responses"', "requires_openai_auth = false",
            "[model_providers.t3boat.env_http_headers]"];
          headers.forEach(([k,v], index) => {
            const variable = "T3BOAT_HEADER_" + index;
            vars[variable] = v;
            toml.push(JSON.stringify(k) + " = " + JSON.stringify(variable));
          });
          mkdirSync(codexHome, { recursive: true, mode: 0o700 });
          atomic(join(codexHome, "config.toml"), toml.join("\n") + "\n");
        }
        // A launcher with no volatile file must fail closed after a cold boot.
        atomic(file, Object.entries(vars).map(([k,v]) => k + "=" + v + "\0").join(""));
        const launcher = ["#!/usr/bin/env bash", "set -eu", "ulimit -c 0",
          ...(claude ? ["unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN"] : []),
          'while IFS= read -r -d "" pair; do export "$pair"; done < "/run/user/$(id -u)/t3boat-providers/' + driver + '"',
          'exec ' + executable + ' "$@"', ""];
        atomic(wrapper(driver), launcher.join("\n"), 0o700);
        config.binaryPath = wrapper(driver);
        config.customModels = [...models, ...custom];
        next[driver] = { id, models: custom, endpoint: claude ? profile.baseUrl : null,
          priorBinary: old ? old.priorBinary : (path ?? null) };
      } else {
        rmSync(file, { force: true });
        if (config.binaryPath === wrapper(driver)) {
          if (old.priorBinary) config.binaryPath = old.priorBinary;
          else delete config.binaryPath;
        }
        config.customModels = models;
      }
      instance.environment = env;
    }
    atomic(settingsPath, JSON.stringify(settings, null, 2));
    atomic(journal, JSON.stringify(next));
  }
  return { status, apply };
}

export async function testConnection({profile, credentials, model}, request = fetch) {
  const start = performance.now();
  const claude = profile.type === "anthropic-compatible";
  const headers = { ...credentials.headers, "content-type": "application/json", authorization: "Bearer " + credentials.apiKey };
  if (claude) headers["anthropic-version"] = "2023-06-01";
  const id = model || profile.models[0]?.slug;
  if (!id) return { error: "Choose a model for the one-token test" };
  const payload = claude ? { model: id, max_tokens: 1, messages: [{role:"user", content:"Hi"}] } :
    { model: id, max_output_tokens: 1, input: "Hi" };
  try {
    const response = await request(profile.baseUrl.replace(/\/+$/, "") + (claude ? "/v1/messages" : "/responses"),
      {method:"POST", redirect:"error", headers, body:JSON.stringify(payload), signal:AbortSignal.timeout(20000)});
    const latencyMs = () => Math.round(performance.now() - start);
    if (!response.ok) {
      await response.body?.cancel();
      return { latencyMs:latencyMs(), status:response.status, error:"Gateway rejected the completion" };
    }
    const body = await response.json();
    const valid = claude ? body.type === "message" && Array.isArray(body.content) :
      body.object === "response" && ["completed", "incomplete"].includes(body.status);
    return valid ? {latencyMs:latencyMs(), status:response.status} :
      {latencyMs:latencyMs(), error:"Unexpected completion format"};
  } catch (e) {
    return {latencyMs:Math.round(performance.now()-start), error:e.name === "TimeoutError" ? "Endpoint timed out" : "Endpoint unavailable or invalid response"};
  }
}

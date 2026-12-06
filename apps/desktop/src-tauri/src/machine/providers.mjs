// Executed on the sandbox by its authenticated watchdog.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

const drivers = ["claudeAgent", "codex"];
const read = (path, fallback) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback);
function atomic(path, data, mode = 0o600) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, data, { flag: "wx", mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function providerFiles(home, runtime) {
  const dir = join(home, ".t3boat");
  const settingsPath = join(home, ".t3", "userdata", "settings.json");
  const root = join(dir, "providers");
  const volatile = join(runtime, "t3boat-providers");
  const safeId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id);
  const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'";
  const slug = (model) => (typeof model === "string" ? model : model.slug);
  function installed(instance, driver) {
    const path = instance?.config?.binaryPath ?? "";
    const id = basename(dirname(path));
    return safeId(id) && path === join(root, id, driver) ? id : null;
  }
  function status() {
    const instances = read(settingsPath, {}).providerInstances;
    const result = {};
    for (const driver of drivers) {
      const id = installed(instances?.[driver], driver);
      if (id) result[driver] = existsSync(join(volatile, id)) ? id : "";
    }
    return result;
  }
  function apply(entries) {
    if (statfsSync(runtime).type !== 0x01021994) throw Error("Provider runtime must be tmpfs");
    mkdirSync(volatile, { recursive: true, mode: 0o700 });
    if (statfsSync(volatile).type !== 0x01021994) throw Error("Credential directory must be tmpfs");

    const settings = read(settingsPath, {});
    const instances = (settings.providerInstances ??= {});
    const active = new Set();
    const cleanup = () => {
      for (const file of readdirSync(volatile)) if (!active.has(file)) rmSync(join(volatile, file), { force: true });
    };
    // Each route owns a launcher, config, and volatile credential under its own ID. Stage
    // everything first. A single rename of settings switches both drivers to the new routes.
    try {
      for (const driver of drivers) {
        const item = entries[driver];
        const oldId = installed(instances[driver], driver);
        if (!item && !oldId) continue;
        const instance = (instances[driver] ??= { driver });
        const config = (instance.config ??= {});
        const old = oldId ? read(join(root, oldId, "managed.json"), null) : null;
        if (oldId && !old) throw Error("Missing original instance settings");
        const claude = driver === "claudeAgent";
        const executable = claude ? "claude" : "codex";
        if (old) {
          for (const [field, value] of Object.entries(old.original)) {
            if (value === null) delete config[field];
            else config[field] = value;
          }
          config.customModels = (config.customModels ?? []).filter((m) => !old.models.includes(slug(m)));
          if (claude)
            instance.environment = (instance.environment ?? []).filter(
              (v) => !(v.name === "ANTHROPIC_BASE_URL" && v.value === old.endpoint),
            );
        }
        if (!item) continue;
        const { profile, credentials, id } = item;
        if (!safeId(id)) throw Error("Invalid profile identifier");
        if (config.binaryPath && ![executable, ...(claude ? [join(dir, "claude")] : [])].includes(config.binaryPath))
          throw Error("Instance already has a custom binary path");
        const original = Object.fromEntries(
          (claude ? ["binaryPath"] : ["binaryPath", "homePath", "shadowHomePath", "setupMode"]).map((field) => [
            field,
            config[field] ?? null,
          ]),
        );
        const models = config.customModels ?? [];
        const custom = profile.models
          .filter((m) => !models.some((v) => slug(v) === m.slug))
          .map((m) => (m.name ? { slug: m.slug, name: m.name } : m.slug));
        const route = join(root, id);
        mkdirSync(route, { recursive: true, mode: 0o700 });
        const vars = {};
        const headers = Object.entries(credentials.headers);
        if (claude) {
          const env = instance.environment ?? [];
          if (env.some((v) => v.name === "ANTHROPIC_BASE_URL")) throw Error("Instance already specifies an endpoint");
          vars.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
          vars.ANTHROPIC_BASE_URL = profile.baseUrl;
          vars.ANTHROPIC_AUTH_TOKEN = credentials.apiKey;
          vars.ANTHROPIC_CUSTOM_HEADERS = headers.map(([k, v]) => k + ": " + v).join("\n");
          if (profile.models[0]) vars.ANTHROPIC_MODEL = profile.models[0].slug;
          instance.environment = [...env, { name: "ANTHROPIC_BASE_URL", value: profile.baseUrl, sensitive: false }];
        } else {
          config.setupMode = "existing";
          config.homePath = join(route, "codex-home");
          config.shadowHomePath = "";
          vars.CODEX_HOME = config.homePath;
          vars.T3BOAT_PROVIDER_KEY = credentials.apiKey;
          const toml = [
            'model_provider = "t3boat"',
            ...(profile.models[0] ? ["model = " + JSON.stringify(profile.models[0].slug)] : []),
            // Codex's shell snapshot captures exported variables before command filtering.
            "[features]",
            "shell_snapshot = false",
            "shell_snapshot_v2 = false",
            "[shell_environment_policy]",
            'exclude = ["T3BOAT_*"]',
            "[model_providers.t3boat]",
            'name = "t3boat"',
            "base_url = " + JSON.stringify(profile.baseUrl),
            'env_key = "T3BOAT_PROVIDER_KEY"',
            'wire_api = "responses"',
            "requires_openai_auth = false",
            "[model_providers.t3boat.env_http_headers]",
          ];
          headers.forEach(([k, v], index) => {
            const variable = "T3BOAT_HEADER_" + index;
            vars[variable] = v;
            toml.push(JSON.stringify(k) + " = " + JSON.stringify(variable));
          });
          mkdirSync(config.homePath, { recursive: true, mode: 0o700 });
          atomic(join(config.homePath, "config.toml"), toml.join("\n") + "\n");
        }

        const file = join(volatile, id);
        atomic(
          file,
          Object.entries(vars)
            .map(([k, v]) => k + "=" + v + "\0")
            .join(""),
        );
        const launcher = [
          "#!/usr/bin/env bash",
          "set +x",
          "set -eu",
          "ulimit -c 0",
          ...(claude ? ["unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN"] : []),
          'while IFS= read -r -d "" pair; do export "$pair"; done < ' + quote(file),
          "exec " + executable + ' "$@"',
          "",
        ];
        config.binaryPath = join(route, driver);
        atomic(config.binaryPath, launcher.join("\n"), 0o700);
        config.customModels = [...models, ...custom];
        atomic(
          join(route, "managed.json"),
          JSON.stringify({ original, models: custom.map(slug), endpoint: profile.baseUrl }),
        );
        active.add(id);
      }
      atomic(settingsPath, JSON.stringify(settings, null, 2));
    } catch (error) {
      active.clear();
      for (const id of Object.values(status())) if (id) active.add(id);
      throw error;
    } finally {
      cleanup();
    }
  }
  return { status, apply };
}

export async function testConnection({ profile, credentials, model }, request = fetch) {
  const start = performance.now();
  const claude = profile.type === "anthropic-compatible";
  const headers = {
    ...credentials.headers,
    "content-type": "application/json",
    authorization: "Bearer " + credentials.apiKey,
  };
  if (claude) headers["anthropic-version"] = "2023-06-01";
  const id = model || profile.models[0]?.slug;
  if (!id) return { error: "Choose a model for the one-token test" };
  const payload = claude
    ? { model: id, max_tokens: 1, messages: [{ role: "user", content: "Hi" }] }
    : { model: id, max_output_tokens: 1, input: "Hi" };
  try {
    const response = await request(profile.baseUrl.replace(/\/+$/, "") + (claude ? "/v1/messages" : "/responses"), {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    const latencyMs = () => Math.round(performance.now() - start);
    if (!response.ok) {
      await response.body?.cancel();
      return { latencyMs: latencyMs(), status: response.status, error: "Gateway rejected the completion" };
    }
    const body = await response.json();
    const valid = claude
      ? body.type === "message" && Array.isArray(body.content)
      : body.object === "response" && ["completed", "incomplete"].includes(body.status);
    return valid
      ? { latencyMs: latencyMs(), status: response.status }
      : { latencyMs: latencyMs(), error: "Unexpected completion format" };
  } catch (e) {
    return {
      latencyMs: Math.round(performance.now() - start),
      error: e.name === "TimeoutError" ? "Endpoint timed out" : "Endpoint unavailable or invalid response",
    };
  }
}

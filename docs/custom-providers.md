# Custom provider profiles

A profile selects one machine-side harness. Anthropic-compatible profiles use Claude Code's Messages API and OpenAI-compatible profiles use Codex's Responses API. Supply the Anthropic gateway root or the OpenAI API root including its version prefix (usually /v1). Model IDs are the identifiers the gateway accepts. Optional names affect presentation in T3, including the catalog a linked environment advertises for delegate_task.

## Storage and scope

The desktop owns the desired configuration. A private metadata file stores profile names, HTTPS endpoints, model IDs and display names, plus assignments by harness and stable machine ID. The global assignment covers future machines. A machine-specific assignment can override it. Applying to all replaces earlier overrides for that harness. Per-profile secret material (API key and extra header values) belongs in the OS credential store. Creating a profile requires a working keychain. An agent supplying a key through MCP may retain its own tool input in chat history. Use the tray for secret entry when that matters.

The desktop sends secrets in the body of an authenticated HTTPS request to the machine watchdog. The watchdog verifies that the runtime directory is tmpfs, writes owner-only files atomically and passes credentials to each CLI through its environment. Keys never belong in provisioning scripts, Boat job arguments, diagnostic messages, T3 settings or Codex TOML. After a cold boot the desktop reconciles desired profiles before releasing queued work. A machine that starts independently needs the desktop online to replenish tmpfs. Long-running CLI processes can retain the credentials they started with.

## Harnesses and authentication

- Claude Code honors ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN (Bearer) and ANTHROPIC_CUSTOM_HEADERS. The default Claude instance starts through a launcher that loads these at exec time. T3 probes the configured binary and reads the instance endpoint when classifying a custom account. Only the endpoint should be visible in T3's environment settings. Existing Boat credential routing resumes when the profile is removed.
- Codex reads a dedicated machine-side config.toml with model_provider and a model_providers entry. The entry sets base_url, wire_api = "responses", requires_openai_auth = false and env_key. Extra headers use env_http_headers. The managed config disables Codex's shell snapshot features because a real CLI completion otherwise persisted exported variables in shell_snapshots. Shell subprocesses also exclude T3BOAT_* variables. T3's Codex probe calls account/read. A null account with requiresOpenaiAuth=false is ready and can have unknown authentication status. The tray can identify a configured harness from the watchdog's acknowledgment. This does not establish gateway acceptance of the key; Test connection checks that separately.
- T3's Antigravity driver offers Google sign-in, Gemini API key and Google Cloud modes. I found no setting to route the ACP harness to an arbitrary Anthropic Messages or OpenAI Responses endpoint. Antigravity keeps its T3 sign-in flow.
- T3's per-instance config.customModels is shared with the picker and linked tools. Preserve existing custom models while the profile is active. Only the affected default instance's settings change.

The connection test runs on the selected machine, sends a minimal completion with one output token requested, and reports elapsed time and a bounded error category or HTTP status. It discards remote error bodies. A gateway can reject an output limit of one; report that response.

## Corrections to the initial notes

Only Claude and Codex have a forwarded CLI sign-in in t3boat. The existing Claude launcher consults a clean login shell, respects an instance's explicit credential environment and uses an unlinked runtime file. The watchdog selects it conditionally. This revision of t3boat has no Boat credential launcher for Codex. T3 itself also offers a managed token-sharing mode. An applied Codex profile selects the existing-CLI setup mode and an isolated home directory, restoring the earlier mode on removal. The watchdog's three minutes measure inactivity. CPU, pending work, keep-awake, user activity, and the drain/snapshot protocol also affect when Boat stops the machine.

## Source references

- [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)
- [Codex config schema](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json)
- [T3 provider probes and drivers](https://github.com/pingdotgg/t3code/tree/3001ddd865a1dee345878bf370acd51d81b39278/apps/server/src/provider)
- [T3 instance settings](https://github.com/pingdotgg/t3code/blob/3001ddd865a1dee345878bf370acd51d81b39278/packages/contracts/src/settings.ts)

## Repeating the local checks

Run `node --test apps/desktop/tests/providers.test.mjs` for route generation, cold boot, removal, probe formats and redaction. On Linux with OpenSSL, Claude Code and Codex on PATH, `node apps/desktop/tests/provider-cli-smoke.mjs` runs both installed CLIs against a disposable loopback TLS gateway and scans their isolated home for the fixture credentials. Neither command needs a Boat account. In `apps/desktop/src-tauri`, `cargo test --lib native_keychain_round_trip -- --ignored` exercises an unlocked native credential store with a disposable entry.

import { useEffect, useState } from "react";
import { call, errorText } from "../api";
import type { MachineView, Profile, ProviderCatalog } from "../types";

export function ProviderSettings({ machines }: { machines: MachineView[] }) {
  const [catalog, setCatalog] = useState<ProviderCatalog | null>(null);
  const [id, setId] = useState("");
  const [machine, setMachine] = useState("");
  const [model, setModel] = useState("");
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    call("list_providers", undefined).then(setCatalog, (e) => setMessage(errorText(e)));
  }, []);
  const profiles = Object.entries(catalog?.profiles ?? {});
  const selected = id && catalog?.profiles[id] ? id : profiles[0]?.[0];
  const active = selected && catalog?.profiles[selected];
  const assigned = active && (catalog?.machines[machine]?.[active.type] ?? catalog?.global[active.type]);
  async function run(action: () => Promise<string>) {
    setBusy(true);
    setMessage("");
    try {
      setMessage(await action());
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      try {
        setCatalog(await call("list_providers", undefined));
      } catch (e) {
        setMessage(errorText(e));
      }
      setBusy(false);
    }
  }

  return (
    <section className="setting provider-settings">
      <span className="caption">Provider profiles</span>
      {profiles.length > 0 && (
        <>
          <label>
            Profile
            <select
              value={selected}
              onChange={(e) => {
                setId(e.target.value);
                setModel("");
              }}
            >
              {profiles.map(([key, p]) => (
                <option key={key} value={key}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Apply to
            <select value={machine} onChange={(e) => setMachine(e.target.value)}>
              <option value="">All machines, including new ones</option>
              {machines
                .filter((m) => m.id && m.state !== "missing")
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
            </select>
          </label>
          {assigned && <span className="hint">Assigned profile: {catalog?.profiles[assigned]?.name}</span>}
          {machine && (
            <label>
              Test model
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={(active && active.models[0]?.slug) || "Gateway model ID"}
              />
            </label>
          )}
          <div className="mcp-buttons">
            <button
              className="btn btn-sm btn-outline"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await call("apply_provider", { id: selected!, machine: machine || null });
                  return "Applied profile.";
                })
              }
            >
              Apply
            </button>
            <button
              className="btn btn-sm btn-outline"
              disabled={busy || !machine}
              title="Select a machine to test from"
              onClick={() => run(() => call("test_provider", { id: selected!, machine, model: model || null }))}
            >
              Test connection
            </button>
            <button
              className="btn btn-sm btn-quiet"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await call("remove_provider", { id: selected! });
                  return "Removed profile.";
                })
              }
            >
              Remove
            </button>
          </div>
        </>
      )}
      {adding ? (
        <form
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            void run(async () => {
              const data = new FormData(form);
              const value = (key: string) => String(data.get(key) ?? "").trim();
              const models = value("models")
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                  const [slug, ...label] = line.split("|");
                  const name = label.join("|").trim();
                  return name ? { slug: slug.trim(), name } : { slug: slug.trim() };
                });
              const headers: Record<string, string> = Object.create(null);
              for (const line of value("headers").split("\n").filter(Boolean)) {
                const pos = line.indexOf(":");
                if (pos < 1) throw "Enter each header as Name: Value";
                headers[line.slice(0, pos).trim()] = line.slice(pos + 1).trim();
              }
              const profile: Profile = {
                name: value("name"),
                type: value("kind") as Profile["type"],
                baseUrl: value("url"),
                models,
              };
              await call("add_provider", { profile, credentials: { apiKey: value("key"), headers } });
              form.reset();
              setAdding(false);
              return "Saved profile.";
            });
          }}
        >
          <label>
            Name
            <input name="name" required maxLength={80} />
          </label>
          <label>
            Harness
            <select name="kind">
              <option value="anthropic-compatible">Claude · Anthropic Messages</option>
              <option value="openai-compatible">Codex · OpenAI Responses</option>
            </select>
          </label>
          <label>
            HTTPS base URL
            <input type="url" name="url" required />
          </label>
          <label>
            API key
            <input type="password" name="key" required autoComplete="new-password" />
          </label>
          <label>
            Models (one ID or ID | display name per line)
            <textarea name="models" />
          </label>
          <label>
            Extra headers (one Name: Value per line)
            <textarea name="headers" spellCheck={false} />
          </label>
          <div className="mcp-buttons">
            <button className="btn btn-sm btn-outline" disabled={busy}>
              Save profile
            </button>
            <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button className="btn btn-sm btn-outline" disabled={busy} onClick={() => setAdding(true)}>
          Add profile
        </button>
      )}
      {busy && (
        <span role="status" className="hint">
          Working…
        </span>
      )}
      {message && (
        <span role="status" className="hint">
          {message}
        </span>
      )}
    </section>
  );
}

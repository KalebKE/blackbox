"use client";

import { useRef, useState, type FormEvent } from "react";
import type {
  AssessorSettings as Settings,
  AssessorSettingsInput,
} from "@/lib/deliveries/assessor-settings";

const requestHeaders = {
  "x-blackbox-settings": "1",
  "content-type": "application/json",
};
const endpoint = "/api/v1/settings/assessor";
function draft(settings: Settings): AssessorSettingsInput {
  return {
    revision: settings.revision,
    enabled: settings.enabled,
    provider: settings.provider,
    model: settings.model,
    url: settings.url,
    provider_only: settings.provider_only,
    input_per_million: settings.input_per_million,
    output_per_million: settings.output_per_million,
    api_key: "",
  };
}

export function AssessorSettings({
  historyConfiguration,
}: {
  historyConfiguration?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [form, setForm] = useState<AssessorSettingsInput | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [pins, setPins] = useState("");
  const controlled = !!settings?.environment_fields.length;
  const keyState = settings?.providers.find(
    (p) => p.id === form?.provider,
  )?.credential;

  async function load() {
    setLoading(true);
    setError("");
    setSaved(false);
    setForm(null);
    try {
      const response = await fetch(endpoint, {
        headers: requestHeaders,
        cache: "no-store",
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || "Could not load settings.");
      setSettings(result);
      setForm(draft(result));
      setPins(result.provider_only.join(", "));
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Could not load settings.",
      );
    } finally {
      setLoading(false);
    }
  }
  function close() {
    if (saving) return;
    dialog.current?.close();
    setForm(null);
    setError("");
  }
  function edit(changes: Partial<AssessorSettingsInput>) {
    setForm((previous) => (previous ? { ...previous, ...changes } : previous));
    setSaved(false);
  }
  function changeProvider(provider: AssessorSettingsInput["provider"]) {
    if (!settings) return;
    const original = provider === settings.provider;
    setPins(original ? settings.provider_only.join(", ") : "");
    edit({
      provider,
      model: original ? settings.model : "",
      url: original
        ? settings.url
        : settings.providers.find((p) => p.id === provider)!.endpoint,
      api_key: "",
      provider_only: original ? settings.provider_only : [],
      input_per_million: original ? settings.input_per_million : null,
      output_per_million: original ? settings.output_per_million : null,
    });
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: requestHeaders,
        body: JSON.stringify({
          ...form,
          provider_only:
            form.provider === "openrouter"
              ? pins
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [],
        }),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || "Could not save settings.");
      // Keep the visible historical assessor version when a new assessor is configured.
      if (historyConfiguration) {
        const url = new URL(window.location.href);
        if (!url.searchParams.has("configuration")) {
          url.searchParams.set("configuration", historyConfiguration);
          window.history.replaceState(null, "", url);
        }
      }
      setSettings(result);
      setForm(draft(result));
      setPins(result.provider_only.join(", "));
      setSaved(true);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Could not save settings.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="refresh-button assessor-settings-trigger"
        onClick={() => {
          dialog.current?.showModal();
          void load();
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden="true"
        >
          <path d="m9 3-1 3-3 1v4l2 1-2 2v3l3 1 1 3h6l1-3 3-1v-3l-2-2 2-1V7l-3-1-1-3Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
        Settings
      </button>
      <dialog
        ref={dialog}
        className="assessor-dialog"
        aria-labelledby="assessor-title"
        onCancel={(event) => {
          event.preventDefault();
          close();
        }}
        onClick={(event) => {
          if (event.target === dialog.current) {
            const r = dialog.current.getBoundingClientRect();
            if (
              event.clientX < r.left ||
              event.clientX > r.right ||
              event.clientY < r.top ||
              event.clientY > r.bottom
            )
              close();
          }
        }}
      >
        <div className="assessor-dialog-heading">
          <div>
            <h2 id="assessor-title">Work-unit assessor</h2>
            <p>Estimates PR complexity and expert effort.</p>
          </div>
          <button
            type="button"
            aria-label="Close settings"
            disabled={saving}
            onClick={close}
          >
            ×
          </button>
        </div>
        {loading && (
          <p className="settings-message" role="status">
            Loading settings…
          </p>
        )}
        {error && (
          <div className="settings-error" role="alert">
            {error}
            <button type="button" onClick={() => void load()} disabled={saving}>
              Reload settings
            </button>
          </div>
        )}
        {form && settings && (
          <form onSubmit={save}>
            <fieldset disabled={saving}>
              <label className="settings-toggle">
                <input
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(e) => edit({ enabled: e.target.checked })}
                />
                Automatically assess new PRs
              </label>
              <label className="settings-field">
                Provider
                <select
                  value={form.provider}
                  disabled={controlled}
                  onChange={(e) =>
                    changeProvider(
                      e.target.value as AssessorSettingsInput["provider"],
                    )
                  }
                >
                  {settings.providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="settings-field">
                Model
                <input
                  required
                  autoComplete="off"
                  maxLength={250}
                  value={form.model}
                  disabled={controlled}
                  placeholder="Model ID from your provider"
                  onChange={(e) => {
                    const model = e.target.value;
                    setPins(
                      model === settings.model &&
                        form.provider === settings.provider
                        ? settings.provider_only.join(", ")
                        : "",
                    );
                    edit({
                      model,
                      input_per_million:
                        model === settings.model &&
                        form.provider === settings.provider
                          ? settings.input_per_million
                          : null,
                      output_per_million:
                        model === settings.model &&
                        form.provider === settings.provider
                          ? settings.output_per_million
                          : null,
                    });
                  }}
                />
              </label>
              {controlled && (
                <p className="settings-note">
                  Provider settings are controlled by environment overrides.
                </p>
              )}
              <label className="settings-field">
                API key{" "}
                <span
                  className={
                    keyState?.configured ? "key-configured" : "key-missing"
                  }
                >
                  {keyState?.configured
                    ? keyState.source === "environment"
                      ? "From environment"
                      : "Saved"
                    : "Not configured"}
                </span>
                <input
                  type="password"
                  required={
                    form.enabled &&
                    form.provider !== "compatible" &&
                    !keyState?.configured
                  }
                  value={form.api_key ?? ""}
                  autoComplete="new-password"
                  spellCheck={false}
                  disabled={keyState?.locked}
                  placeholder={
                    keyState?.configured
                      ? "Leave blank to keep the current key"
                      : form.provider === "compatible"
                        ? "Optional for local endpoints"
                        : "Enter API key"
                  }
                  onChange={(e) => edit({ api_key: e.target.value })}
                />
              </label>
              <details
                className="assessor-advanced"
                open={form.provider === "compatible" || undefined}
              >
                <summary>Advanced</summary>
                <label className="settings-field">
                  API endpoint
                  <input
                    type="url"
                    required
                    value={form.url}
                    disabled={controlled}
                    placeholder="http://localhost:1234/v1/chat/completions"
                    onChange={(e) => edit({ url: e.target.value })}
                  />
                </label>
                {form.provider === "openrouter" && (
                  <label className="settings-field">
                    OpenRouter providers
                    <input
                      value={pins}
                      placeholder="Any provider"
                      onChange={(e) => {
                        setPins(e.target.value);
                        setSaved(false);
                      }}
                    />
                    <small>
                      Optional, comma-separated. Pins disable fallback.
                    </small>
                  </label>
                )}
                <div className="settings-prices">
                  <label className="settings-field">
                    Input $ / 1M tokens
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={form.input_per_million ?? ""}
                      placeholder="Not set"
                      onChange={(e) =>
                        edit({
                          input_per_million:
                            e.target.value === ""
                              ? null
                              : Number(e.target.value),
                        })
                      }
                    />
                  </label>
                  <label className="settings-field">
                    Output $ / 1M tokens
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={form.output_per_million ?? ""}
                      placeholder="Not set"
                      onChange={(e) =>
                        edit({
                          output_per_million:
                            e.target.value === ""
                              ? null
                              : Number(e.target.value),
                        })
                      }
                    />
                  </label>
                </div>
                <p className="settings-note">
                  Rates are used to budget assessment runs.
                </p>
              </details>
            </fieldset>
            <p className="settings-note settings-scope">
              Applies to future assessments. Existing results keep their
              assessor version.
            </p>
            <div className="settings-actions">
              <span role="status">{saved ? "Settings saved." : ""}</span>
              <button type="button" onClick={close} disabled={saving}>
                Close
              </button>
              <button className="settings-save" type="submit" disabled={saving}>
                {saving ? "Saving…" : "Save settings"}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}

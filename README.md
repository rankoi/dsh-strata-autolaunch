# Strata auto-launch

When a prompt is sent with a Strata model selected, this plugin makes sure the
Strata desktop app is running and that the selected model is loaded, before the
request reaches the model. No more manually launching Strata and waiting for
the model before each session.

## How it works

The plugin listens on the `llm/stream` waterfall and only guards requests whose
provider matches `provider` (your `strata` provider). For each such request it
talks to the Strata app's own host server (the one that also serves the
OpenAI-compatible `/v1` API, default `http://127.0.0.1:47831`):

1. `GET /api/native` — if an instance for the selected model exists and its
   status is `ready`, the request goes through immediately.
2. If the model is not loaded, it asks the app to load it
   (`POST /api/native/operations` with `kind: "load"`) and polls until the
   instance is `ready` (or fails, or `readyTimeoutMs` passes).
3. If the host server is not reachable at all, it starts the Strata app
   (`appPath`), waits for the host to answer, then loads the model as above.
   When `hideWindow` is true (default) it closes the app's main window once it
   appears; with Strata's "minimise to tray" preference on (`tray` in
   `%LOCALAPPDATA%\Strata\shell-prefs.json`) the window hides and Strata keeps
   running in the tray, so a DSH-triggered start does not leave a window open.
   The window may flash briefly during startup.

The host API needs no API key for local scripts, so the plugin works even when
the `/v1` API key lives only in DSH. Model ids are matched trimmed and
case-insensitively against the instance's `model`, `apiModelId` and `aliases`.
Concurrent requests share one launch/load wait.

## Setup

The plugin detects the Strata app automatically (it looks in the usual install
locations for `strata-desktop.exe`), so on most PCs the defaults are enough:

- host server on `http://127.0.0.1:47831` (Strata's default port)
- DSH provider id `strata`
- DSH model ids equal to Strata model ids

If your setup differs, edit the plugin's config in the profile's
`cordis.patch.yml` (Settings → Open configuration file):

```yaml
- id: strata-autolaunch
  name: '@local/strata-autolaunch'
  config:
    provider: strata
    host: http://127.0.0.1:47831
    appPath: D:\Strata\strata-desktop.exe
    models:
      - model: my-dsh-model-id
        strataModel: qwen4-35b-a3b-gsq-rco-q4_k_s
```

## Install on another PC

1. Clone this repository anywhere, e.g.
   `git clone https://github.com/rankoi/dsh-strata-autolaunch`.
2. In DSH, open **Plugins → Add plugin** and pick the cloned `strata-autolaunch`
   folder (or ask your DSH agent: "install the plugin from
   <cloned path>"). The bundle inserts its own config row.
3. Make sure DSH has a `strata` provider whose `baseURL` points at the same
   host as this plugin's `host` (Settings → Models, provider `strata`, API
   `openai-completions`). Model ids should match the Strata model ids, or add
   a `models` mapping as above.
4. Optionally turn on Strata's "minimise to tray" setting so a DSH-triggered
   start hides the window instead of leaving it open.

## Config fields

| Field | Default | Meaning |
|---|---|---|
| `provider` | (required) | DSH provider id to guard, e.g. `strata`. |
| `host` | `http://127.0.0.1:47831` | Strata app host server (same host as the provider's `baseURL`). |
| `appPath` | auto-detected | Strata desktop app executable; searched in the usual install locations when unset. |
| `models` | `[]` | Optional `{model, strataModel}` pairs for ids that differ. |
| `readyTimeoutMs` | `1800000` | Max wait for the model to finish loading (30 min; cold loads can be slow). |
| `pollIntervalMs` | `3000` | Delay between status checks. |
| `hostWaitMs` | `120000` | Max wait for the app's host server to answer after starting it. |
| `hideWindow` | `true` | After launching the app, close its main window so it hides to the tray (needs Strata's `tray` preference). |
| `windowHideWaitMs` | `20000` | Max wait for the window to appear before giving up on hiding it. |

## Limits (v0.3)

- The first request after a cold start blocks for the whole model load; this
  is expected. Later requests are near-instant while the model stays loaded.
- If Strata is serving a *different* model than the one selected, the plugin
  asks the app to load the selected one; whether that succeeds depends on
  Strata (memory fit, and Strata allows one engine operation at a time). It
  does not unload other models by itself.
- If the app's port is taken when it starts, Strata picks another free port
  and the fixed `host` will not match; keep 47831 free or set a fixed port in
  Strata's settings to match `host`.
- The plugin talks to the app's local host API (`/api/native`), which is
  undocumented and may change with Strata updates.

## License

MIT — see [LICENSE](LICENSE). Original work; it contains no Strata code and
only talks to Strata's local HTTP API.

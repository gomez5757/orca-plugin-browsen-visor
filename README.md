# Browsen Live Viewer for Orca

[English](README.md) · [简体中文](README.zh-CN.md)

Companion sidebar panel for the **Browsen** browser extension. Streams live tabs from Chrome, Brave, or other Chromium browsers connected to Browsen right inside Orca, with optional mouse and keyboard control, agent cursor tracking, and an emergency stop command.

> This plugin is a **companion viewer** and does not replace Browsen. You need Browsen's native host and browser extension installed on the same machine.

## Preview

![Browsen Live Viewer for Orca preview](assets/preview.png)

## Features

- Live tab streaming in Orca's right sidebar (zero-copy `ArrayBuffer` frames decoded off the main thread).
- Optional **60 FPS** split-tab view using a local loopback WebSocket (`127.0.0.1`) inside Orca's embedded browser.
- Follow mode (automatically switches to the tab where an agent is working) and manual takeover control (mouse, wheel, keyboard, IME, and paste).
- Emergency stop button and command (`Browsen: Emergency Stop`) to pause agent actions immediately.
- Graceful status screens when Browsen is not installed, the daemon is stopped, no browser is connected, or live viewing is disabled in the extension popup.
- **9 languages**: automatic locale detection with manual override via the `language` setting (`en`, `zh-CN`, `es`, `ja`, `ko`, `pt-BR`, `de`, `fr`, `ru`).

## Requirements

- **Orca** `>= 1.4.300`
- **Browsen** installed locally with its native host and browser extension enabled:
  - **Windows:** `%LOCALAPPDATA%\Browsen\native-host`
  - **macOS / Linux:** `~/.browsen/native-host`
- In the Browsen extension popup, set **Live Viewer** to **Agent tabs only** or **All tabs**.

## Platform support

| Component | Windows | macOS | Linux |
| :--- | :--- | :--- | :--- |
| Native host lookup | `%LOCALAPPDATA%\Browsen\native-host` (falls back to `~/.browsen/native-host`) | `~/.browsen/native-host` | `~/.browsen/native-host` |
| 60 FPS tab launcher (`orca` CLI) | `ORCA_CLI_COMMAND`, `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe`, or `PATH` | `ORCA_CLI_COMMAND`, `/Applications/Orca.app/...`, `~/Applications/Orca.app/...`, or `PATH` | `ORCA_CLI_COMMAND`, `~/.local/bin/orca`, `/usr/local/bin/orca`, or `PATH` |

## Usage

1. Start your browser with the Browsen extension active.
2. Open the **Browser** panel in Orca's sidebar.
3. Use the toolbar to:
   - Pick a connected browser/profile and tab.
   - Toggle **Follow** to track active agent tabs automatically.
   - Click **Control** to send mouse and keyboard input to the tab.
   - Click **60 FPS** to open the same live stream in a split Orca browser tab.
   - Click **Stop** (or run the `Browsen: Emergency Stop` command) to pause agents.

## Install

```sh
orca plugin install https://github.com/gomez5757/orca-plugin-browsen-visor
```

Or validate and run locally:

```sh
orca plugin validate .
orca plugin dev watch .
```

## Capabilities & Commands

- `storage:own` — stores viewer UI preferences (selected browser, follow mode, fit mode, and zoom).
- `settings:own` — reads the plugin's own `language` setting (`auto`, `en`, `zh-CN`, `es`, `ja`, `ko`, `pt-BR`, `de`, `fr`, `ru`).
- Panel: `viewer` (**Browser**)
- Command: `stop` (**Browsen: Emergency Stop**)

## Resumen en español

Visor en directo complementario para la extensión de navegador **Browsen** dentro de la barra lateral de **Orca**. Muestra las pestañas conectadas de Chrome, Brave u otros navegadores compatibles, permite seguir automáticamente al agente, tomar el control con ratón y teclado, abrir la vista a **60 FPS** en una pestaña dividida y pulsar la parada de emergencia. Requiere tener instalado el host nativo de Browsen y su extensión activa (Windows, macOS y Linux). Si Browsen no está instalado o no hay navegadores conectados, el panel muestra un aviso claro sin errores.

## License

MIT © 2026 gomez5757

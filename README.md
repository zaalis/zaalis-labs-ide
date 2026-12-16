# zaalis labs IDE for Windows

Local IDE by zaalis labs, built on a shared Rust agent core, a local Node.js HTTP adapter, and a native Windows application powered by WebView2.

## Install the Windows application

Download and run:

[zaalis-setup.exe](https://github.com/zaalis/zaalis-labs-ide/raw/main/native/installer/zaalis-setup.exe)

The installer adds the application to Windows and creates launch shortcuts.

## Run the development server

Prerequisites: Node.js and Rust 1.90 or later.

```powershell
npm install
cargo build --manifest-path rust/Cargo.toml -p zaalis-agentd
npm start
```

Then open:

```text
http://localhost:3000
```

This mode opens the local web interface for development; it does not launch the native Windows desktop application.

## Command isolation on Windows

Commands run by agents use a reduced environment and process-tree cleanup. Set `ZAALIS_SANDBOX_MODE=strict` to require native filesystem and network isolation: startup fails when the required strict-isolation mechanism is unavailable.

On Windows, the application attempts to use AppContainer or Windows Sandbox. When neither mechanism is available, it retains standard Job Object containment and does not claim strict isolation.

## Opale (notes application)

Opale is a separate project: a standalone Markdown notes application (a vault is a folder of `.md` files linked with `[[…]]`). It does not live in this repository; by default its folder is `opale` on the Desktop.

The two are linked by default. When Opale is present on the PC and running, the agent can read, write and reorganise the open vault through Opale's local MCP endpoint, with nothing to configure. **Settings → MCP → Opale** shows the state, starts Opale, or switches the link off. The IDE side of the link is `src/integrations/opale-connector.js`.

## Personal MCP servers

**Settings → MCP → Personal MCP servers** connects your own MCP servers, with the two transports Claude Desktop and Codex use:

- **a local program (stdio)** — a command, its arguments and optional environment variables, started by the IDE (`npx …`, `uvx …`, or a full path);
- **a Streamable HTTP URL** — HTTPS, or plain HTTP on loopback, with an optional bearer token.

A Claude/Codex-style JSON file (`mcpServers`) can be imported, and **Test connection** shows what a server answers before it is saved. Tokens and environment values are encrypted at rest and never sent back to the interface. The agent learns about each enabled server through a Skill generated from the server's own tool list; `allow` / `deny` restrict which tools it may call.

The code is in `src/agent/mcp-registry.js` (validation, both transports), `src/agent/rust-agent-bridge.js` (configuration handed to the Rust core) and `rust/crates/zaalis-extensions/src/mcp.rs` (the runtime client).

## Skills and reverse engineering

**Settings → Skills** lists the built-in workflow, personal imports and the active
project's `.zaalis/skills/<name>/SKILL.md` files. Import a Markdown file with
`name` and `description` in its YAML front matter (up to 256 KiB). Instructions
are previewed as text. Skills can be disabled per account; changes apply on the
next agent turn. Project skills override personal skills with the same name,
except for the reserved built-in `revers` workflow. Supporting scripts are not
installed or executed by importing a Markdown file.

- `/skills` opens the manager.
- `/skill <name> <request>` explicitly loads an enabled skill for a new workflow.
- `/revers [target or objective]` analyzes the active project with read-only
  permissions, gathering architecture, dependencies and evidence.
- `/revers --dynamic <authorized test>` also allows guarded execution with the
  selected permission mode. Persistent applications use the existing `process`
  tool (start, poll, kill); the workflow must stop its own test processes.

Reverse engineering support depends on available source, formats and tools. It
does not reconstruct the exact original source of every compiled application.

**Settings → Keys and subscriptions → OpenAI cybersecurity access** selects
Standard, Daybreak Blue or Daybreak Red for OpenAI Responses requests. OpenAI
checks the model and the account/project's approved access; a refused request is
never silently downgraded. Other compatible providers keep their own protocols.

New ChatGPT connections use the official browser/PKCE Sign in with ChatGPT flow
and the public Responses endpoint. Existing Codex device sessions remain usable
for standard requests; reconnect to request Daybreak through the public flow.
OAuth identity signatures, issuer, audience, nonce and granted plan-use scopes
are checked before saving the encrypted session. Actual plan and Daybreak access
remain subject to OpenAI eligibility and approval.

## Blender

**Settings → MCP → Blender** links the agent to Blender, with nothing to install outside the IDE:

- the IDE detects Blender (5.1 or newer) and the state of Blender Lab's official **MCP** add-on;
- **Installer** opens a window that checks the version, asks for Blender to be closed, lists what will change in Blender (the add-on shipped in `native/blender`, its automatic start, and Blender's "Allow Online Access" setting, which the add-on requires) and asks for consent. Nothing is changed in Blender without it;
- the MCP server is the IDE itself (`src/integrations/blender-connector.js`, tools in `src/integrations/blender-tools.js`): the agent's `mcp` calls to server `blender` are turned into the add-on's socket protocol (port 9876).

The 18 tools:

| Area | Tools |
| --- | --- |
| Scene | `scene_summary`, `list_objects`, `object_details`, `node_tree` |
| Seeing | `screenshot` (3D viewport or the whole Blender window), `render` (viewport, optionally from the scene camera, or the scene's render engine) — returned as images the model looks at |
| File | `file_info`, `missing_files`, `linked_libraries`, `datablocks`, `inspect_blend_file` (another `.blend`, read by a windowless Blender without opening it) |
| Python API | `api_search`, `api_docs` (from Blender's own introspection, so always matching the installed version) |
| Interface | `focus_object`, `switch_workspace`, `show_properties` |
| Acting | `execute_python`, `undo` — each `execute_python` call is one step of Blender's undo history |

Once linked, the agent can run Python in Blender without a confirmation prompt, like any MCP call. The add-on itself is GPL-3.0-or-later and redistributed unmodified (see `native/blender/README.md`).

## Images for the model

Tool results can carry pictures, which the Rust core sends to the model as images (never as text): desktop captures, Blender screenshots and renders, any MCP server's `image` content, image files read with `read` (PNG, JPEG, GIF, WebP) and the integrated browser's `screenshot`. Up to 4 images per call and 8 per round reach the model, in one message labelled with the tools they come from. A model without vision is told the image was not sent and works from the text of the result.

## Desktop control

With desktop control enabled, the agent drives Windows through the `computer` tool (`src/runtime/windows-computer.js` for the Windows side, `src/runtime/automation-manager.js` for sessions and safety):

- **inspect** returns a capture, the active window's controls from UI Automation (role, label, value, frame and center) and the text read by Windows' own OCR, all in the pixels of the image the model receives; after an action it says whether the screen actually changed (visual signature plus text and controls);
- gestures: click (left, right, middle, with modifiers), double click, drag, scroll at a point (both directions), Unicode typing that leaves the clipboard alone, key chords with repeat, wait;
- `activate_app` takes a full `.exe` path or the name shown in the Start menu, and brings an already open window to the front instead of starting a second copy; `display_index` picks a screen;
- the agent never types into a password field (UI Automation and the Win32 `ES_PASSWORD` style) nor a card number, whatever the mode;
- in the Supervised and Semi-auto modes, a click or Enter on a button whose label means deleting, sending or paying, and typing that looks like a secret, stop until the user agrees. In **Auto** and **Bypass** the user hands over the PC and these confirmations are skipped by default; **Settings → Default models → Confirm sensitive actions anyway** keeps them in those modes too;
- **Stop the work** (the bar shown while the agent drives the PC, or the IDE) ends the whole agent turn: the gesture in progress, its waits, sub-agents and the background processes the turn started. Keys or buttons it held down are released;
- a message typed while the agent works waits in the queue; **Send now** gives it to the running turn instead: the agent reads it after the tools in progress, before its next step, without restarting the task. It also cuts the model's answer in progress and the desktop gesture or wait under way (held keys are released). Messages with attachments wait for the end of the task;
- taking over: on Windows, moving the real mouse (or clicking, or the wheel) pauses the agent's desktop work at once (the gesture in progress is cut, held keys released) and the bar shows **Resume**; pressing Escape twice stops the work. The agent's own input is told apart by Windows' injection flags, so it never pauses itself. A new instruction sent from the IDE also hands the desktop back;
- native desktop engine: on Windows the `computer` tool runs on `zaalis-computerd`, a resident Rust process (Win32 input, UI Automation, Windows OCR, per-monitor DPI, several screens) that answers like the former PowerShell bridge, without starting PowerShell for each action (`cursor_position` well under 1 ms instead of ~0.43 s, `inspect` ~0.2 s instead of ~1.2 s). PowerShell stays the fallback: application launch, clipboard and menus still go through it, it takes over after repeated crashes, and **Settings › Use the legacy PowerShell engine** (or `ZAALIS_COMPUTER_ENGINE=powershell`) goes back to it entirely;
- pointing things out: the `computer` tool's `annotate` action draws circles, boxes, arrows and short labels over the user's screen for a few seconds (Windows), in the coordinates of the last image. The marks let clicks through and never show in the model's captures (the activity halo and its bar no longer do either). Clicking the PC-control button a second time switches to **show me** mode: the AI looks, points and explains, and every gesture is refused so the user makes them;
- live voice: the **live voice** button of the chat lets you talk to the AI while it works, entirely on this PC. « stop », « pause », « continue », « annule » act at once (Windows' own command recognizer, about half a second after the word); any other sentence is transcribed by whisper.cpp and joins the running task as an instruction, or becomes a new message. Answers are read by a Windows voice and cut as soon as you speak; echo cancellation and an echo check keep the AI's own voice from triggering anything. Push-to-talk (the Talk button or F9) by default, open microphone as an option, a visible microphone indicator, no audio kept;
- on Windows, a gesture's answer waits (at most 1.5 s) until the active window is calm and carries its new state, listing only what changed when the window and its framing are the same: the model needs no extra turn to check a click. `wait_for` waits for a text or a control (or, with `gone`, for it to disappear) instead of a fixed delay;
- Windows refusing simulated input (a window run as administrator, the secure desktop) is reported as a failure, never as a done action; inside a `batch`, the gestures stop if the active window changes to an unrelated application that no step of the batch explains;
- MCP servers and Skills stay available in this mode, so Blender is driven through its MCP server rather than with the mouse.

## Voice dictation

The microphone button records in the interface and the local server transcribes (`POST /api/stt`, `src/runtime/voice-stt.js`). Everything stays on the PC:

- **whisper.cpp** is the engine. Its Windows binaries are in `native/whisper` (see the README there for their origin and checksums) and are installed to `{app}\whisper`. The model, `ggml-small-q5_1.bin` (181 MB), is downloaded once into `%LOCALAPPDATA%\zaalis\server-data\voice` from the official `ggerganov/whisper.cpp` repository and checked against its sha256.
- **Windows' own recognizer** stands in while the model is downloading, or if the engine cannot run. It is far less accurate and needs the language installed in Windows.

The same endpoint serves the integrated browser's voice search.

## Rebuild the Windows application

Prerequisites:

- Node.js
- Rust 1.90 or later
- Visual Studio with the **Desktop development with C++** workload
- Inno Setup 6

In PowerShell, run:

```powershell
npm run build:rust
cmd /c native\build_server.bat
cmd /c native\build_cli.bat
cmd /c native\build_shell.bat
cmd /c native\build_installer.bat
```

The generated installer is located at:

```text
native\installer\zaalis-setup.exe
```

## License and copyright

Copyright © 2026 Bryan Boquel / zaalis. All rights reserved.

zaalis Labs IDE is owned by Bryan Boquel / zaalis. Usage, modification, contribution, redistribution, commercial use, and branding rights are governed by the [LICENSE](LICENSE) and [NOTICE](NOTICE) files included in this repository.

Accessing, cloning, using, modifying, or contributing to this repository does not transfer any ownership rights.

## Source layout and platforms

See [Source layout](docs/source-layout.md) for the JavaScript modules and entrypoints. Shared sources and the Windows, Linux, and macOS adapters are on `main`.

- Windows: the native C++/WebView2 build is described in [native/README.md](native/README.md).
- Linux: run `npm run build:linux` on Linux; see [README_LINUX.md](README_LINUX.md).
- macOS: run `npm run build:macos` on a Mac; see [README_MACOS.md](README_MACOS.md). The macOS workflow builds from `main`.

Installers are generated distribution artifacts ignored by Git. Native builds require the corresponding host system and toolchain.

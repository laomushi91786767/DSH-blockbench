# Blockbench Control (DeepSeek Harness plugin)

> 一个用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 Blockbench 控制插件
> A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that controls Blockbench

Control the [Blockbench](https://www.blockbench.net/) desktop model editor from DeepSeek Harness.
The plugin runs inside the Harness host, starts Blockbench with its Chrome DevTools port enabled and
drives the renderer directly — no Blockbench-side plugin, no screen clicking.

![A lantern model created, imported and exported by the plugin inside Blockbench 5.2.4](docs/preview.png)

Supported and verified against **Blockbench 5.2.4** and **Blockbench 4.4.2**. Blockbench 5 keeps the
scripting API used here (`newProject`, `Cube`, `Texture`, `Codecs`, `BarItems`); the plugin also handles
the 5.x start screen (no project open yet) and the fact that the global `Undo` object only exists once
a project is open.

## Installation

Requirements: Windows, a DeepSeek Harness Desktop profile, and Blockbench 4.4+ installed
(verified with 4.4.2 and 5.2.4; portable installs such as `D:\blockbench` are detected too).

This repository **is** the bundle package: `package.json`, `cordis.patch.yml`, `index.js`, `lib/`,
`locale/` and `icon.svg` live at the repository root.

1. Clone or download this repository into a local directory.
2. In DeepSeek Harness open **Plugins → Add plugin** and choose that directory
   (or install it from the plugin manager with the absolute directory path).
3. Enable the **Blockbench Control** / **Blockbench 控制器** row. The agent gains the
   `blockbench_*` tools; no restart of Blockbench or of DSH is needed after the bundle is active.
4. Ask for something like: `用 Blockbench 做一个灯笼模型，导出 Java 方块 JSON 并截图`
   (the agent calls `blockbench_launch` first, then the other tools).

## Tools

| Tool | What it does |
| --- | --- |
| `blockbench_launch` | Launch Blockbench (detached, with `--remote-debugging-port`) or attach to a running controlled instance. |
| `blockbench_status` | Connection, app version, project format/name/resolution/saved, outliner elements, groups, textures, open dialogs. |
| `blockbench_eval` | Run arbitrary JavaScript inside Blockbench (`Project`, `Outliner`, `Cube`, `Texture`, `Codecs`, `BarItems`, `newProject`, ...). |
| `blockbench_new_project` | Start a project in a Blockbench format (`java_block`, `bedrock`, `free`, ...), set name and texture resolution. |
| `blockbench_add_cube` | Add a cube with from/to/origin/rotation, color, group and face texture. |
| `blockbench_edit_element` | Rename, move/resize, rotate, inflate, hide or re-texture an element. |
| `blockbench_delete_element` | Delete elements by name or uuid. |
| `blockbench_texture` | List, create (image file / data URL / solid color), apply and delete textures. |
| `blockbench_set_resolution` | Change the project texture resolution. |
| `blockbench_save` | Save the project as `.bbmodel` and mark it saved. |
| `blockbench_export` | Compile through a Blockbench codec (`java_block`, `bedrock`, `bedrock_voxel_shape`, `bedrock_entity_file`, `obj`, `fbx`, `gltf`, `collada`, `stl`, `image`, ...) and write the file. |
| `blockbench_import` | Load a `.bbmodel` file into Blockbench. |
| `blockbench_screenshot` | Capture the Blockbench window to a PNG file. |
| `blockbench_action` | Trigger a Blockbench toolbar/menu action by id (`undo`, `redo`, `focus_on_selection`, ...). |
| `blockbench_close` | Close the window (marking the project saved) or terminate the process. |

## Configuration

The bundle row in `cordis.patch.yml` accepts:

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `9222` | DevTools port Blockbench is started with. |
| `executable` | auto-detected | Absolute path to `Blockbench.exe`. Detection checks the plugin config, the classic per-user/per-machine install roots, the Desktop/Start Menu `Blockbench.lnk` shortcut target, and every drive root (so a portable install such as `D:\blockbench` from a Blockbench update is found). |
| `outputDir` | `blockbench` | Directory (relative to the session workspace) for screenshots and default save/export files. |
| `launchTimeoutMs` | `45000` | How long `blockbench_launch` waits for the DevTools page. |
| `evalTimeoutMs` | `30000` | Timeout for one evaluated page script. |

## How it works

1. `blockbench_launch` removes the inherited `ELECTRON_RUN_AS_NODE` flag (otherwise an Electron app
   starts as a plain Node process and exits immediately), spawns `Blockbench.exe` detached with
   `--remote-debugging-port=<port>` and polls `http://127.0.0.1:<port>/json/list` until the renderer
   page answers.
2. Each tool opens a short-lived WebSocket to the page target and calls `Runtime.evaluate` with a
   self-contained function whose source lives in `lib/page.js`; it runs inside Blockbench, uses the
   real Blockbench API (`newProject`, `Cube#init/addTo`, `Texture#fromDataURL`, `Codecs#compile`,
   `Undo.initEdit/finishEdit`, ...) and returns JSON.
3. Screenshots use `Page.captureScreenshot`, saves use `Codecs.project.compile`, exports use the
   selected codec's `compile`, and everything is written into the session workspace.

If Blockbench is already running *without* the DevTools port, launching a second instance is useless
(Blockbench is single-instance), so `blockbench_launch` reports that and only terminates the old
instance when called with `force: true`.

## Changelog

- **1.1.0** — Support Blockbench 5.2.4: resolve an updated/moved install through the shortcuts and
  drive roots (`D:\blockbench` portable updates), guard the `Undo` global that only exists after a
  project opens, report `java_block_version` in `blockbench_status`, and document the Blockbench 5
  codec set (`bedrock_voxel_shape`, `bedrock_entity_file`, `fbx`, `stl`, `image`).
- **1.0.0** — First release for Blockbench 4.4.2.
###大肥鱼不吃白饭

## License

MIT — see [LICENSE](LICENSE).

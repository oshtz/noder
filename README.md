<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="noder logo" width="120" />
</p>

<h1 align="center">noder</h1>

<p align="center">
  <strong>A local-first desktop canvas for chaining AI media workflows</strong>
</p>

<p align="center">
  <a href="#features">Features</a> |
  <a href="#installation">Installation</a> |
  <a href="#quick-start">Quick Start</a> |
  <a href="#development">Development</a> |
  <a href="#release-process">Release Process</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-purple" alt="License: MIT" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-orange" alt="Platform: Windows | macOS" />
  <img src="https://img.shields.io/badge/Tauri-2.x-blue" alt="Tauri 2.x" />
  <img src="https://img.shields.io/badge/React-19-blue" alt="React 19" />
</p>

---

## Overview

**noder** is an open-source Tauri desktop app for building creative AI workflows on a
visual node canvas. You can connect text, image, video, audio, media, chip, upscaler,
markdown, and display nodes, then run the graph locally with your own provider keys.

The app is built with React 19, Vite, React Flow, Rust, and Tauri 2. Workflows,
settings, downloaded outputs, and credentials stay on your machine. API calls go only
to the providers you configure.

---

## Features

- **Visual workflow canvas** - drag, connect, group, duplicate, align, and execute
  nodes on a React Flow canvas with minimap, editor toolbar, and keyboard shortcuts.
- **Provider-backed generation** - text, image, video, audio, and upscaling nodes can
  use configured cloud and local model providers.
- **Reusable prompt chips** - define named values such as `STYLE` or `CHARACTER` and
  inject them into connected prompts with placeholders like `__STYLE__`.
- **Named inputs** - an image connected to a video node's Start frame, End frame or
  Reference port goes to the matching input of whatever model the node uses.
- **Lists** - a typed or generated list (a shot list, for example) makes every node
  after it run once per item.
- **Elements** - a named character, product or style with reference images, reused
  across nodes and placed in prompts with `@Name`. The description always reaches the
  prompt; the images are sent to models that take reference images.
- **Local media tools** - extract a frame, join clips, add audio and trim, on your
  own machine with ffmpeg.
- **Pick a result** - when a node returns several results, click the one the next
  nodes should use.
- **Templates for real workflows** - built on current models (Nano Banana 2.1, Kling
  4.0 Flash, Seedance 2.0 Fast, Pruna P-Video, Gemini 3.8 Flash TTS, Lyria 3.5):
  - *Photo to Music Video* - one photo becomes a song (the music model sees the
    picture) and a moving shot, put together.
  - *Two-Voice Podcast* - a topic becomes a two-host conversation spoken by two
    voices in one take, plus cover art.
  - *Motion Transfer* - film yourself; a generated character performs your moves.
  - *One Clip, Many Looks* - your clip restyled once per look in a list, joined into
    a reel to compare.
  - *Talking Head*, *Product Ad*, *Long Video by Extension*, *Brief to Animatic*
    (draft clips for a few cents), *Consistent Character Short* and *Image Edit Chain*.
  - Image sets (character sheets, product photos, thumbnails, storyboards).

  Templates with inputs open a short form first.
- **Output review tools** - generated media appears in node previews and in the output
  gallery/filmstrip for scanning, comparing, and opening assets.
- **Assistant panel** - OpenRouter-backed assistant with model search, recent models,
  featured models, and tool-aware workflow context.
- **Local-first storage** - saved workflows use the app data directory; generated and
  downloaded media defaults to `Downloads/noder`.
- **Secure key handling** - desktop settings load API keys from the operating system
  credential store and migrate older plaintext settings when possible.
- **Update and release hardening** - release assets include SHA-256 manifests, and the
  in-app updater verifies platform checksums before marking downloaded updates ready.
  On macOS, and on Windows when the installed app is signed, an update must also be
  signed by the same publisher. The previous version is restored if the new one cannot
  be put in place.
- **Cross-platform release builds** - CI publishes Windows zip/portable artifacts and
  macOS app/DMG artifacts. Windows signing is optional; macOS builds are signed and
  notarized when Apple credentials are configured.

---

## Installation

### Download a Release

Download the latest build from the [GitHub Releases](https://github.com/oshtz/noder/releases)
page.

| Platform | Asset | Notes |
| --- | --- | --- |
| Windows | `noder-win.zip` | Recommended Windows download; extract and run `noder.exe`. |
| Windows | `noder-portable.exe` | Single-file portable executable. |
| macOS | `noder_<version>_aarch64.dmg` | Apple Silicon DMG from the current CI build. |
| macOS | `noder.app.zip` | Zipped app bundle used by releases and updater checks. |
| Checksums | `SHA256SUMS-windows.txt`, `SHA256SUMS-macos.txt` | SHA-256 manifests for release assets. |

**Windows:** prefer `noder-win.zip` if SmartScreen or antivirus tools are sensitive to
single-file packed executables. The portable build is produced with Enigma Virtual Box
and may trigger stricter heuristics when unsigned.

**macOS:** open the DMG and drag `noder.app` to Applications, or unzip `noder.app.zip`
directly. Current release automation publishes Apple Silicon macOS artifacts.

### Verify Downloads

Windows:

```powershell
Get-FileHash -Algorithm SHA256 .\noder-win.zip
Get-Content .\SHA256SUMS-windows.txt
```

macOS:

```bash
shasum -a 256 noder*.dmg noder.app.zip
cat SHA256SUMS-macos.txt
```

---

## Quick Start

1. Launch noder.
2. Open Settings and add the API keys or local service URLs for the providers you want
   to use.
3. Start from a template or double-click the canvas to open the node selector.
4. Add a node, enter a prompt, connect any inputs, and run the workflow.
5. Review results in the node preview, filmstrip, or Output Gallery.

Useful first workflows:

- **Image Edit Chain** - your photo, two edits in a row, then an upscale.
- **Talking Head** - topic to script to speech to a lip-synced presenter.
- **Brief to Animatic** - a brief becomes a shot list; each shot gets a frame and a
  clip; the clips are joined and scored.
- **Long Video by Extension** - each clip starts on the last frame of the one before.
- **AI Prompt Generator** - text node expands an idea into an image prompt.
- **Character Concept Sheet** - chip node feeds a consistent character description to
  multiple image nodes and upscalers.
- **Product Photo Suite** - chip-driven product description with hero and lifestyle
  image outputs.
- **Storyboard Sequence** - consistent character and scene frames across multiple
  image nodes.

---

## Providers

Provider availability depends on the key or local service URL you configure in
Settings.

| Provider | Used For | Configuration |
| --- | --- | --- |
| OpenRouter | Assistant panel; text nodes (streamed); image nodes with image-output models | OpenRouter API key |
| OpenAI | Text nodes | OpenAI API key |
| Anthropic | Text nodes (Claude models) | Anthropic API key |
| Google Gemini | Text nodes | Gemini API key |
| Ollama | Text nodes with local models | Ollama base URL, default `http://localhost:11434` |
| LM Studio | Text nodes with local OpenAI-compatible models | LM Studio base URL, default `http://localhost:1234` |
| ComfyUI | Imported image workflows | Trusted server base URL, blank by default |
| Replicate | Text, image, video, audio and upscaling nodes; media uploads | Replicate API key |
| fal.ai | Image, video, audio and upscaling nodes | fal API key |

A node runs on the provider its model was picked from. For a model id typed by
hand, the provider is worked out from the id (`fal-ai/...` runs on fal.ai,
`ollama/...` and `lmstudio/...` on the local servers, chat-vendor ids such as
`openai/...` on OpenRouter when its key is set and otherwise on that vendor's own
API) and falls back to Replicate.

Image, video and audio nodes read each model's own parameters from Replicate and
from fal.ai's public model schemas, and show them in the node's settings. The same
schema decides which field a connected start frame, end frame, reference image or
audio clip goes to; a model that has no such input fails with a message saying so.
Numeric settings are fitted to what the model accepts (a 5-second duration becomes 6
on a model that offers 6, 8 or 10). When a schema cannot be read, the common field
names are sent instead.

**Run preview** opens before workflow runs, single-node runs, selected-item
regeneration and retries. It shows cached results, planned requests, local jobs
and which local files would go to each provider. It checks credentials, files,
FFmpeg and connected inputs. Preview may fetch model schemas and read local files.
Generation, uploads and saves wait for confirmation.

Counts for generated lists assume the configured item limit. Cost estimates use
cached fal.ai pricing and approximate rates for supported Replicate templates.
Time uses the longest prior node duration in each parallel layer. Incomplete
estimates appear as unavailable. Actual results, charges and timing can vary.

A run only calls a provider for nodes whose model, settings or inputs changed since
their last run; unchanged nodes reuse their output. Running a single node, or
retrying a failed one, requests fresh results except for completed items in an
interrupted batch. Shift+click on Run runs every node again. Stop cancels requests
in flight. When a Replicate URL expires, noder checks the saved gallery file before
regenerating the result.

Replicate and fal.ai requests survive a bad connection: noder keeps checking until the
time limit and waits when a provider limits the request rate. If contact is lost or the
app closes while a request is running, run the node again within about 55 minutes with
the same settings. It picks up the earlier request instead of paying for a new one.

A node with a list connected runs once per item, three at a time, and keeps each
item's result: changing one item only generates that item again, and items that
finished before a failure are saved individually. Reopen the draft and press Run
to resume from those results. Keep the gallery entries and downloaded files for
shots you want to reuse.

To redo one shot, preview it and click **Regenerate #** on the node. For several
shots, click **Select**, choose the thumbnails, then **Regenerate**. Run the
workflow to update dependent nodes. If the inputs changed, refresh the list with
Run before selecting shots.

In the gallery list view, **Pin** keeps a favorite in the **Pinned** filter. Use
**Compare** to review versions side by side. **Create variation** opens a new
editable node with the resolved prompt, provider, model and common settings from a
newly generated result. Reconnect any source media before running it.

Default models are stored in Settings and can be changed per node. Current defaults
include OpenRouter `openai/gpt-4o-mini` for text, Replicate `black-forest-labs/flux-2-klein-4b`
for image, `lightricks/ltx-2-fast` for video, `google/lyria-2` for audio, and
`recraft-ai/recraft-crisp-upscale` for upscaling.

### ComfyUI image workflows

1. In ComfyUI, use [File → Export (API)](https://github.com/Comfy-Org/ComfyUI/blob/master/script_examples/basic_api_example.py) with a **Save Image** or **Preview Image** output.
2. Set **ComfyUI Base URL** in noder Settings on the machine you want to use. For a server on the same Windows PC, use `http://127.0.0.1:8188`. Clear the setting to disable submissions.
3. Add **ComfyUI** on the canvas and import the JSON. Check the prompt, seed and output mappings in the inspector. Connect text or a list to override the prompt. Blank overrides preserve the exported values. Change the seed for a different sample.
4. Review the destination and any downstream transfers in **Run preview**. Confirm to queue the graph. Images from the selected output are saved locally and appear in the gallery. Lists keep the first image per item.

Only use trusted workflows and servers. The whole graph is stored in the noder
workflow and sent to the configured server. Other output nodes can execute too.
Remove embedded secrets before importing or sharing. Models, custom nodes and
referenced input files must already be available on the server. Stop requests
removal from the queue. A running job can still finish on the server.

---

## Node Types

| Node | Purpose |
| --- | --- |
| Text (LLM) | Generate text from prompts and optional system prompts. |
| Image | Generate or edit images. Ports: prompt or image to edit, reference images. |
| Video | Generate video. Ports: prompt or input, start frame, end frame, reference, audio. |
| Audio | Generate music, speech, or sound from prompts; a connected clip is a voice sample for models that take one. |
| ComfyUI | Run an API-format workflow with optional prompt and seed overrides and collect images. |
| Upscaler | Enhance or upscale generated or connected images. |
| Media | Import local image, video, or audio assets into the workflow. |
| Chip | Reusable text value for prompt placeholders such as `__CHARACTER__`. |
| List | One item per line, or split from connected text. Nodes after it run once per item. |
| Element | A named character, product or style: description plus reference images. |
| Extract Frame | First, last or timed frame of a clip, as an image. |
| Join Clips | Join clips (or a list of clips) into one video, top to bottom. |
| Add Audio | Put a voiceover or music track on a video (replace or mix). |
| Trim Clip | Keep part of a clip. |
| Display Text | Show text output on the canvas. |
| Markdown | Render markdown content on the canvas. |
| Group | Organize selected nodes visually. |

Extract Frame, Join Clips, Add Audio and Trim Clip need [ffmpeg](https://ffmpeg.org/)
installed on the computer; they call no provider.

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| Double-click canvas | Open node selector |
| Delete / Backspace | Delete selected nodes |
| Ctrl+D | Duplicate selected nodes |
| Ctrl+C | Copy selected nodes |
| Ctrl+V | Paste nodes |
| Ctrl+G | Group selected nodes |
| Ctrl+Shift+G | Ungroup selected group |
| Ctrl+Enter | Run workflow |

On macOS, use `Cmd` instead of `Ctrl`.

---

## Saving and undo

Opening a workflow, template or workflow file saves the open workflow first. If the
canvas was never saved, noder asks whether to save or discard it. Adding, pasting,
duplicating, deleting and clearing can be undone. Undo stays within one workflow, so it
starts empty after another one is opened.

---

## Workflow version history

Save a workflow with the disk button next to its title. Open **Version history**
beside the name to see up to 30 earlier saves, with dates and node and connection
counts. Each changed save keeps the previous graph. Panning and zooming alone
do not create versions.

Choose **Restore…** and **Confirm restore** to return to an earlier graph.
noder saves the current canvas first, including unsaved edits. If it cannot
save, the current canvas stays open. The open workflow is remembered, so its
history is still there after a restart.

Versions stay on this machine and follow the workflow when renamed. Deleting
the workflow removes its versions. External media files are referenced by
path or URL, so restoring a version cannot recover a deleted media file.

## Data Storage

- **Saved workflows:** Tauri app data directory, under `workflows/`. Earlier saves live in `workflows/.versions/`.
- **Settings:** Tauri app data directory.
- **API keys:** operating system credential store when running in the desktop app.
- **Generated/downloaded media:** defaults to `Downloads/noder`.
- **Uploads:** defaults to `Downloads/noder/uploads`.

The web-only Vite shell uses browser/runtime fallbacks for development. Tauri-only
features such as credential storage, local file commands, updater checks, and backend
provider calls require the desktop runtime.

---

## Development

### Prerequisites

- Node.js `^20.19.0` or `>=22.12.0`; CI uses Node 22.
- npm.
- Rust stable through [rustup](https://rustup.rs/).
- Platform build dependencies required by Tauri.
- [ffmpeg](https://ffmpeg.org/) on the PATH for the media tool nodes (optional; its
  location can also be set in Settings).

### Commands

```bash
git clone https://github.com/oshtz/noder.git
cd noder
npm ci
```

```bash
# Start the desktop app in development mode
npm run start

# Run the Vite web shell only
npm run dev

# Typecheck and build the frontend
npm run build

# Run tests
npm run test:run

# Run focused CI smoke tests
npm run test:smoke

# Check formatting
npm run format:check

# Build the Tauri app
npm run tauri:build
```

### Project Structure

```text
noder/
|-- src/                    # React frontend
|   |-- api/                # Frontend API clients and provider helpers
|   |-- components/         # UI components
|   |-- engine/             # Node execution: request preparation, providers, output reuse
|   |-- hooks/              # Workflow, UI, assistant, and persistence hooks
|   |-- nodes/              # Node registry and node components
|   |-- stores/             # Zustand stores
|   |-- utils/              # Workflow, logging, model, and runtime utilities
|   `-- constants/          # Shared UI and connection constants
|-- src-tauri/              # Rust/Tauri backend
|   |-- src/                # Commands, settings, updates, file handling
|   `-- capabilities/       # Tauri permissions
|-- docs/                   # Release checklist and operational docs
|-- scripts/                # CI/release verification scripts
|-- public/                 # Static assets
`-- .github/workflows/      # Build and release automation
```

---

## Release Process

The release workflow validates on normal `main` and `codex/**` pushes. Windows and
macOS packaging jobs run for `v*` tag pushes and manual workflow dispatches.

Version alignment is enforced across:

- `package.json`
- `package-lock.json`
- `src-tauri/Cargo.toml`
- `src-tauri/Cargo.lock`
- `src-tauri/tauri.conf.json`

Release checks include workflow smoke tests, release prerequisite tests, version
alignment, artifact verification tests, frontend build, npm audit, and the Rust tests on
Windows and macOS.
Published release assets can be verified with:

```bash
npm run verify:release-artifacts -- v0.2.0
```

For the step-by-step release checklist, see [docs/release-checklist.md](docs/release-checklist.md).

---

## Contributing

1. Fork the repository.
2. Create a feature branch.
3. Make focused changes and include tests where behavior changes.
4. Run the relevant local checks.
5. Open a pull request.

---

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.

---

## Acknowledgments

- [React Flow](https://reactflow.dev/)
- [Tauri](https://tauri.app/)
- [Replicate](https://replicate.com/)
- [OpenRouter](https://openrouter.ai/)
- [fal.ai](https://fal.ai/)

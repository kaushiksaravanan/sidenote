# Sidenote

Sidenote is a VS Code / Cursor extension that draws a bracket beside each code block in a right margin, with a one-line LLM description. That layout is **Layout A**: a shared column after the longest line, nested lanes when blocks nest, and muted italic labels.

It only explains when you ask. Opening a file, typing, moving the caret, hovering, and going stale never call a provider. There is no Sidenote backend. You bring your own model: the default is the local [Claude Code](https://code.claude.com/docs/en/quickstart) CLI (`claude-code`) and your Claude subscription. ChatGPT (OpenAI API), Anthropic, Gemini, Grok (xAI), and OpenAI-compatible endpoints are optional.

## Install

Open **Extensions** in VS Code or Cursor, search for **Sidenote – AI Code Descriptions**, and click **Install**. You can also get it from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=kuzeykose.sidenote).

Then:

1. Set up a model. The default is Claude Code, so install the `claude` CLI and sign in. For another model, open the Sidenote sidebar and click **Settings**.
2. Open a file and click the Sidenote button at the top right of the editor, or run **Sidenote: Add sidenotes to this file**.

## Compare prompt modes

Open `fixtures/typescript/nested.ts` in the Playground development host or in an editor with this build installed. Run **Sidenote: Compare prompt tokens** to open a local, read-only diff. It compares source against lossless by default. Set `sidenote.promptMode` to `compact` in **User Settings** to compare source against compact.

To generate a note, choose a mode in **User Settings** and run **Sidenote: Add sidenotes to this file** or **Explain selection**.

| Mode | What the provider receives |
| --- | --- |
| `source` (default) | One copy of the source per block. |
| `lossless` | Shared source chunks and each block's line span. The chunks and spans reproduce the complete text of each extracted block, including whitespace, names and literals. This works with every language Sidenote can explain. |
| `compact` | Aliased source lines and call relationships for JS, JSX, TS and TSX. Sidenote restores identifiers locally. The provider can still see operations, control flow and repeated values. Aliasing and masking can make domain-specific notes less precise. |

| Measured on nested.ts | Source | Lossless | Compact |
| --- | ---: | ---: | ---: |
| Input tokens (o200k_base) | 864 | 582 | 477 |
| UTF-8 prompt bytes | 2,833 | 2,193 | 1,315 |
| DEFLATE bytes | 1,100 | 878 | 677 |
| Input tokens if the DEFLATE bytes are Base64 text | 999 | 810 | 625 |

The comparison counts the full prompt body for an empty cache at the current nesting depth. File-specific hashes, aliases and symbol ranges can affect counts. Providers can use other tokenizers and add instructions, framing, and output charges. Each mode has its own cache.

The diff also reports information visible to the model. Lossless mode reconstructs each block from its chunk and checks it against the original. Compact mode counts identifier occurrences replaced with aliases, literal or text occurrences masked, and comments omitted. It counts overlapping lines once. These counts describe the prompt contents. For example, compact mode can send the same representation for `return 200` and `return 404`.

DEFLATE uses lossless compression to produce binary data. Base64 turns those bytes into text and can increase model token counts. The preview measures both. Lossless mode sends readable source chunks and references as the prompt. [DEFLATE specification](https://www.rfc-editor.org/rfc/rfc1951)

## Providers

The default provider is **Claude Code**. Sidenote runs the local `claude` CLI. No API key is stored. Install Claude Code, sign in with your Claude subscription, and keep `claude` on PATH.

GUI-launched editors (especially on macOS) often have a short PATH. If Sidenote cannot find `claude`, set `sidenote.claudeCodePath`, or rely on the built-in fallbacks: `~/.claude/local/claude`, `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`, `~/.npm-global/bin/claude`.

The easiest way to switch is **Sidenote: Open settings**. It is a settings page where you pick the provider and model, paste an API key, and see whether Sidenote is ready to explain. Keys go in SecretStorage (your OS keychain via VS Code), never in `settings.json`, and the page never shows a saved key back.

| Provider | `sidenote.provider` | Needs | Example models |
| --- | --- | --- | --- |
| Claude Code (default) | `claude-code` | The `claude` CLI, signed in with your Claude subscription | CLI default, or `sonnet`, `opus` |
| ChatGPT | `openai` | An [OpenAI API](https://platform.openai.com) key (a ChatGPT plan does not include API usage) | `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6-luna` |
| Anthropic | `anthropic` | An [Anthropic API](https://console.anthropic.com) key | `claude-sonnet-5-5` |
| Gemini | `gemini` | A [Gemini API](https://aistudio.google.com) key from Google AI Studio | `gemini-3.8-flash`, `gemini-4-argon` |
| Grok | `grok` | An [xAI API](https://console.x.ai) key | `grok-4.7`, `grok-4.20-0309-non-reasoning` |
| OpenAI-compatible | `openai-compatible` | A base URL; a key only if the server asks | Whatever the server serves |

The example models are suggestions on the settings page, not defaults. Any model name the provider's API accepts works.

You can also set everything by hand: set `sidenote.provider` and `sidenote.model`, then run **Sidenote: Set API key**.

| Setting | What it does |
| --- | --- |
| `sidenote.provider` | `claude-code` (default), `openai`, `anthropic`, `gemini`, `grok`, or `openai-compatible` |
| `sidenote.model` | Model name. Optional for Claude Code (the CLI default is used when empty). Required for the key-based providers. |
| `sidenote.baseUrl` | Base URL for **openai-compatible** only (Ollama, OpenRouter). Ignored for every other provider. Examples: `http://localhost:11434/v1`, `https://openrouter.ai/api/v1` |
| `sidenote.claudeCodePath` | Path to the Claude Code binary. Default `claude`. |
| `sidenote.timeoutSeconds` | How long to wait for a provider response. Default `180`. Claude Code often needs 30–90+ seconds for a whole file. |
| `sidenote.promptMode` | Choose `source`, `lossless` or `compact` in User Settings. Default `source`. |
| `sidenote.labelWidth` | Width of the margin descriptions, in pixels. Default `320` (120–800). Sidenote cannot measure the editor width, so raise it on a wide screen or lower it on a narrow one. |
| `sidenote.maxNestingDepth` | How many levels of nested blocks get a sidenote. `1` = top-level blocks only, `2` adds one nested level (e.g. methods in a class), and so on. Default `0` = no limit (0–10). Lower it if deeply nested code gets crowded. |

**Sidenote: Set API key** stores or clears a key for the current key-based provider. If the current provider is Claude Code, it explains that no key is needed and can still set a key for any key-based provider.

## Commands

Nothing in this list runs on its own.

| Command | What it does |
| --- | --- |
| **Sidenote: Add sidenotes to this file** | Find explainable blocks in the active editor, describe the uncached ones in one provider call, cache `{label, detail}`, and draw Layout A. Same action as the **$(sparkle) Sidenote** status bar item on the right, the Sidenote button (the same icon as the Sidenote sidebar) at the top right of the editor (tab bar, when the host shows it), and **Sidenote: Explain this file** on the editor context menu. |
| **Sidenote: Explain selection** | Same pipeline, but only blocks that intersect the selection. Also on the editor context menu when there is a selection. |
| **Sidenote: Open settings** | Settings page: pick the provider and model, save or remove API keys, and check that Explain is ready. Opens in an editor tab; also the **Settings** button in the Sidenote sidebar. |
| **Sidenote: Set API key** | Store or clear a provider key in SecretStorage. |
| **Sidenote: Clear cache** | Drop cached descriptions for this workspace. Drawn labels stay until you explain again. |
| **Sidenote: Show log** | Open the **Sidenote** Output channel (prompt sent to Claude, CLI stdout, parsed result, and which labels were drawn). |

The **Sidenote** icon in the sidebar (next to Explorer, Search and Extensions) opens the **Overview**: whether Explain is ready, the active file's blocks with their labels and line numbers (click to jump), which are outdated or not explained yet, the cache size and the last error, with **Add sidenotes to this file**, **Settings**, **Clear cache** and **Show log** buttons. It never calls a provider.

Cursor often hides or moves editor title actions (`workbench.editor.editorActionsLocation`, compact tab bar). If that button is missing, use the status bar item, the editor context menu, or the Command Palette, or see Troubleshooting.

Hover actions are not palette commands:

- **Copy** writes the cached description to the clipboard. It does not call a provider.
- **Regenerate** / **Re-explain** re-explains only the hovered block.

Terraform / HCL is parsed in-process. Other languages use the editor’s document symbols, so coverage follows the language extensions you have installed.

## Layout A

Explained blocks get a `]`-style bracket in a shared column after the longest line. Labels are muted italic SVG text, not the editor font.

| Stage | When | What you see |
| --- | --- | --- |
| **Full** | enough space | Two-line labels, 36px gap, nested lanes when blocks nest |
| **Truncate** | less space, or nested Full does not fit | Narrower labels, never cut; nested Full falls back to a single shared lane |
| **Bracket-only** | tight space | Brackets only; hover is the one-line label |

The caret’s innermost explained block is active (slightly brighter). Ancestors stay inactive.

The public API cannot read editor pixel width, so the running extension does not switch Full → Truncate → Bracket-only from a live resize. It assumes a pane at least wide enough for Full given the file’s longest line (so long source lines do not hide labels). Nested Full that does not fit still falls back to Truncate. See [API gaps](#api-gaps).

## Hover

Hover the margin decoration (bracket / end of line), not the identifier.

- **Full / Truncate:** cached detail, then **Regenerate** · **Copy**.
- **Bracket-only:** the one-line label only. No Copy, no Regenerate.
- **Stale:** “Code changed since this was explained.” and **Re-explain**. No cached detail, no Copy.

The widget is VS Code’s markdown hover, not a custom card. Hover never calls a provider.

## Loading

While a request is in flight:

- Brackets become dotted and labels become skeleton bars.
- The title-bar Sidenote button swaps to a spinning **Adding sidenotes…** (disabled; it does not start a second request). The status bar item does the same (`$(loading~spin) Adding sidenotes…`).
- A window progress item shows `Explaining <file>…` and can be cancelled.

Closing the editor cancels the request. Loading always clears when the request ends.

## Stale

After a successful Explain, Sidenote stores the hash of the source that was described. Edits re-hash locally. A block whose hash changed goes stale on its own: dimmed (opacity 0.5), muted `#4A4A4A` / `#707070`, with a stale dot. Siblings that did not change stay fresh. Inserting a line *above* a block does not stale it (line numbers are not hashed). Inserting *inside* it does.

Stale never triggers a provider call. Use hover **Re-explain** for that one block, or run Add sidenotes to this file / Explain selection again.

## Errors

Failed Explain, Explain selection, and Re-explain show an ordinary VS Code warning. Sidenote does not retry in a loop. Good cached labels stay on screen. Loading is cleared.

| Failure | What you see |
| --- | --- |
| Missing API key, or 401 (Gemini: 400 `API_KEY_INVALID` or 403) | Warning; **Set API key** is offered for key-based providers. The stored secret is not deleted. |
| No model set, or an unknown Gemini model (404) | Warning with **Open settings**. |
| Claude CLI missing or not signed in | The CLI message. **Set API key** is not offered. |
| Rate limit (429) | One rate-limit warning. Existing labels stay. |
| Malformed response | Nothing from that reply is cached or drawn. |
| Timeout / other HTTP | One warning. One provider call. Timeouts offer **Show log** and include any Claude Code stderr captured so far. |
| Cancel | Silent. Previous labels restored when the editor is still open. |

## Troubleshooting

### The Explain button is missing (especially in Cursor)

Cursor hides extension buttons in the editor title bar unless they are listed in `cursor.general.pinnedTitleActions`. Sidenote pins its Explain button by default; if you have set that setting yourself, add `sidenote.explainFile` to it, or right-click the title bar and tick it. Cursor can also move editor title actions to the window title bar / overflow (`workbench.editor.editorActionsLocation`, compact tabs). To bring them back, run **View: Move Editor Actions to Tab Bar** (or set `workbench.editor.editorActionsLocation` to `default`) from the Command Palette. Sidenote also explains from:

- The **$(sparkle) Sidenote** item on the right of the status bar (visible when a text editor is active)
- Right-click in the editor: **Sidenote: Add sidenotes to this file** (and **Explain selection** when text is selected)
- The Command Palette: **Sidenote: Add sidenotes to this file**

### Sidenote timed out waiting for Claude Code

Claude Code has to start the CLI and generate labels for the file; that is often 30–90+ seconds. Sidenote waits **180 seconds** by default (`sidenote.timeoutSeconds`).

If it still times out:

1. Click **Show log** on the warning, or open **View → Output** and choose **Sidenote**.
2. Check the logged command, `cwd`, `elapsedMs`, and `stderr`.
3. GUI-launched Cursor/VS Code on macOS may have a short PATH. Sidenote prepends `/opt/homebrew/bin`, `/usr/local/bin`, `~/.claude/local`, `~/.npm-global/bin`, nvm’s current `bin` when found, and the directory of the resolved `claude` binary so `#!/usr/bin/env node` scripts can find Node.
4. Raise `sidenote.timeoutSeconds` if the log shows the CLI was still working.
5. Confirm `claude` is installed and you are signed in (`claude` in a terminal). Set `sidenote.claudeCodePath` if the binary is not on PATH.

### Explain ran but there are no labels

Labels are muted italic SVG text in the **right margin after the longest line**, with a `]`-style bracket. They are not inline comments. Hover the bracket (not the identifier) for detail.

If the log ends with `stage=bracket-only`, you will only see brackets until you reinstall **0.0.4+** (earlier builds assumed an 830px pane and hid text on long lines). After 0.0.4, re-run Explain; the log should show `stage=full` or `stage=truncate` and the one-line descriptions should appear beside the brackets.

If the run finished and you still see nothing:

1. Command Palette → **Sidenote: Show log** (or **View → Output** and choose **Sidenote**).
2. Check `--- prompt ---` (what was sent on stdin), `--- stdout ---` (raw Claude Code JSON envelope), and `--- result text ---` (the `result` string Sidenote parses).
3. The result text must be JSON of the form `{ "blocks": [{ "id": "<hash from the prompt>", "label": "...", "detail": "..." }] }`. Prose, markdown fences other than a single ```json wrapper, or ids that do not match the prompt are dropped.
4. `explain requested=… accepted=… drawn=… stage=…` at the end of the log tells you whether anything mapped. `drawn=0` means the reply did not match those ids.

## Develop

```bash
npm install
npm run compile
npm run lint
npm run check-types
npm test
npm run test:integration
npm run vsix
```

`npm test` is Vitest (unit). `npm run test:integration` launches a real VS Code via `@vscode/test-electron`. On Linux use `xvfb-run -a npm run test:integration`.

Press **F5** after `npm install` to try Add sidenotes to this file on `fixtures/terraform/main.tf`.

To install your own build, run `npm run vsix`, then choose **Extensions: Install from VSIX…** in the editor and pick the generated file.

## Docs

- Locked screens and measurements: [`docs/mocks/notes.md`](docs/mocks/notes.md)
- VS Code API findings for Layout A: [`docs/spikes/right-margin-rendering.md`](docs/spikes/right-margin-rendering.md) (also linked as [`docs/rendering-spike.md`](docs/rendering-spike.md))

## API gaps

These are host limits, not polish bugs:

- **Narrow-mode measurement.** There is no public API for editor pixel width ([microsoft/vscode#211579](https://github.com/microsoft/vscode/issues/211579)). Live Full → Truncate → Bracket-only on resize is not shipped. Nested Full that does not fit still falls back to Truncate.
- **Hover chrome.** Actions are command URIs in VS Code’s markdown hover, not the 340px card in `S3-hover.png`. Placement is owned by the editor.
- **Tab progress.** `window.withProgress` has no tab-strip location. Loading uses Window progress, the title spinner, and dotted brackets — not a 2px bar under the tab.

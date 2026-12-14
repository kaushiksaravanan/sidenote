import { randomBytes } from 'node:crypto';

/**
 * Static HTML for the settings webview. It holds no user data: the page asks
 * for state with `{type:'ready'}` and draws from the `state` message. The only
 * values interpolated are the CSP source and a per-load nonce.
 */
export function renderSettingsHtml(input: { cspSource: string; nonce: string }): string {
  const { cspSource, nonce } = input;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Sidenote settings</title>
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 24px 32px; max-width: 720px; }
  h1 { font-size: 1.5em; font-weight: 600; margin: 20px 0 4px; }
  h2 { font-size: 1.1em; font-weight: 600; margin: 28px 0 8px; }
  p.lead, .hint { color: var(--vscode-descriptionForeground); }
  .hint { font-size: 0.92em; margin: 6px 0 0; }
  .status { margin-top: 16px; padding: 10px 12px; border-left: 3px solid var(--vscode-charts-green, #3fb950); background: var(--vscode-textBlockQuote-background); }
  .status.warn { border-left-color: var(--vscode-editorWarning-foreground, #cca700); }
  .status ul { margin: 4px 0 0; padding-left: 18px; }
  .providers { display: grid; gap: 6px; }
  .provider { display: flex; gap: 10px; align-items: flex-start; padding: 8px 10px; border: 1px solid var(--vscode-panel-border, transparent); border-radius: 4px; cursor: pointer; }
  .provider.selected { border-color: var(--vscode-focusBorder); background: var(--vscode-list-inactiveSelectionBackground); }
  .provider input { margin-top: 3px; }
  .provider .name { font-weight: 600; }
  .provider .desc { color: var(--vscode-descriptionForeground); font-size: 0.92em; }
  .badge { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 8px; font-size: 0.8em; font-weight: normal; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  label.field { display: block; font-weight: 600; margin-bottom: 4px; }
  input[type=text], input[type=password], input[type=number] { width: 100%; box-sizing: border-box; padding: 5px 8px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; font: inherit; }
  input[type=number] { width: 120px; }
  input:focus { outline: 1px solid var(--vscode-focusBorder); }
  .row { display: flex; gap: 8px; align-items: center; }
  .row input { flex: 1; }
  button { padding: 5px 14px; border: none; border-radius: 2px; font: inherit; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .actions { margin-top: 28px; display: flex; gap: 12px; align-items: center; }
  .notice { color: var(--vscode-descriptionForeground); }
  .notice.error { color: var(--vscode-errorForeground); }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<h1>Sidenote settings</h1>
<p class="lead">Choose which model writes the sidenotes. Keys are kept in your editor's secure storage on this machine, never in settings.json.</p>
<div id="status" class="status" role="status"></div>

<h2>Provider</h2>
<div id="providers" class="providers" role="radiogroup" aria-label="Provider"></div>

<h2>Model</h2>
<label class="field" for="model">Model name</label>
<input type="text" id="model" list="model-suggestions" autocomplete="off" spellcheck="false">
<datalist id="model-suggestions"></datalist>
<p class="hint" id="model-hint"></p>

<section id="key-section">
  <h2>API key</h2>
  <p id="key-status"></p>
  <div class="row">
    <input type="password" id="key" autocomplete="off" spellcheck="false" aria-label="API key">
    <button id="store-key">Save key</button>
    <button id="clear-key" class="secondary">Remove key</button>
  </div>
  <p class="hint" id="key-hint"></p>
</section>

<section id="baseurl-section">
  <h2>Endpoint</h2>
  <label class="field" for="baseUrl">Base URL</label>
  <input type="text" id="baseUrl" placeholder="http://localhost:11434/v1" spellcheck="false">
  <p class="hint">For Ollama, OpenRouter or any other OpenAI-compatible server.</p>
</section>

<section id="cli-section">
  <h2>Claude Code</h2>
  <label class="field" for="claudeCodePath">Path to the claude binary</label>
  <input type="text" id="claudeCodePath" placeholder="claude" spellcheck="false">
  <p class="hint">Leave as claude to look it up on PATH and the usual install folders.</p>
</section>

<h2>Timeout</h2>
<label class="field" for="timeoutSeconds">Seconds to wait for a reply</label>
<input type="number" id="timeoutSeconds" min="1" max="600" step="1">

<h2>Nesting</h2>
<label class="field" for="maxNestingDepth">Levels of nested blocks to explain</label>
<input type="number" id="maxNestingDepth" min="0" max="10" step="1">
<p class="hint">1 shows top-level blocks only, 2 adds one nested level, and so on. 0 means no limit.</p>

<div class="actions">
  <button id="save">Save settings</button>
  <span id="notice" class="notice" role="status" aria-live="polite"></span>
</div>

<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let state;
  let selected;
  let dirty = false;

  function card(id) {
    return state.providers.find((p) => p.id === id);
  }

  function renderStatus() {
    const box = $('status');
    box.textContent = '';
    if (state.warnings.length === 0) {
      box.classList.remove('warn');
      const c = card(state.settings.provider);
      const model = state.settings.model;
      box.textContent = 'Ready. Explain uses ' + c.label + (model ? ' with ' + model : '') + '.';
      return;
    }
    box.classList.add('warn');
    const title = document.createElement('div');
    title.textContent = 'Not ready to explain yet:';
    const list = document.createElement('ul');
    for (const warning of state.warnings) {
      const item = document.createElement('li');
      item.textContent = warning;
      list.appendChild(item);
    }
    box.append(title, list);
  }

  function renderProviders() {
    const host = $('providers');
    host.textContent = '';
    for (const p of state.providers) {
      const row = document.createElement('label');
      row.className = 'provider' + (p.id === selected ? ' selected' : '');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'provider';
      radio.value = p.id;
      radio.checked = p.id === selected;
      radio.addEventListener('change', () => selectProvider(p.id));
      const text = document.createElement('div');
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = p.label;
      if (p.hasKey) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'key saved';
        name.appendChild(badge);
      }
      if (p.id === state.settings.provider) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'in use';
        name.appendChild(badge);
      }
      const desc = document.createElement('div');
      desc.className = 'desc';
      desc.textContent = p.description;
      text.append(name, desc);
      row.append(radio, text);
      host.appendChild(row);
    }
  }

  function renderProviderDetails() {
    const c = card(selected);
    const list = $('model-suggestions');
    list.textContent = '';
    for (const m of c.suggestedModels) {
      const option = document.createElement('option');
      option.value = m;
      list.appendChild(option);
    }
    $('model').placeholder = selected === 'codex' ? 'Codex default' : (c.suggestedModels[0] || 'model name');
    $('model-hint').textContent = !c.acceptsKey
      ? 'Leave blank for the CLI default, or choose a suggestion or enter a model name.'
      : (c.suggestedModels.length > 0
          ? 'Suggestions: ' + c.suggestedModels.join(', ') + '. Any model name the API accepts works.'
          : 'Use the model name your endpoint expects.');

    $('key-section').hidden = !c.acceptsKey;
    $('key-status').textContent = c.hasKey
      ? 'Your ' + c.label + ' key is saved on this machine. Enter a new one to replace it.'
      : (c.needsKey ? 'No ' + c.label + ' key saved yet.' : 'No key saved. That is fine if your endpoint does not need one.');
    $('key').placeholder = c.label + ' API key';
    $('clear-key').hidden = !c.hasKey;
    $('key-hint').textContent = c.keyHint;

    $('baseurl-section').hidden = selected !== 'openai-compatible';
    $('cli-section').hidden = selected !== 'claude-code';
  }

  function selectProvider(id) {
    const previous = card(selected);
    const next = card(id);
    const model = $('model').value.trim();
    // Swap in the new provider's first suggestion when the box is empty or
    // still holds a suggestion that belonged to the old provider.
    if (id === 'codex' || selected === 'codex' || model === '' || (previous && previous.suggestedModels.includes(model))) {
      $('model').value = next.acceptsKey ? (next.suggestedModels[0] || '') : '';
    }
    selected = id;
    dirty = true;
    renderProviders();
    renderProviderDetails();
  }

  function fillForm() {
    selected = state.settings.provider;
    $('model').value = state.settings.model;
    $('baseUrl').value = state.settings.baseUrl;
    $('claudeCodePath').value = state.settings.claudeCodePath;
    $('timeoutSeconds').value = String(state.settings.timeoutSeconds);
    $('maxNestingDepth').value = String(state.settings.maxNestingDepth);
    dirty = false;
  }

  function render() {
    if (!dirty) {
      fillForm();
    }
    renderStatus();
    renderProviders();
    renderProviderDetails();
  }

  function notice(text, level) {
    const el = $('notice');
    el.textContent = text;
    el.className = 'notice' + (level === 'error' ? ' error' : '');
  }

  for (const id of ['model', 'baseUrl', 'claudeCodePath', 'timeoutSeconds', 'maxNestingDepth']) {
    $(id).addEventListener('input', () => { dirty = true; });
  }

  $('save').addEventListener('click', () => {
    dirty = false;
    vscode.postMessage({
      type: 'save',
      provider: selected,
      model: $('model').value,
      baseUrl: $('baseUrl').value,
      claudeCodePath: $('claudeCodePath').value,
      timeoutSeconds: Number($('timeoutSeconds').value),
      maxNestingDepth: Number($('maxNestingDepth').value),
    });
  });

  $('store-key').addEventListener('click', () => {
    const key = $('key').value;
    if (key.trim() === '') {
      notice('Paste a key first.', 'error');
      return;
    }
    vscode.postMessage({ type: 'storeKey', provider: selected, key });
    $('key').value = '';
  });

  $('key').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      $('store-key').click();
    }
  });

  $('clear-key').addEventListener('click', () => {
    vscode.postMessage({ type: 'clearKey', provider: selected });
  });

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (message && message.type === 'state') {
      state = message.state;
      render();
    } else if (message && message.type === 'notice') {
      notice(message.text, message.level);
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}

export function createNonce(): string {
  return randomBytes(18).toString('base64url');
}

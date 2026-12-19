const $ = id => document.getElementById(id);
const form = $('settings');
const controls = $('controls');
const mode = form.elements.namedItem('mode');
const enabled = $('enabled');
const scope = form.elements.namedItem('scope');
let context;
function displayMode() {
  controls.hidden = controls.disabled = !enabled.checked;
}
$('version').textContent = 'v' + chrome.runtime.getManifest().version;

async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.error || '设置连接失败。');
  return result;
}

function showStatus(message, isError = false) {
  $('status').toggleAttribute('data-error', isError);
  $('status').textContent = message;
}

const fields = {
  enabled: value => { enabled.checked = value; },
  mode: value => { mode.value = value; },
  limit: value => { scope.value = String(value); },
};
const pending = new Map();
const errors = new Map();
let saved;

function updateStatus() {
  const error = errors.values().next().value;
  if (error) showStatus('未保存。' + error, true);
  else showStatus('');
  form.setAttribute('aria-busy', String(pending.size > 0));
}

request({ type: 'INFO' }).then(({ config, tabId, pageUrl, title }) => {
  if (!config) {
    showStatus('请在 ChatGPT 对话中打开设置。');
    return;
  }
  context = { tabId, pageUrl };
  $('conversation').textContent = $('conversation').title = title;
  document.querySelector('.switch-row').hidden = false;
  saved = config;
  for (const [name, apply] of Object.entries(fields)) apply(config[name]);
  enabled.disabled = false;
  displayMode();
  updateStatus();
}).catch(error => showStatus(error.message, true));

form.addEventListener('submit', event => event.preventDefault());
form.addEventListener('change', async ({ target }) => {
  const name = target === enabled ? 'enabled' : target.name === 'scope' ? 'limit' : 'mode';
  const value = { enabled: enabled.checked, mode: mode.value, limit: Number(scope.value) }[name];
  // Hand each edit to the worker immediately, even if the popup closes next.
  const write = request({ type: 'PREFS', ...context, [name]: value });
  pending.set(name, write);
  errors.delete(name);
  displayMode();
  updateStatus();
  try {
    await write;
    saved[name] = value;
  } catch (error) {
    if (pending.get(name) === write) {
      fields[name](saved[name]);
      errors.set(name, error.message);
      displayMode();
    }
  } finally {
    if (pending.get(name) === write) pending.delete(name);
    updateStatus();
  }
});

$('timing').addEventListener('toggle', async () => {
  if (!$('timing').open) return;
  try {
    const { timings } = await request({ type: 'TRANSFER_TIMINGS' });
    $('timing-log').textContent = timings.map(entry => {
      const { at, started, sent, target, ready, pasted, finished } = entry;
      const duration = (from, to) => from === undefined || to === undefined ? '—' : (to - from) + ' ms';
      const time = new Date(at).toLocaleTimeString();
      return [
        time + (entry.explicit ? ' 点击' : ' 复制') + (entry.ok ? '' : ' · 未完成'),
        '准备 ' + duration(started, sent) + ' · 通信 ' + duration(sent, at),
        '找右侧 ' + duration(at, target) + ' · 就绪 ' + duration(target, ready),
        '填入往返 ' + duration(ready, pasted) + ' · 编辑器 ' + duration(0, entry.editorMs),
        ...(entry.insertMs === undefined ? [] : [
          entry.characters + ' 字符 · 读草稿 ' + duration(0, entry.readMs) + ' · 聚焦 ' + duration(0, entry.focusMs),
          '设选区 ' + duration(0, entry.selectionMs) + ' · 插入 ' + duration(0, entry.insertMs),
          '定位光标 ' + duration(0, entry.caretMs) + ' · 校验 ' + duration(0, entry.verifyMs)
        ]),
        '切焦点 ' + duration(pasted, finished),
        '到填入 ' + duration(started, pasted)
      ].join('\n');
    }).join('\n\n') || '本次 Chrome 会话还没有传输记录。';
  } catch (error) {
    $('timing-log').textContent = error.message;
  }
});

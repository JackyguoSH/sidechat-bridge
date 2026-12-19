const isChat = url => { try { return new URL(url).origin === 'https://chatgpt.com'; } catch { return false; } };
const key = url => { const u = new URL(url); return u.origin + u.pathname.replace(/\/$/, ''); };
const scriptFiles = ['bridge-core.js', 'dom-adapter.js', 'content.js'];
const connecting = new Map();
const creating = new Map();
const nameKey = targetId => 'sidechatName:' + targetId;
async function createSidechat(source) {
  const identity = source.id + ':' + key(source.url);
  if (creating.has(identity)) return creating.get(identity);
  const promise = (async () => {
    const current = await chrome.tabs.get(source.id);
    if (key(current.url) !== key(source.url)) throw new Error('主对话已切换，请重新选择文字。');
    const existing = await resolve(current);
    if (existing) return existing;
    if (typeof chrome.tabs.createSplit !== 'function') throw new Error('自动原生分屏需要 Chrome 155 或更高版本。内容已在剪贴板，可手动分屏后继续。');
    const title = (source.title || '当前对话').replace(/\s*[-–—|]\s*ChatGPT$/i, '').trim().slice(0, 180) + '_sidechat';
    const target = await chrome.tabs.create({ windowId: source.windowId, splitWithTabId: source.id, url: 'https://chatgpt.com/', active: true, pinned: !!source.pinned });
    // Only metadata is stored. Drafts and conversation text stay in the native pages.
    await chrome.storage.session.set({
      [nameKey(target.id)]: { title, initialUrl: 'https://chatgpt.com', conversationUrl: null, renamed: false }
    });
    return target;
  })();
  creating.set(identity, promise);
  try { return await promise; } finally { creating.delete(identity); }
}
async function waitForComposer(tabId, source) {
  const until = Date.now() + 25000;
  while (Date.now() < until) {
    await requireEnabled(source);
    const tab = await chrome.tabs.get(tabId);
    if ((!isChat(tab.url) && !isChat(tab.pendingUrl)) || tab.windowId === undefined) throw new Error('侧聊页面已关闭或离开 ChatGPT。');
    try {
      await connectPage(tabId);
      const ready = await chrome.tabs.sendMessage(tabId, { type: 'SIDEBRIDGE_PING' });
      if (ready?.editorReady) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('侧聊已打开，但输入框尚未就绪。页面加载完成后再点一次即可；内容保留在剪贴板。');
}
async function connectPage(tabId) {
  if (connecting.has(tabId)) return connecting.get(tabId);
  const promise = (async () => {
    const version = chrome.runtime.getManifest().version;
    const alive = await chrome.tabs.sendMessage(tabId, { type: 'SIDEBRIDGE_PING' }).catch(() => null);
    if (alive?.ok && alive.version === version) return;
    const tab = await chrome.tabs.get(tabId);
    if (!isChat(tab.url)) throw new Error('接收页已离开 ChatGPT。');
    // Connect an already-open page without a navigation, preserving its live draft.
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: scriptFiles });
    const ready = await chrome.tabs.sendMessage(tabId, { type: 'SIDEBRIDGE_PING' });
    if (!ready?.ok || ready.version !== version) throw new Error('扩展脚本未能连接到右侧页面。');
  })();
  connecting.set(tabId, promise);
  try { await promise; } finally { connecting.delete(tabId); }
}
async function connectOpenPages() {
  const tabs = await chrome.tabs.query({ currentWindow: true, url: 'https://chatgpt.com/*' });
  await Promise.allSettled(tabs.filter(tab => !tab.discarded && tab.status !== 'loading').map(tab => connectPage(tab.id)));
}
const draftKey = id => 'draftPrefs:' + id;
function conversationKey(url) {
  if (!isChat(url)) return null;
  const id = new URL(url).pathname.match(/\/c\/([^/]+)\/?$/)?.[1];
  return id ? 'chatPrefs:' + id : null;
}
function scopeFor(tab) {
  return conversationKey(tab.url) || draftKey(tab.id);
}
function normalize(value = {}) {
  return {
    enabled: value.enabled ?? (value.mode !== 'native'),
    mode: value.mode === 'replace' ? 'replace' : 'both',
    limit: value.limit ?? 6
  };
}
async function prefs(tab) {
  const chat = conversationKey(tab.url);
  const name = chat || draftKey(tab.id);
  const area = chat ? chrome.storage.local : chrome.storage.session;
  const entry = (await area.get(name))[name];
  if (entry && (chat || entry.url === key(tab.url))) return normalize(entry);
  // Read pre-upgrade preferences only as a fixed starting point.
  return normalize((await chrome.storage.local.get('prefs')).prefs);
}
async function requireEnabled(tab) {
  if (!(await prefs(tab)).enabled) throw new Error('此对话已关闭 Sidechat。');
}
async function resolve(source) {
  if (Number.isInteger(source.splitViewId) && source.splitViewId >= 0) {
    const peers = (await chrome.tabs.query({ windowId: source.windowId, url: 'https://chatgpt.com/*' }))
      .filter(tab => tab.id !== source.id && tab.splitViewId === source.splitViewId);
    if (peers.length !== 1) throw new Error('请在分屏的另一侧打开 ChatGPT。');
    return peers[0];
  }
  return null;
}
const timingKey = 'transferTimings';
let timingWrites = Promise.resolve();
function recordTiming(timing) {
  timingWrites = timingWrites.then(async () => {
    const { [timingKey]: recent = [] } = await chrome.storage.session.get(timingKey);
    await chrome.storage.session.set({ [timingKey]: [timing, ...recent].slice(0, 12) });
  }).catch(() => {});
  return timingWrites;
}
// Serialize partial edits here so closing a popup cannot discard its queued changes.
let preferenceWrites = Promise.resolve();
function enqueueEdit(edit) {
  const write = preferenceWrites.then(edit);
  preferenceWrites = write.catch(() => {});
  return write;
}
async function savePrefs(message) {
  const tab = await chrome.tabs.get(message.tabId);
  if (!isChat(tab.url) || key(tab.url) !== message.pageUrl) throw new Error('对话已切换，请重新打开设置。');
  const previous = await prefs(tab);
  const { enabled = previous.enabled, mode = previous.mode, limit = previous.limit } = message;
  if (typeof enabled !== 'boolean' || !['both', 'replace'].includes(mode) ||
      ![0, 3, 6, 20].includes(limit)) throw new Error('无效设置。');
  const config = { enabled, mode, limit };
  const chat = conversationKey(tab.url);
  if (chat) await chrome.storage.local.set({ [chat]: config });
  else await chrome.storage.session.set({ [draftKey(tab.id)]: { ...config, url: key(tab.url) } });
  return scopeFor(tab);
}
async function leaveDraft(tab, transition) {
  const name = draftKey(tab.id);
  const draft = (await chrome.storage.session.get(name))[name];
  if (!draft || draft.url !== transition.from) return;
  const chat = conversationKey(tab.url);
  if (chat && transition.sent && !(await chrome.storage.local.get(chat))[chat]) {
    await chrome.storage.local.set({ [chat]: normalize(draft) });
  }
  await chrome.storage.session.remove(name);
}
async function notifyConversation(scope) {
  const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
  await Promise.allSettled(tabs.filter(tab => scopeFor(tab) === scope)
    .map(tab => chrome.tabs.sendMessage(tab.id, { type: 'PREFS_CHANGED' })));
}
async function handle(message, sender, mark = () => {}) {
  if (message.type === 'TRANSFER_TIMINGS' && !sender.tab) {
    await timingWrites;
    const { [timingKey]: timings = [] } = await chrome.storage.session.get(timingKey);
    return { timings };
  }
  if (message.type === 'INFO') {
    if (!sender.tab) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!isChat(tab?.url)) return { config: null };
      await preferenceWrites;
      const title = tab.title?.replace(/\s*[-–—|]\s*ChatGPT$/i, '').trim();
      return { config: await prefs(tab), tabId: tab.id, pageUrl: key(tab.url),
        title: conversationKey(tab.url) ? title || '当前对话' : '新对话' };
    }
    // The content script knows the new URL immediately after a SPA navigation.
    const tab = { ...sender.tab, url: message.pageUrl || sender.tab.url };
    if (!isChat(tab.url)) throw new Error('对话无效。');
    if (message.transition && !conversationKey(message.transition.from)) {
      await enqueueEdit(() => leaveDraft(tab, message.transition));
    }
    await preferenceWrites;
    const config = await prefs(tab);
    const sidechat = config.enabled && (await chrome.storage.session.get(nameKey(tab.id)))[nameKey(tab.id)];
    return { config, sidechat: sidechat || null };
  }
  if (message.type === 'SIDECHAT_BOUND' || message.type === 'SIDECHAT_RENAMED') {
    if (!sender.tab || !isChat(sender.tab.url)) throw new Error('侧聊页面无效。');
    const tab = await chrome.tabs.get(sender.tab.id), name = nameKey(tab.id);
    await requireEnabled(tab);
    const metadata = (await chrome.storage.session.get(name))[name];
    if (!metadata || !/\/c\/[^/]+$/.test(new URL(tab.url).pathname) || key(tab.url) !== message.url) throw new Error('侧聊会话已变化。');
    if (metadata.conversationUrl && metadata.conversationUrl !== message.url) throw new Error('不会更改其他会话的名称。');
    if (message.type === 'SIDECHAT_BOUND') metadata.conversationUrl = message.url;
    else { if (!metadata.conversationUrl) throw new Error('会话尚未绑定。'); metadata.renamed = true; }
    await chrome.storage.session.set({ [name]: metadata });
    return { sidechat: metadata };
  }
  if (message.type === 'PREFS') {
    if (sender.tab) throw new Error('请通过扩展设置调整。');
    const scope = await enqueueEdit(() => savePrefs(message));
    await notifyConversation(scope);
    return {};
  }
  if (message.type === 'TRANSFER') {
    if (!sender.tab || !isChat(sender.tab.url)) throw new Error('请从 ChatGPT 页面复制。');
    const source = await chrome.tabs.get(sender.tab.id);
    if (key(source.url) !== message.sourceUrl) throw new Error('主对话刚刚切换，请重新选择文字。');
    if (typeof message.text !== 'string' || !message.text.trim() || message.text.length > 60000) throw new Error('复制内容为空或过长。');
    await preferenceWrites;
    await requireEnabled(source);
    let receiver = await resolve(source);
    if (!receiver && message.createIfNeeded === true) receiver = await createSidechat(source);
    if (!receiver) throw new Error('无法确定分屏的另一侧。');
    mark('target');
    let target = await chrome.tabs.get(receiver.id);
    if (source.id === target.id || target.windowId !== source.windowId) throw new Error('接收页无效，请重新选择。');
    const metadata = (await chrome.storage.session.get(nameKey(target.id)))[nameKey(target.id)];
    if (metadata) {
      await waitForComposer(target.id, source);
      await requireEnabled(source);
      await chrome.tabs.sendMessage(target.id, { type: 'SIDECHAT_CONFIG', sidechat: metadata });
    } else await connectPage(target.id).catch(() => { throw new Error('内容已复制，但右侧未能自动连接。请直接在那里粘贴，或检查扩展的网站访问权限。'); });
    const [current, peer] = await Promise.all([chrome.tabs.get(source.id), chrome.tabs.get(target.id)]);
    if (key(current.url) !== message.sourceUrl) throw new Error('主对话已切换，请重新选择文字。');
    if (!Number.isInteger(current.splitViewId) || current.splitViewId < 0 ||
        current.splitViewId !== peer.splitViewId || current.windowId !== peer.windowId ||
        !isChat(peer.url) || (isChat(target.url) && key(peer.url) !== key(target.url))) {
      throw new Error('分屏已变化，请重新选择文字。');
    }
    target = peer;
    await preferenceWrites;
    const [from, to] = await Promise.all([prefs(current), prefs(target)]);
    if (!from.enabled || !to.enabled) throw new Error('请先在' + (!from.enabled ? '当前' : '另一侧') + '对话启用 Sidechat。');
    mark('ready');
    const result = await chrome.tabs.sendMessage(target.id, { type: 'PASTE_CONTEXT', text: message.text, expectedUrl: key(target.url) }).catch(() => { throw new Error('右侧刚刚发生变化，请重新复制；剪贴板中保留完整内容。'); });
    if (!result?.ok) throw new Error(result?.error || '右侧未确认填入，请手动粘贴剪贴板内容。');
    mark('pasted');
    if (Number.isSafeInteger(result.editorMs)) mark('editorMs', result.editorMs);
    mark('characters', message.text.length);
    for (const stage of ['read', 'focus', 'selection', 'insert', 'caret', 'verify']) {
      const elapsed = result.editorStages?.[stage];
      if (Number.isSafeInteger(elapsed) && elapsed >= 0) mark(stage + 'Ms', elapsed);
    }
    // Keyboard input must go to the receiving pane, even when the copy began on the left.
    if (!(await prefs(source)).enabled) return {};
    await chrome.tabs.update(target.id, { active: true });
    const focused = await chrome.tabs.sendMessage(target.id, { type: 'FOCUS_COMPOSER_END', expectedUrl: key(target.url) });
    if (!focused?.ok) throw new Error(focused?.error || '已填入右侧，请点击输入框继续输入。');
    return { targetTitle: target.title || 'ChatGPT', alreadyPresent: result.alreadyPresent || false };
  }
  throw new Error('未知请求。');
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const received = Date.now();
  const timing = { at: received, explicit: message.createIfNeeded === true };
  for (const field of ['started', 'sent']) {
    const value = message[field];
    if (Number.isSafeInteger(value) && value <= received && value >= received - 60000) {
      timing[field] = value;
    }
  }
  const mark = (stage, value = Date.now()) => { timing[stage] = value; };
  handle(message, sender, mark)
    .then(result => ({ ok: true, ...result }), error => ({ ok: false, error: error.message }))
    .then(async result => {
      if (message.type === 'TRANSFER' && sender.tab && isChat(sender.tab.url)) {
        mark('finished');
        timing.ok = result.ok;
        await recordTiming(timing);
      }
      respond(result);
    });
  return true;
});
chrome.runtime.onInstalled.addListener(() => { connectOpenPages().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { connectOpenPages().catch(() => {}); });
// Reconnect already-open pages when the user returns after an extension update.
// This does not navigate/reload pages or change drafts, focus, or tab selection.
chrome.tabs.onActivated?.addListener(({ tabId }) => { connectPage(tabId).catch(() => {}); });
chrome.windows?.onFocusChanged?.addListener(windowId => {
  if (windowId < 0) return;
  chrome.tabs.query({ windowId, highlighted: true, url: 'https://chatgpt.com/*' })
    .then(tabs => Promise.allSettled(tabs.map(tab => connectPage(tab.id))))
    .catch(() => {});
});
chrome.tabs.onRemoved.addListener(tabId => {
  chrome.storage.session.remove([nameKey(tabId), draftKey(tabId)]).catch(() => {});
});

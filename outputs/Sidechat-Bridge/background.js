const isChat = url => { try { return new URL(url).origin === 'https://chatgpt.com'; } catch { return false; } };
const key = url => { const u = new URL(url); return u.origin + u.pathname.replace(/\/$/, ''); };
const scriptFiles = ['bridge-core.js', 'dom-adapter.js', 'content.js'];
const connecting = new Map();
const creating = new Map();
const pairKey = sourceId => 'sidechatPair:' + sourceId;
const nameKey = targetId => 'sidechatName:' + targetId;
async function savedPair(source) {
  const name = pairKey(source.id);
  const pair = (await chrome.storage.session.get(name))[name];
  if (!pair || pair.sourceUrl !== key(source.url)) return null;
  const tab = await chrome.tabs.get(pair.targetId).catch(() => null);
  return tab && isChat(tab.url) && tab.windowId === source.windowId ? tab : null;
}
async function createSidechat(source) {
  const identity = source.id + ':' + key(source.url);
  if (creating.has(identity)) return creating.get(identity);
  const promise = (async () => {
    const existing = await savedPair(source);
    if (existing) return existing;
    if (typeof chrome.tabs.createSplit !== 'function') throw new Error('自动原生分屏需要 Chrome 155 或更高版本。内容已在剪贴板，可手动分屏后继续。');
    if (Number.isInteger(source.splitViewId) && source.splitViewId >= 0) throw new Error('当前页已有分屏，请先在扩展设置中选择对应的 ChatGPT 接收页。');
    const title = (source.title || '当前对话').replace(/\s*[-–—|]\s*ChatGPT$/i, '').trim().slice(0, 180) + '_sidechat';
    const target = await chrome.tabs.create({ windowId: source.windowId, splitWithTabId: source.id, url: 'https://chatgpt.com/', active: true, pinned: !!source.pinned });
    // Only metadata is stored. Drafts and conversation text stay in the native pages.
    await chrome.storage.session.set({
      [pairKey(source.id)]: { sourceUrl: key(source.url), targetId: target.id },
      [nameKey(target.id)]: { title, initialUrl: 'https://chatgpt.com', conversationUrl: null, renamed: false }
    });
    return target;
  })();
  creating.set(identity, promise);
  try { return await promise; } finally { creating.delete(identity); }
}
async function waitForComposer(tabId) {
  const until = Date.now() + 25000;
  while (Date.now() < until) {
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
async function prefs() {
  const [local, session] = await Promise.all([chrome.storage.local.get('prefs'), chrome.storage.session.get('receiverId')]);
  return { autoCopy: true, limit: 6, ...local.prefs, receiverId: session.receiverId || null };
}
async function resolve(source, config, explicit = false) {
  // An explicit selection action is directional: use the other native split
  // pane regardless of tab order or which pane was previously the receiver.
  if (explicit && !config.receiverId && Number.isInteger(source.splitViewId) && source.splitViewId >= 0) {
    const peers = (await chrome.tabs.query({ windowId: source.windowId, url: 'https://chatgpt.com/*' }))
      .filter(tab => tab.id !== source.id && tab.splitViewId === source.splitViewId);
    if (peers.length === 1) return { role: 'source', target: peers[0], reason: '使用当前分屏的另一侧。' };
  }
  if (source.id === config.receiverId) return { role: 'receiver', target: null, reason: '当前页是右侧接收页，复制保持原样。' };
  const metadata = (await chrome.storage.session.get(nameKey(source.id)))[nameKey(source.id)];
  if (metadata) return { role: 'receiver', target: null, reason: '当前页是扩展创建的侧聊，复制保持原样。' };
  const pair = await savedPair(source);
  const tabs = await chrome.tabs.query({ windowId: source.windowId, url: 'https://chatgpt.com/*' });
  if (config.receiverId) {
    const target = tabs.find(tab => tab.id === config.receiverId);
    if (!target && pair) return { role: 'source', target: pair, reason: '复用当前主对话的侧聊。' };
    if (!target) return { role: 'source', target: null, reason: '指定的接收页已关闭或不在当前窗口，请点击扩展图标重新选择。' };
    return { role: 'source', target, reason: '使用你指定的接收标签页。' };
  }
  if (pair) return { role: 'source', target: pair, reason: '复用当前主对话的侧聊。' };
  const peers = Number.isInteger(source.splitViewId) && source.splitViewId >= 0 ? tabs.filter(tab => tab.splitViewId === source.splitViewId) : [];
  const candidates = peers.length === 2 ? peers : tabs.length === 2 ? tabs : [];
  if (candidates.length !== 2) return { role: 'source', target: null, reason: '无法确定右侧页面。内容仍可复制，请点击扩展图标指定接收页。' };
  const ordered = candidates.slice().sort((a, b) => a.index - b.index);
  if (source.id !== ordered[0].id) return { role: 'receiver', target: null, reason: '自动模式把标签顺序靠后的页面视为接收页；可在扩展设置中改选。' };
  return { role: 'source', target: ordered[1], reason: peers.length === 2 ? '已识别当前分屏的接收页。' : '当前窗口只有两个 ChatGPT 标签页，使用标签顺序靠后的页面接收。' };
}
async function handle(message, sender) {
  if (message.type === 'INFO') {
    const config = await prefs();
    if (sender.tab) return { config, sidechat: (await chrome.storage.session.get(nameKey(sender.tab.id)))[nameKey(sender.tab.id)] || null, ...await resolve(await chrome.tabs.get(sender.tab.id), config) };
    const tabs = await chrome.tabs.query({ currentWindow: true, url: 'https://chatgpt.com/*' });
    return { config, tabs };
  }
  if (message.type === 'SIDECHAT_BOUND' || message.type === 'SIDECHAT_RENAMED') {
    if (!sender.tab || !isChat(sender.tab.url)) throw new Error('侧聊页面无效。');
    const tab = await chrome.tabs.get(sender.tab.id), name = nameKey(tab.id);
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
    if (![0, 6, 20].includes(message.limit) || typeof message.autoCopy !== 'boolean') throw new Error('无效设置。');
    if (message.receiverId) {
      const tab = await chrome.tabs.get(Number(message.receiverId));
      if (!isChat(tab.url)) throw new Error('接收页必须是 ChatGPT。');
    }
    await chrome.storage.local.set({ prefs: { autoCopy: message.autoCopy, limit: message.limit } });
    if (message.receiverId) await chrome.storage.session.set({ receiverId: Number(message.receiverId) });
    else await chrome.storage.session.remove('receiverId');
    const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
    await Promise.allSettled(tabs.map(tab => chrome.tabs.sendMessage(tab.id, { type: 'PREFS_CHANGED' })));
    return {};
  }
  if (message.type === 'TRANSFER') {
    if (!sender.tab || !isChat(sender.tab.url)) throw new Error('请从 ChatGPT 页面复制。');
    const source = await chrome.tabs.get(sender.tab.id);
    if (key(source.url) !== message.sourceUrl) throw new Error('主对话刚刚切换，请重新选择文字。');
    if (typeof message.text !== 'string' || !message.text.trim() || message.text.length > 60000) throw new Error('复制内容为空或过长。');
    const resolved = await resolve(source, await prefs(), message.createIfNeeded === true);
    let receiver = resolved.target;
    if (!receiver && resolved.role !== 'receiver' && message.createIfNeeded === true) receiver = await createSidechat(source);
    if (!receiver) throw new Error(resolved.reason + ' 点击“在侧边聊天中提问”可自动创建侧聊。');
    let target = await chrome.tabs.get(receiver.id);
    if (source.id === target.id || target.windowId !== source.windowId) throw new Error('接收页无效，请重新选择。');
    const metadata = (await chrome.storage.session.get(nameKey(target.id)))[nameKey(target.id)];
    if (metadata) {
      await waitForComposer(target.id);
      await chrome.tabs.sendMessage(target.id, { type: 'SIDECHAT_CONFIG', sidechat: metadata });
    } else await connectPage(target.id).catch(() => { throw new Error('内容已复制，但右侧未能自动连接。请直接在那里粘贴，或检查扩展的网站访问权限。'); });
    if (key((await chrome.tabs.get(source.id)).url) !== message.sourceUrl) throw new Error('主对话刚刚切换，侧聊已保留，请重新选择文字。');
    target = await chrome.tabs.get(target.id);
    const result = await chrome.tabs.sendMessage(target.id, { type: 'PASTE_CONTEXT', text: message.text, expectedUrl: key(target.url) }).catch(() => { throw new Error('右侧刚刚发生变化，请重新复制；剪贴板中保留完整内容。'); });
    if (!result?.ok) throw new Error(result?.error || '右侧未确认填入，请手动粘贴剪贴板内容。');
    // Keyboard input must go to the receiving pane, even when the copy began on the left.
    await chrome.tabs.update(target.id, { active: true });
    const focused = await chrome.tabs.sendMessage(target.id, { type: 'FOCUS_COMPOSER_END', expectedUrl: key(target.url) });
    if (!focused?.ok) throw new Error(focused?.error || '已填入右侧，请点击输入框继续输入。');
    return { targetTitle: target.title || 'ChatGPT', alreadyPresent: result.alreadyPresent || false };
  }
  throw new Error('未知请求。');
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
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
  chrome.storage.session.remove([pairKey(tabId), nameKey(tabId)]).catch(() => {});
});

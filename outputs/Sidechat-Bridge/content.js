(() => {
  const version = chrome.runtime.getManifest().version;
  if (globalThis.__sidechatCopyController?.version === version) return;
  globalThis.__sidechatCopyController?.dispose();
  document.querySelectorAll('#sidechat-bridge,[data-sidechat-native-action]').forEach(node => node.remove());
  const lifecycle = new AbortController();
  const on = (target, name, listener, options = {}) => target.addEventListener(name, listener, { ...options, signal: lifecycle.signal });
  const dom = SidechatDOM, core = SidechatCore;
  let info = null, forcedCopy = null, handledCopy = false, toastTimer, fallbackTimer, nativeAction, menuObserver;
  let lastCapture = null, mounted = true, dismissed = false, pointerHeld = false, nativeMerged = false;
  let sidechat = null, sentDraft = null, nameTimer, titleObserver, naming = false, renameAttempts = 0, lastInteraction = 0;
  let promotionTimer;
  const host = document.createElement('div'); host.id = 'sidechat-bridge';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    :host{all:initial;font:14px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--text-primary,#0d0d0d)} [hidden]{display:none!important}
    #menu{position:fixed;z-index:2147483646;border:1px solid var(--border-light,#e5e5e5);border-radius:8px;background:var(--bg-elevated-secondary,#fff);box-shadow:0 4px 12px #00000012;white-space:nowrap;overflow:hidden}
    #copy{font:inherit;font-weight:400;cursor:pointer;background:transparent;color:inherit;border:0;border-radius:0;height:28px;padding:0 7px;white-space:nowrap}#copy:hover{background:var(--bg-primary-ghost-hover,#f5f5f5)}#copy:focus-visible{outline:2px solid #9a9a9a;outline-offset:-2px}
    #toast{position:fixed;z-index:2147483647;bottom:24px;left:50%;transform:translateX(-50%);max-width:min(85vw,560px);padding:10px 16px;background:#292929;color:#fff;border-radius:10px;box-shadow:0 3px 20px #0002;white-space:pre-wrap;font-size:12px;line-height:1.6}
    :host([data-dark]) #menu{background:#303030;color:#ececec;border-color:#4a4a4a}:host([data-dark]) #copy:hover{background:#3b3b3b}
    </style><div id="menu" hidden><button id="copy" title="复制引用与前文到右侧原生输入框，由你发送">在侧边聊天中提问</button></div><div id="toast" hidden role="status" aria-live="polite"></div>`;
  document.documentElement.append(host);
  const $ = id => shadow.getElementById(id);
  const controller = { version, dispose() {
    if (!mounted) return;
    mounted = false; lifecycle.abort();
    menuObserver?.disconnect(); nativeAction?.remove(); host.remove();
    dom.restoreSubscriptionPrompts();
    titleObserver?.disconnect(); clearTimeout(nameTimer);
    clearTimeout(promotionTimer);
    clearTimeout(toastTimer); clearTimeout(fallbackTimer);
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch {}
    if (globalThis.__sidechatCopyController === controller) delete globalThis.__sidechatCopyController;
  } };
  globalThis.__sidechatCopyController = controller;
  function isAlive() {
    if (!mounted) return false;
    try { if (chrome.runtime.id) return true; } catch {}
    controller.dispose(); return false;
  }
  const call = async message => {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.ok) throw new Error(result?.error || '扩展连接失效，请刷新两个 ChatGPT 页面。');
    return result;
  };
  function toast(text) {
    $('toast').textContent = text; $('toast').hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6500);
  }
  function queuePromotionDismissal(delay = 80) {
    if (!mounted || promotionTimer) return;
    promotionTimer = setTimeout(() => {
      promotionTimer = null;
      if (isAlive()) { const retry = dom.dismissSubscriptionPrompts(); if (retry) queuePromotionDismissal(retry); }
    }, delay);
  }
  async function refresh() { try { info = await call({ type: 'INFO' }); configureName(info.sidechat); } catch { info = null; } }
  function configureName(config) {
    sidechat = config;
    if (!sidechat) return;
    if (!titleObserver) {
      titleObserver = new MutationObserver(queueName);
      titleObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
    }
    queueName();
  }
  function queueName() {
    if (!mounted || !sidechat || nameTimer) return;
    nameTimer = setTimeout(() => { nameTimer = null; updateName().catch(() => {}); }, 200);
  }
  async function updateName() {
    if (!mounted || !sidechat || naming) return;
    const url = core.pageKey(location.href);
    if (!sidechat.conversationUrl && url !== sidechat.initialUrl) {
      // Bind only after this page's user sent the matching draft, never after a history click.
      const firstUser = dom.entries().entries.find(entry => entry.role === 'user');
      const normalize = text => text.replace(/\s+/g, '');
      if (!sentDraft || Date.now() - sentDraft.at > 90000 || !/\/c\/[^/]+$/.test(location.pathname) || !firstUser || normalize(dom.text(firstUser.node)) !== normalize(sentDraft.text)) return;
      sidechat = (await call({ type: 'SIDECHAT_BOUND', url })).sidechat;
      sentDraft = null;
    }
    if (url !== (sidechat.conversationUrl || sidechat.initialUrl)) return;
    if (document.title !== sidechat.title) document.title = sidechat.title;
    if (!sidechat.conversationUrl || sidechat.renamed || dom.generating() || renameAttempts >= 2 || !document.hasFocus()) return;
    if (Date.now() - lastInteraction < 1800) { queueName(); return; }
    if (document.querySelector('[role="menu"],[role="dialog"]')) return;
    naming = true; renameAttempts++;
    const before = document.activeElement, draft = dom.editor(), text = draft && dom.editorText(draft);
    const attempt = new AbortController();
    const cancel = event => { if (event.isTrusted) attempt.abort(); };
    for (const name of ['pointerdown', 'keydown']) document.addEventListener(name, cancel, { capture: true, signal: attempt.signal });
    const abort = () => attempt.abort(); lifecycle.signal.addEventListener('abort', abort, { once: true });
    try {
      if (await dom.renameConversation(sidechat.title, url, attempt.signal)) sidechat = (await call({ type: 'SIDECHAT_RENAMED', url })).sidechat;
      else if (!attempt.signal.aborted) toast('标签页已命名为 ' + sidechat.title + '。网页暂未提供可用的重命名入口，可在原生“更多”菜单中修改聊天名称。');
      if (!attempt.signal.aborted && before === draft && draft?.isConnected && dom.editorText(draft) === text) await dom.focusComposerEnd();
    } finally { attempt.abort(); lifecycle.signal.removeEventListener('abort', abort); naming = false; }
  }
  function noteSend() {
    if (!sidechat || sidechat.conversationUrl || core.pageKey(location.href) !== sidechat.initialUrl) return;
    const node = dom.editor(), text = node && dom.editorText(node).trim();
    if (text) sentDraft = { text, at: Date.now() };
    queueName();
  }
  on(document, 'click', event => {
    if (event.isTrusted && event.target.closest?.('button[data-testid="send-button"],button[aria-label="发送"],button[aria-label="Send prompt"]')) noteSend();
  }, { capture: true });
  on(document, 'keydown', event => {
    if (!event.isTrusted) return;
    lastInteraction = Date.now();
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && (event.target === dom.editor() || dom.editor()?.contains(event.target))) noteSend();
  }, { capture: true });
  on(window, 'popstate', queueName);
  function capture() {
    if (!isAlive()) return null;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return null;
    const nearest = node => node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    const a = nearest(selection.anchorNode), b = nearest(selection.focusNode);
    if (!a || !b || [a,b].some(node => node.closest('nav,header,footer,textarea,button,[contenteditable="true"],#sidechat-bridge'))) return null;
    const active = document.activeElement;
    if (active?.matches('textarea,input,button,[role="button"],[contenteditable="true"]')) return null;
    const root = dom.root();
    if (!root.contains(a) || !root.contains(b)) return null;
    const range = selection.getRangeAt(0);
    let text = selection.toString().trim();
    let rect = range.getBoundingClientRect();
    const formula = a.closest('.katex');
    // KaTeX box/layout spans can produce an empty, zero-size DOM range even
    // while ChatGPT shows its native selection menu for the formula.
    if (formula && formula === b.closest('.katex') && (!text || !rect.width || !rect.height)) {
      text = dom.text(formula);
      rect = formula.getBoundingClientRect();
    }
    if (!text) return null;
    let endNode = range.endContainer;
    if (endNode.nodeType === Node.ELEMENT_NODE && range.endOffset > 0) endNode = endNode.childNodes[range.endOffset - 1] || endNode;
    return { text, endNode, range: range.cloneRange(), rect, url: core.pageKey(location.href) };
  }
  function bundle(remember = false) {
    const selected = capture() || (remember && lastCapture?.url === core.pageKey(location.href) ? lastCapture : null);
    if (!selected) throw new Error('请先选中主对话里的文字。');
    const result = core.buildTransfer({ ...dom.snapshot(selected, info?.config.limit ?? 6), title: document.title, url: selected.url });
    return { ...result, sourceUrl: selected.url };
  }
  async function forward(data, copied = true) {
    hideMenu();
    try {
      await call({ type: 'TRANSFER', text: data.text, sourceUrl: data.sourceUrl, createIfNeeded: data.createIfNeeded === true });
    } catch (error) { toast((copied ? '内容已复制。' : '') + error.message); }
  }
  on(document, 'copy', event => {
    if (!isAlive()) return;
    if (!forcedCopy && (!info?.config.autoCopy || info.role === 'receiver')) return;
    let data;
    try { data = forcedCopy || bundle(); }
    catch (error) { if (capture()) toast('本次保持普通复制：' + error.message); return; }
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', data.text);
    event.preventDefault(); handledCopy = true;
    forward(data);
  });
  on($('menu'), 'mousedown', event => event.preventDefault());
  async function clickCopy(event) {
    event?.stopPropagation();
    let data;
    try { data = bundle(true); } catch (error) { toast(error.message); return; }
    data.createIfNeeded = true;
    forcedCopy = data; handledCopy = false;
    try { document.execCommand('copy'); } catch {}
    forcedCopy = null;
    if (handledCopy) return;
    // The relay can still fill the target if this browser denies clipboard writing.
    let copied = false;
    // Clipboard permission/UI can stall independently of the native composer.
    // Start the transfer immediately; copying remains a best-effort fallback.
    const writing = navigator.clipboard.writeText(data.text).then(() => { copied = true; }).catch(() => {});
    forward(data, copied);
    await writing;
  }
  on($('copy'), 'click', clickCopy);
  function hideMenu() {
    dismissed = true; clearTimeout(fallbackTimer);
    $('menu').hidden = true; if (nativeAction) nativeAction.hidden = true;
  }
  function syncMenuTheme(selected) {
    // Rendered colors also cover themes applied without ChatGPT's `dark` class.
    let node = selected.range.startContainer;
    if (node.nodeType !== Node.ELEMENT_NODE) node = node.parentElement;
    const foreground = getComputedStyle(node).color;
    for (; node; node = node.parentElement) {
      const channels = getComputedStyle(node).backgroundColor.match(/[\d.]+/g)?.map(Number);
      if (!channels || (channels.length === 4 && channels[3] < 0.95)) continue;
      const brightness = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      host.toggleAttribute('data-dark', brightness < 128);
      return;
    }
    const channels = foreground.match(/[\d.]+/g)?.map(Number);
    const lightText = channels && channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 160;
    host.toggleAttribute('data-dark', lightText || getComputedStyle(document.documentElement).colorScheme === 'dark' || document.documentElement.classList.contains('dark'));
  }
  function placeMenu(selected, allowFallback = false) {
    if (!mounted || dismissed || pointerHeld) return;
    const askLabel = /^(?:向\s*ChatGPT\s*提问|(?:询问|詢問)\s*ChatGPT|Ask\s*ChatGPT)$/i;
    const native = [...document.querySelectorAll('button,[role="button"]')].find(button =>
      !button.hasAttribute('data-sidechat-native-action') &&
      !button.closest('form,nav,header,footer,[contenteditable="true"],[aria-hidden="true"]') &&
      [button.getAttribute('aria-label'), button.textContent].some(label => askLabel.test(label?.trim() || '')) &&
      button.getClientRects().length && getComputedStyle(button).visibility === 'visible');
    if (native?.parentElement) {
      if (!nativeAction) {
        nativeAction = document.createElement('button'); nativeAction.type = 'button';
        nativeAction.setAttribute('data-sidechat-native-action', '');
        nativeAction.textContent = '在侧边聊天中提问';
        nativeAction.title = '复制引用与前文到右侧原生输入框，由你发送';
        on(nativeAction, 'pointerdown', event => { event.preventDefault(); event.stopPropagation(); });
        on(nativeAction, 'mousedown', event => { event.preventDefault(); event.stopPropagation(); });
        on(nativeAction, 'click', clickCopy);
      }
      if (nativeAction.parentElement !== native.parentElement) {
        nativeAction.className = native.className;
        const style = getComputedStyle(native);
        Object.assign(nativeAction.style, { font: style.font, height: style.height, fontWeight: '400', borderInlineStart: '1px solid ' + getComputedStyle(native.parentElement).borderColor, paddingInline: '8px' });
        native.parentElement.append(nativeAction);
      }
      nativeMerged = true;
      nativeAction.hidden = false; $('menu').hidden = true;
      return;
    }
    if (nativeAction) nativeAction.hidden = true;
    // A native toolbar closing must not turn into a standalone fallback for its old selection.
    if (nativeMerged || (!allowFallback && $('menu').hidden)) { $('menu').hidden = true; return; }
    syncMenuTheme(selected);
    const menu = $('menu'); menu.hidden = false;
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(innerWidth - width - 8, selected.rect.left + Math.min(selected.rect.width, 450) / 2 - width / 2)) + 'px';
    // Leave the space above the selection to ChatGPT's toolbar.
    const below = selected.rect.bottom + 7;
    menu.style.top = Math.max(6, below + height + 6 <= innerHeight ? below : selected.rect.top - height - 7) + 'px';
  }
  function showMenu() {
    if (pointerHeld) return;
    const selected = capture();
    if (!selected) { hideMenu(); return; }
    const a = selected.range, b = lastCapture?.range;
    if (!b || a.startContainer !== b.startContainer || a.startOffset !== b.startOffset || a.endContainer !== b.endContainer || a.endOffset !== b.endOffset) nativeMerged = false;
    dismissed = false;
    lastCapture = selected;
    placeMenu(selected);
    clearTimeout(fallbackTimer);
    if (!nativeMerged) fallbackTimer = setTimeout(() => { const current = capture(); if (current) placeMenu(current, true); }, 120);
    refresh();
  }
  on(document, 'pointerdown', event => {
    if (!event.composedPath().includes(host) && !event.composedPath().includes(nativeAction)) { pointerHeld = true; hideMenu(); }
  }, { capture: true });
  on(document, 'pointercancel', () => { pointerHeld = false; hideMenu(); });
  on(document, 'mouseup', event => { pointerHeld = false; if (!event.composedPath().includes(host) && !event.composedPath().includes(nativeAction)) showMenu(); });
  on(document, 'keyup', event => { if (event.key === 'Escape') hideMenu(); else if (event.key === 'Shift' || event.shiftKey) showMenu(); });
  on(document, 'selectionchange', () => {
    if (!capture()) { hideMenu(); return; }
    if (!pointerHeld) showMenu();
  });
  on(document, 'scroll', event => { if (!event.composedPath().includes(host)) hideMenu(); }, { capture: true });
  on(window, 'resize', hideMenu);
  on(window, 'focus', refresh);
  menuObserver = new MutationObserver(records => {
    if (!isAlive()) return;
    if (records.every(record => record.target === nativeAction || host.contains(record.target))) return;
    queuePromotionDismissal();
    queueName();
    const selected = capture();
    if (selected && !dismissed) {
      // Mutation observers run before paint: join the toolbar in the same render,
      // rather than making the native button paint alone for an extra frame.
      placeMenu(selected);
    } else if (!selected) hideMenu();
  });
  menuObserver.observe(document.body, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'role', 'data-state', 'aria-hidden', 'aria-label', 'data-sidechat-promotion-hidden'] });
  menuObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
  function onMessage(message, sender, respond) {
    if (message.type === 'SIDEBRIDGE_PING') { respond({ ok: true, version, editorReady: !!dom.editor() }); return; }
    if (message.type === 'SIDECHAT_CONFIG') { configureName(message.sidechat); respond({ ok: true }); return; }
    if (message.type === 'PREFS_CHANGED') { refresh(); hideMenu(); respond({ ok: true }); }
    if (message.type === 'PASTE_CONTEXT') {
      try {
        if (core.pageKey(location.href) !== message.expectedUrl) throw new Error('接收页刚刚切换，请重新复制。');
        const result = dom.pasteContext(message.text);
        respond({ ok: true, ...result });
      } catch (error) { respond({ ok: false, error: error.message }); }
    }
    if (message.type === 'FOCUS_COMPOSER_END') {
      if (core.pageKey(location.href) !== message.expectedUrl) { respond({ ok: false, error: '接收页刚刚切换，请检查右侧草稿。' }); return; }
      dom.focusComposerEnd().then(() => respond({ ok: true })).catch(error => respond({ ok: false, error: error.message }));
      return true;
    }
  }
  chrome.runtime.onMessage.addListener(onMessage);
  queuePromotionDismissal();
  refresh();
})();

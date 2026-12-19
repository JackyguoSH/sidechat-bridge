(() => {
  const version = chrome.runtime.getManifest().version;
  if (globalThis.__sidechatCopyController?.version === version) return;
  globalThis.__sidechatCopyController?.dispose();
  document.querySelectorAll('#sidechat-bridge,[data-sidechat-native-action]').forEach(node => node.remove());
  // A previous isolated world may have been unloaded while its toolbar was open.
  document.querySelectorAll('[data-sidechat-replaced]').forEach(node => node.removeAttribute('data-sidechat-replaced'));
  document.getElementById('sidechat-replacement-style')?.remove();
  const lifecycle = new AbortController();
  let enabled = false, refreshId = 0, renameAttempt, replaced;
  const replacementStyle = document.createElement('style');
  replacementStyle.id = 'sidechat-replacement-style';
  replacementStyle.textContent = '[data-sidechat-replaced]{display:none!important}';
  const on = (target, name, listener, options = {}) => target.addEventListener(name, event => { if (enabled) listener(event); }, { ...options, signal: lifecycle.signal });
  const dom = SidechatDOM, core = SidechatCore;
  let info = null, toastTimer, fallbackTimer, nativeAction, menuObserver;
  let lastCapture = null, mounted = true, dismissed = false, pointerHeld = false, nativeMerged = false;
  let sidechat = null, sentDraft = null, nameTimer, titleObserver, naming = false, renameAttempts = 0, lastInteraction = 0;
  let promotionTimer;
  let nativeToolbarPress = false, nativeToolbarRelease;
  const host = document.createElement('div'); host.id = 'sidechat-bridge';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    :host{all:initial;font:14px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--text-primary,#0d0d0d)} [hidden]{display:none!important}
    #menu{position:fixed;z-index:2147483646;border:1px solid var(--border-light,#e5e5e5);border-radius:8px;background:var(--bg-elevated-secondary,#fff);box-shadow:0 4px 12px #00000012;white-space:nowrap;overflow:hidden}
    #copy{font:inherit;font-weight:400;cursor:pointer;background:transparent;color:inherit;border:0;border-radius:0;height:28px;padding:0 7px;white-space:nowrap}#copy:hover{background:var(--bg-primary-ghost-hover,#f5f5f5)}#copy:focus-visible{outline:2px solid #9a9a9a;outline-offset:-2px}
    #toast{position:fixed;z-index:2147483647;bottom:24px;left:50%;transform:translateX(-50%);max-width:min(85vw,560px);padding:10px 16px;background:#292929;color:#fff;border-radius:10px;box-shadow:0 3px 20px #0002;white-space:pre-wrap;font-size:12px;line-height:1.6}
    :host([data-dark]) #menu{background:#303030;color:#ececec;border-color:#4a4a4a}:host([data-dark]) #copy:hover{background:#3b3b3b}
    </style><div id="menu" hidden><button id="copy" title="用扩展创建或复用分屏，带上引用和前文，由你发送">Sidechat</button></div><div id="toast" hidden role="status" aria-live="polite"></div>`;
  const $ = id => shadow.getElementById(id);
  const controller = { version, dispose() {
    if (!mounted) return;
    mounted = false; lifecycle.abort();
    deactivate();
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
    if (!enabled) return;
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
  function deactivate() {
    enabled = false;
    menuObserver.disconnect();
    renameAttempt?.abort();
    titleObserver?.disconnect();
    titleObserver = null;
    sidechat = sentDraft = lastCapture = null;
    clearTimeout(nameTimer); clearTimeout(promotionTimer); clearTimeout(toastTimer);
    clearTimeout(fallbackTimer); clearTimeout(nativeToolbarRelease);
    nameTimer = promotionTimer = null;
    nativeToolbarPress = pointerHeld = nativeMerged = false;
    hideMenu();
    $('toast').hidden = true;
    host.remove();
    dom.restoreSubscriptionPrompts();
  }
  let currentPage = core.pageKey(location.href), draftSendTime = 0;
  function routeChanged() {
    if (core.pageKey(location.href) !== currentPage) refresh();
  }
  async function refresh() {
    const pageUrl = core.pageKey(location.href);
    let transition;
    if (currentPage !== pageUrl) {
      transition = { from: currentPage, sent: Date.now() - draftSendTime < 90000 };
      currentPage = pageUrl;
      draftSendTime = 0;
      lastCapture = null;
      hideMenu();
    }
    const id = ++refreshId;
    let next;
    try { next = await call({ type: 'INFO', pageUrl, transition }); } catch { isAlive(); return; }
    if (!mounted || id !== refreshId) return;
    const changed = !!transition || !enabled || info?.config.mode !== next.config.mode;
    info = next;
    if (!info.config.enabled) {
      if (enabled) deactivate();
      return;
    }
    if (!enabled) {
      enabled = true;
      document.documentElement.append(host);
      observePage();
      queuePromotionDismissal();
    }
    configureName(info.sidechat);
    if (changed && !pointerHeld && !nativeToolbarPress) showMenu(false);
  }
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
      const bound = await call({ type: 'SIDECHAT_BOUND', url });
      if (!enabled || !sidechat) return;
      sidechat = bound.sidechat;
      sentDraft = null;
    }
    if (url !== (sidechat.conversationUrl || sidechat.initialUrl)) return;
    if (document.title !== sidechat.title) document.title = sidechat.title;
    if (!sidechat.conversationUrl || sidechat.renamed || dom.generating() || renameAttempts >= 2 || !document.hasFocus()) return;
    if (Date.now() - lastInteraction < 1800) { queueName(); return; }
    if (document.querySelector('[role="menu"],[role="dialog"]')) return;
    naming = true; renameAttempts++;
    const before = document.activeElement, draft = dom.editor(), text = draft && dom.editorText(draft);
    const attempt = renameAttempt = new AbortController();
    const cancel = event => { if (event.isTrusted) attempt.abort(); };
    for (const name of ['pointerdown', 'keydown']) document.addEventListener(name, cancel, { capture: true, signal: attempt.signal });
    const abort = () => attempt.abort(); lifecycle.signal.addEventListener('abort', abort, { once: true });
    try {
      if (await dom.renameConversation(sidechat.title, url, attempt.signal)) sidechat = (await call({ type: 'SIDECHAT_RENAMED', url })).sidechat;
      else if (!attempt.signal.aborted) toast('标签页已命名为 ' + sidechat.title + '。网页暂未提供可用的重命名入口，可在原生“更多”菜单中修改聊天名称。');
      if (!attempt.signal.aborted && before === draft && draft?.isConnected && dom.editorText(draft) === text) await dom.focusComposerEnd();
    } finally { attempt.abort(); renameAttempt = null; lifecycle.signal.removeEventListener('abort', abort); naming = false; }
  }
  function noteSend() {
    // Remember the gesture only, even for a paused new chat. A history click
    // must not transfer that tab's unsaved preferences to another conversation.
    if (!/\/c\/[^/]+\/?$/.test(location.pathname)) draftSendTime = Date.now();
    if (!enabled || !sidechat || sidechat.conversationUrl || core.pageKey(location.href) !== sidechat.initialUrl) return;
    const node = dom.editor(), text = node && dom.editorText(node).trim();
    if (text) sentDraft = { text, at: Date.now() };
    queueName();
  }
  document.addEventListener('click', event => {
    if (event.isTrusted && event.target.closest?.('button[data-testid="send-button"],button[aria-label="发送"],button[aria-label="Send prompt"]')) noteSend();
  }, { capture: true, signal: lifecycle.signal });
  document.addEventListener('keydown', event => {
    if (!event.isTrusted) return;
    lastInteraction = Date.now();
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && (event.target === dom.editor() || dom.editor()?.contains(event.target))) noteSend();
  }, { capture: true, signal: lifecycle.signal });
  // Keep navigation detection alive when this conversation is turned off.
  window.navigation?.addEventListener('currententrychange', routeChanged, { signal: lifecycle.signal });
  window.addEventListener('popstate', routeChanged, { signal: lifecycle.signal });
  window.addEventListener('pageshow', refresh, { signal: lifecycle.signal });
  function capture() {
    if (!enabled || !isAlive()) return null;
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
  function bundle() {
    const selected = capture() || (lastCapture?.url === core.pageKey(location.href) ? lastCapture : null);
    if (!selected) throw new Error('请先选中主对话里的文字。');
    const result = core.buildTransfer({ ...dom.snapshot(selected, info?.config.limit ?? 6), title: document.title, url: selected.url });
    return { ...result, sourceUrl: selected.url };
  }
  on($('menu'), 'mousedown', event => event.preventDefault());
  async function clickCopy(event) {
    if (!event.isTrusted || !enabled || !isAlive()) return;
    event.stopPropagation();
    const started = Date.now();
    let data;
    try { data = bundle(); } catch (error) { toast(error.message); return; }
    // Only this explicit action writes a backup. Never intercept ordinary copy
    // or wait for a clipboard permission prompt before filling the other pane.
    let copied = false;
    try {
      navigator.clipboard?.writeText(data.text).then(() => { copied = true; }).catch(() => {});
    } catch {}
    if (capture()) window.getSelection().removeAllRanges();
    lastCapture = null;
    hideMenu();
    try {
      await call({ type: 'TRANSFER', text: data.text, sourceUrl: data.sourceUrl,
        createIfNeeded: true, started, sent: Date.now() });
    } catch (error) { toast((copied ? '内容已复制。' : '') + error.message); }
  }
  on($('copy'), 'click', clickCopy);
  const officialSideLabel = /^(?:在(?:侧边聊天|側邊聊天|側邊對話|侧聊|側聊)中(?:提问|提問|询问|詢問)|Ask in (?:a )?side chat)$/i;
  function officialSideAction(toolbar) {
    // Only a sibling of Ask in the selection toolbar, never a Work summary card.
    return [...toolbar.children].find(node => node !== nativeAction &&
      node.matches('button,[role="button"]') && !node.matches('[hidden],[aria-hidden="true"]') &&
      [node.textContent, node.getAttribute('aria-label'), node.title].some(label =>
        officialSideLabel.test(label?.trim().replace(/\s+/g, ' ') || '')));
  }
  function replaceAction(button) {
    if (replaced === button && (!button || button.hasAttribute('data-sidechat-replaced') && replacementStyle.isConnected)) return;
    replaced?.removeAttribute('data-sidechat-replaced');
    replaced = button;
    if (button) {
      if (!replacementStyle.isConnected) document.head.append(replacementStyle);
      button.setAttribute('data-sidechat-replaced', '');
    } else replacementStyle.remove();
  }
  function detachAction() {
    nativeAction?.remove();
    replaceAction(null);
  }
  function hideMenu() {
    if (nativeToolbarPress) return;
    dismissed = true; clearTimeout(fallbackTimer);
    $('menu').hidden = true; detachAction();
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
    if (!enabled || !mounted || dismissed || pointerHeld || nativeToolbarPress) return;
    const askLabel = /^(?:向\s*ChatGPT\s*提问|(?:询问|詢問)\s*ChatGPT|Ask\s*ChatGPT)$/i;
    const isAsk = button =>
      !button.hasAttribute('data-sidechat-native-action') &&
      !button.closest('form,nav,header,footer,[contenteditable="true"],[aria-hidden="true"]') &&
      [button.getAttribute('aria-label'), button.textContent].some(label => askLabel.test(label?.trim() || '')) &&
      button.getClientRects().length && getComputedStyle(button).visibility === 'visible';
    const native = [...document.querySelectorAll('[data-selection-shortcut]')].find(isAsk) ||
      [...document.querySelectorAll('button,[role="button"]')].find(isAsk);
    if (native?.parentElement) {
      if (!nativeAction) {
        nativeAction = document.createElement('button'); nativeAction.type = 'button';
        nativeAction.setAttribute('data-sidechat-native-action', '');
        nativeAction.textContent = 'Sidechat';
        nativeAction.title = '用扩展创建或复用分屏，带上引用和前文，由你发送';
        on(nativeAction, 'pointerdown', event => { event.preventDefault(); event.stopPropagation(); });
        on(nativeAction, 'mousedown', event => { event.preventDefault(); event.stopPropagation(); });
        on(nativeAction, 'click', clickCopy);
      }
      const toolbar = native.parentElement;
      const official = info.config.mode === 'replace' ? officialSideAction(toolbar) : null;
      // Put our own button in the same slot so both adjacent dividers stay native.
      replaceAction(official || null);
      if (nativeAction.parentElement !== toolbar) {
        nativeAction.className = native.className;
        const style = getComputedStyle(native);
        Object.assign(nativeAction.style, { font: style.font, height: style.height, fontWeight: '400', paddingInline: '8px' });
      }
      if (nativeAction.parentElement !== toolbar || nativeAction.nextElementSibling !== (official || null)) {
        toolbar.insertBefore(nativeAction, official || null);
      }
      nativeMerged = true;
      // Appending the action reveals ChatGPT's last:hidden divider.
      const previous = nativeAction.previousElementSibling;
      const hasDivider = previous && !previous.matches('button,[role="button"]') &&
        previous.getBoundingClientRect().width === 1;
      const border = hasDivider || !previous ? '' : '1px solid ' + getComputedStyle(native.parentElement).borderColor;
      if (nativeAction.style.borderInlineStart !== border) nativeAction.style.borderInlineStart = border;
      $('menu').hidden = true;
      return;
    }
    detachAction();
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
  function showMenu(updateInfo = true) {
    if (pointerHeld || nativeToolbarPress) return;
    const selected = capture();
    if (!selected) { hideMenu(); return; }
    const a = selected.range, b = lastCapture?.range;
    if (!b || a.startContainer !== b.startContainer || a.startOffset !== b.startOffset || a.endContainer !== b.endContainer || a.endOffset !== b.endOffset) nativeMerged = false;
    dismissed = false;
    lastCapture = selected;
    placeMenu(selected);
    clearTimeout(fallbackTimer);
    if (!nativeMerged) fallbackTimer = setTimeout(() => { const current = capture(); if (current) placeMenu(current, true); }, 120);
    if (updateInfo) refresh();
  }
  on(document, 'pointerdown', event => {
    const path = event.composedPath();
    clearTimeout(nativeToolbarRelease);
    nativeToolbarPress = !!nativeAction?.parentElement &&
      path.includes(nativeAction.parentElement) && !path.includes(nativeAction);
    if (nativeToolbarPress) return;
    if (!path.includes(host) && !path.includes(nativeAction)) { pointerHeld = true; hideMenu(); }
  }, { capture: true });
  on(document, 'pointerup', () => {
    if (!nativeToolbarPress) return;
    // Keep the toolbar's width stable until the browser dispatches click.
    nativeToolbarRelease = setTimeout(() => {
      nativeToolbarPress = false;
      pointerHeld = false;
      showMenu();
    }, 0);
  }, { capture: true });
  on(document, 'pointercancel', () => {
    clearTimeout(nativeToolbarRelease);
    nativeToolbarPress = false;
    pointerHeld = false;
    hideMenu();
  });
  on(document, 'mouseup', event => { pointerHeld = false; if (!event.composedPath().includes(host) && !event.composedPath().includes(nativeAction)) showMenu(); });
  on(document, 'keyup', event => { if (event.key === 'Escape') hideMenu(); else if (event.key === 'Shift' || event.shiftKey) showMenu(); });
  on(document, 'selectionchange', () => {
    if (!capture()) { hideMenu(); return; }
    if (!pointerHeld) showMenu();
  });
  function onLayoutChange(event) {
    // ChatGPT owns the merged toolbar's position and lifetime. Only the
    // standalone fallback uses fixed coordinates that can become stale.
    if (dismissed || event.composedPath().includes(host)) return;
    clearTimeout(fallbackTimer);
    $('menu').hidden = true;
  }
  on(document, 'scroll', onLayoutChange, { capture: true });
  on(window, 'resize', onLayoutChange);
  window.addEventListener('focus', refresh, { signal: lifecycle.signal });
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
  function observePage() {
    menuObserver.observe(document.body, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'role', 'data-state', 'aria-hidden', 'aria-label', 'data-sidechat-promotion-hidden'] });
    menuObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
  }
  function onMessage(message, sender, respond) {
    if (message.type === 'SIDEBRIDGE_PING') { respond({ ok: true, version, editorReady: !!dom.editor() }); return; }
    if (message.type === 'PREFS_CHANGED') {
      refresh().then(() => respond({ ok: true }));
      return true;
    }
    if (info?.config.enabled === false) { respond({ ok: false, error: 'Sidechat 已暂停。' }); return; }
    if (message.type === 'SIDECHAT_CONFIG') { configureName(message.sidechat); respond({ ok: true }); return; }
    if (message.type === 'PASTE_CONTEXT') {
      try {
        if (core.pageKey(location.href) !== message.expectedUrl) throw new Error('接收页刚刚切换，请重新复制。');
        const started = performance.now();
        const editorStages = {};
        let previous = started;
        const result = dom.pasteContext(message.text, stage => {
          const now = performance.now();
          editorStages[stage] = Math.round(now - previous);
          previous = now;
        });
        respond({ ok: true, ...result, editorMs: Math.round(performance.now() - started), editorStages });
      } catch (error) { respond({ ok: false, error: error.message }); }
    }
    if (message.type === 'FOCUS_COMPOSER_END') {
      if (core.pageKey(location.href) !== message.expectedUrl) { respond({ ok: false, error: '接收页刚刚切换，请检查右侧草稿。' }); return; }
      dom.focusComposerEnd().then(() => respond({ ok: true })).catch(error => respond({ ok: false, error: error.message }));
      return true;
    }
  }
  chrome.runtime.onMessage.addListener(onMessage);
  refresh();
})();

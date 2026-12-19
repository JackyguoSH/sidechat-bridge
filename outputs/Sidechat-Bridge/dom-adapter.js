(() => {
  const ROLE = '[data-message-author-role="user"],[data-message-author-role="assistant"]';
  const TURN = '[data-testid^="conversation-turn-"],[data-turn="user"],[data-turn="assistant"],article[data-turn-id],article[data-testid*="turn"]';
  const excluded = node => !!node.closest('#sidechat-bridge,nav,header,footer,form,[contenteditable="true"],textarea');
  const outermost = nodes => {
    const candidates = new Set(nodes);
    return nodes.filter(node => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) if (candidates.has(parent)) return false;
      return true;
    });
  };
  const root = () => document.querySelector('main,[role="main"]') || document.body;
  function roleOf(node) {
    return node.getAttribute('data-message-author-role') || node.getAttribute('data-turn') ||
      node.querySelector(ROLE)?.getAttribute('data-message-author-role') ||
      (node.matches('.markdown,.prose') || node.querySelector('.markdown,.prose') ? 'assistant' : 'user');
  }
  function entries() {
    const area = root();
    // Current ChatGPT browser UI: search units are individual messages, whereas
    // data-talvt-turn-state wraps a user message AND its assistant response.
    const units = outermost([...area.querySelectorAll('[data-chatgpt-search-unit-key]')]
      .filter(node => !excluded(node) && /:(user|assistant)$/.test(node.getAttribute('data-chatgpt-search-unit-key'))));
    if (units.length) return { mode: 'search-unit', entries: units.map(node => ({ node, role: node.getAttribute('data-chatgpt-search-unit-key').split(':').at(-1) })) };
    const modern = [];
    for (const turn of outermost([...area.querySelectorAll('[data-talvt-turn-state]')].filter(node => !excluded(node)))) {
      for (const heading of turn.querySelectorAll('[data-conversation-role],h4.sr-only')) {
        const label = heading.textContent.trim();
        const explicit = heading.getAttribute('data-conversation-role');
        const role = ['user','assistant'].includes(explicit) ? explicit : /^(你说|你說|您说|您說|You said|You)[:：]?$/.test(label) ? 'user' : /^(ChatGPT(?: said| 说| 說)?|Assistant)[:：]?$/.test(label) ? 'assistant' : null;
        if (!role) continue;
        const node = /^H[1-6]$/.test(heading.tagName) ? heading.parentElement : heading;
        if (!modern.some(item => item.node === node)) modern.push({ node, role });
      }
    }
    if (modern.length) return { mode: 'talvt', entries: modern };
    let nodes = outermost([...area.querySelectorAll(TURN)].filter(node => !excluded(node)));
    let mode = 'turn';
    if (!nodes.length) { nodes = outermost([...area.querySelectorAll(ROLE)].filter(node => !excluded(node))); mode = 'role'; }
    if (!nodes.length) { nodes = outermost([...area.querySelectorAll('article')].filter(node => !excluded(node))); mode = 'article'; }
    if (!nodes.length) {
      nodes = outermost([...area.querySelectorAll('.markdown,.prose,[data-message-content],.whitespace-pre-wrap')].filter(node => !excluded(node)));
      mode = 'body';
    }
    return { mode, entries: nodes.map(node => ({ node, role: roleOf(node) })) };
  }
  function readText(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    if (node.matches('button,svg,script,style,nav,form,textarea,[contenteditable="true"],[aria-hidden="true"],.sr-only,#sidechat-bridge')) return '';
    if (node.matches('.katex')) {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]');
      if (tex) return ` $${tex.textContent}$ `;
    }
    if (node.matches('pre')) return `\n\n\`\`\`\n${(node.querySelector('code') || node).textContent}\n\`\`\`\n\n`;
    if (node.matches('br')) return '\n';
    const content = [...node.childNodes].map(readText).join('');
    return node.matches('p,div,li,h1,h2,h3,h4,blockquote,tr,section,article') ? `\n${content}\n` : node.matches('td,th') ? content + '\t' : content;
  }
  const text = node => readText(node).replace(/\n{3,}/g, '\n\n').trim();
  function snapshot(capture, limit = 20) {
    const found = entries();
    let items = found.entries, endIndex;
    if (capture?.endNode?.isConnected) {
      const end = capture.endNode.nodeType === Node.ELEMENT_NODE ? capture.endNode : capture.endNode.parentElement;
      let index = items.findIndex(item => item.node === end || item.node.contains(end));
      // Some selections end at a shared wrapper boundary, outside the message.
      if (index < 0 && capture.range) {
        for (let i = 0; i < items.length; i++) {
          try { if (capture.range.intersectsNode(items[i].node)) index = i; } catch {}
        }
      }
      if (index >= 0) endIndex = index;
      else items = []; // Do not attach unrelated later messages when the anchor is unknown.
    } else if (capture) items = [];
    // Bound the DOM work before reading text. Long unrelated history and later
    // replies must never be traversed merely to transfer the last six messages.
    const end = Number.isInteger(endIndex) ? endIndex + 1 : items.length;
    const chosen = items.slice(limit === 0 ? 0 : Math.max(0, end - limit), end);
    const messages = chosen.map(item => ({ role: item.role, text: text(item.node) }));
    return { messages, endIndex: Number.isInteger(endIndex) ? messages.length - 1 : undefined, limit, selection: capture?.text || '', mode: found.mode };
  }
  // CodeMirror in an answer is also a visible role=textbox. Only accept
  // native prompt identifiers or the id-less ProseMirror in the chat form.
  const composerSelector = '#prompt-textarea,[data-testid="prompt-textarea"],form .ProseMirror[role="textbox"][contenteditable="true"]';
  const outsideComposer = [
    '#sidechat-bridge,nav,aside,header,[role="dialog"],[role="search"]',
    'article,[data-message-author-role],[data-chatgpt-search-unit-key],[data-talvt-turn-state]', TURN,
    'pre,code,.cm-editor,.cm-content,.monaco-editor',
    '[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"],[aria-readonly="true"]'
  ].join(',');
  function editor() {
    const candidates = [...document.querySelectorAll(composerSelector)].filter(node => {
      if (node.closest(outsideComposer)) return false;
      if (node.tagName === 'TEXTAREA' ? node.readOnly || node.matches(':disabled') : !node.isContentEditable) return false;
      const box = node.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility === 'visible';
    });
    // During transitions two forms can coexist. Never guess which one to edit.
    return candidates.length === 1 ? candidates[0] : null;
  }
  const editorText = node => node.tagName === 'TEXTAREA' ? node.value : node.innerText;
  function positionAtEnd(node) {
    node.focus({ preventScroll: true });
    if (node.tagName === 'TEXTAREA') node.setSelectionRange(node.value.length, node.value.length);
    else {
      const range = document.createRange(); range.selectNodeContents(node); range.collapse(false);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    }
    // ChatGPT scrolls a wrapper around its rich editor, rather than the editor itself.
    (node.lastElementChild || node).scrollIntoView({ block: 'nearest', behavior: 'instant' });
    for (let parent = node; parent; parent = parent.parentElement) {
      if (parent === node || /auto|scroll/.test(getComputedStyle(parent).overflowY)) {
        parent.scrollTo({ top: parent.scrollHeight, behavior: 'instant' });
      }
    }
  }
  async function focusComposerEnd() {
    const node = editor();
    if (!node) throw new Error('未找到右侧输入框。');
    const initial = editorText(node);
    const interaction = new AbortController();
    let interrupted = false;
    const stop = event => { if (event.isTrusted) interrupted = true; };
    for (const name of ['pointerdown', 'keydown', 'input']) document.addEventListener(name, stop, { capture: true, signal: interaction.signal });
    try {
      positionAtEnd(node);
      // Let the native editor finish its input render and the receiving split pane activate.
      // Background and inactive split panes can throttle animation frames for
      // seconds. Repair focus on a bounded timer as well as the next two frames.
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 32);
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
      });
      if (!node.isConnected || interrupted || editorText(node) !== initial) return;
      positionAtEnd(node);
      await new Promise(resolve => setTimeout(resolve, 100));
      // One bounded repair handles the editor's later size/scroll reset, without fighting typing.
      if (node.isConnected && !interrupted && document.activeElement === node && editorText(node) === initial) positionAtEnd(node);
    } finally { interaction.abort(); }
  }
  function inlineTextHTML(value) {
    // Build escaped paragraphs before inserting, including trailing blank lines.
    const html = document.createElement('div');
    for (const line of value.split(/\r\n|\r|\n/)) {
      const paragraph = document.createElement('p');
      paragraph.style.whiteSpace = 'pre-wrap';
      if (line) paragraph.textContent = line;
      else paragraph.append(document.createElement('br'));
      html.append(paragraph);
    }
    return html.innerHTML;
  }
  function pasteContext(value, mark = () => {}) {
    if (document.querySelector('[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="停止生成"]')) throw new Error('右侧正在生成回答，请等完成后再粘贴。');
    const node = editor();
    if (!node) throw new Error('无法确定右侧聊天输入框，已停止自动填入。');
    const current = editorText(node);
    const normalize = input => input.replace(/\r\n/g, '\n').replace(/\n+/g, '\n').trim();
    if (current.includes(SidechatCore.MARKER)) {
      if (normalize(current).startsWith(normalize(value))) return { alreadyPresent: true };
      throw new Error('右侧已有待发送的上下文。请先发送或自行清空；本次内容仍在剪贴板。');
    }
    const desired = value + current;
    mark('read');
    node.focus();
    // Focus handlers can replace the composer or redirect the browser edit.
    if (document.activeElement !== node || editor() !== node || editorText(node) !== current) {
      throw new Error('右侧输入框刚刚变化，请检查草稿。');
    }
    mark('focus');
    if (node.tagName === 'TEXTAREA') {
      mark('selection');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, desired);
      node.dispatchEvent(new Event('input', { bubbles: true }));
      mark('insert');
      node.setSelectionRange(desired.length, desired.length);
    } else {
      const range = document.createRange(); range.selectNodeContents(node); range.collapse(true);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      mark('selection');
      // One browser edit preserves undo and avoids ChatGPT's paste-to-file handler.
      const inserted = document.execCommand('insertHTML', false, inlineTextHTML(value));
      if (!node.isConnected) throw new Error('右侧输入框刚刚变化，请检查草稿。');
      if (!inserted && editorText(node) === current &&
          (document.activeElement !== node || editor() !== node ||
           !node.contains(selection.anchorNode) || !node.contains(selection.focusNode) ||
           !document.execCommand('insertText', false, value))) {
        throw new Error('右侧编辑器未接受自动填入，请手动粘贴剪贴板内容。');
      }
      mark('insert');
      const end = document.createRange(); end.selectNodeContents(node); end.collapse(false);
      selection.removeAllRanges(); selection.addRange(end);
    }
    mark('caret');
    if (normalize(editorText(node)) !== normalize(desired)) throw new Error('无法确认完整填入，请检查右侧草稿；剪贴板中保留完整内容。');
    mark('verify');
    return { alreadyPresent: false };
  }
  const generating = () => !!document.querySelector('[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="停止生成"]');
  async function renameConversation(title, expectedUrl, signal) {
    const visible = node => node?.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
    const label = node => (node.getAttribute('aria-label') || node.textContent).trim();
    const valid = () => !signal?.aborted && SidechatCore.pageKey(location.href) === expectedUrl;
    const find = (selector, pattern, area = document) => [...area.querySelectorAll(selector)].find(node => visible(node) && pattern.test(label(node)));
    const wait = async getter => {
      const until = Date.now() + 900;
      while (Date.now() < until && valid()) { const node = getter(); if (node) return node; await new Promise(resolve => setTimeout(resolve, 30)); }
      return null;
    };
    if (!valid() || generating() || document.querySelector('[role="dialog"],[role="menu"]')) return false;
    const more = [...document.querySelectorAll('button[data-testid="conversation-options-button"],button[aria-label="更多"],button[aria-label="More"]')]
      .find(node => visible(node) && !node.closest('[data-chatgpt-search-unit-key],[data-talvt-turn-state],nav,aside'));
    if (!more) return false;
    more.click();
    const rename = await wait(() => find('[role="menuitem"]', /^(重命名|重新命名|Rename)(?:聊天| chat)?$/i));
    if (!rename || !valid()) return false;
    rename.click();
    const dialog = await wait(() => [...document.querySelectorAll('[role="dialog"]')].find(node => visible(node) && /重命名|重新命名|Rename/i.test(node.innerText)));
    if (!dialog || !valid()) return false;
    const input = [...dialog.querySelectorAll('input:not([type="hidden"])')].find(visible);
    const save = find('button', /^(保存|儲存|Save)$/i, dialog);
    if (!input || !save) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, title);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!valid() || input.value !== title || save.disabled) return false;
    save.click();
    return !!await wait(() => !dialog.isConnected || !visible(dialog));
  }
  const promotionMarker = 'data-sidechat-promotion-hidden';
  const hiddenPromotions = new Map();
  const promotionLabel = node => (node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || '').replace(/\s+/g, ' ').trim();
  const upgradeLabel = /^(升级订阅|升級訂閱|升级套餐|升級方案|升级方案|Upgrade(?: plan| subscription)?|Get Plus)$/i;
  const closeLabel = /^(关闭|關閉|Close|Dismiss|关闭(?:升级|订阅|推广)(?:提示|提醒|横幅)?|Dismiss (?:upgrade|subscription|promotion)(?: banner| offer| reminder)?|Close (?:banner|promotion))$/i;
  const promotionExcluded = '#sidechat-bridge,[role="dialog"],[role="alertdialog"],[role="menu"],nav,aside,form,textarea,[contenteditable="true"],[data-chatgpt-search-unit-key],[data-talvt-turn-state],[data-message-author-role],article,.markdown,.prose,[data-message-content]';
  const controlsIn = node => [...node.querySelectorAll('button,a,input,[role="button"],[role="switch"],[role="tab"]')];
  function restoreSubscriptionPrompts() {
    for (const record of hiddenPromotions.values()) for (const target of record.targets) target.removeAttribute(promotionMarker);
    hiddenPromotions.clear();
    document.getElementById('sidechat-promotion-style')?.remove();
  }
  function dismissSubscriptionPrompts() {
    const visible = node => !!node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[hidden],[aria-hidden="true"]');
    for (const [offer, record] of hiddenPromotions) {
      const ownedControl = node => node === offer || node.contains(offer) || offer.contains(node) || record.closes.includes(node) && closeLabel.test(promotionLabel(node));
      const valid = offer.isConnected && upgradeLabel.test(promotionLabel(offer)) && !offer.closest(promotionExcluded) && record.toolbar.isConnected && record.toolbar.contains(offer) &&
        record.targets.every(node => node.isConnected) && record.closes.every(node => closeLabel.test(promotionLabel(node))) &&
        (record.component === offer || controlsIn(record.component).every(ownedControl));
      if (!valid) {
        for (const target of record.targets) target.removeAttribute(promotionMarker);
        hiddenPromotions.delete(offer);
      } else for (const target of record.targets) if (target.getAttribute(promotionMarker) !== 'true') target.setAttribute(promotionMarker, 'true');
    }
    for (const offer of document.querySelectorAll('button,a')) {
      if (hiddenPromotions.has(offer) || !upgradeLabel.test(promotionLabel(offer)) || offer.closest(promotionExcluded) || !visible(offer)) continue;
      const box = offer.getBoundingClientRect();
      if (box.top < 0 || box.bottom > 200 || box.height > 80) continue;
      let toolbar = offer.closest('header,[role="banner"],#conversation-header,#page-header,[data-testid="conversation-header"],[data-testid="upgrade-banner"]');
      if (!toolbar) for (let parent = offer.parentElement, depth = 0; parent && depth < 5; parent = parent.parentElement, depth++) {
        if (parent.matches('main,body,html') || parent.closest(promotionExcluded) || parent.getBoundingClientRect().height > 120) break;
        if (controlsIn(parent).some(button => /^(分享|Share)$/i.test(promotionLabel(button)))) { toolbar = parent; break; }
      }
      if (!toolbar || toolbar.closest(promotionExcluded)) continue;
      let component = offer, closes = [];
      for (let parent = offer.parentElement; parent && toolbar.contains(parent); parent = parent.parentElement) {
        const parentBox = parent.getBoundingClientRect();
        if (parentBox.height > 120) break;
        const controls = controlsIn(parent).filter(visible);
        const isOffer = node => node === offer || node.contains(offer) || offer.contains(node);
        const candidates = controls.filter(node => node.tagName === 'BUTTON' && !isOffer(node) && closeLabel.test(promotionLabel(node)));
        const related = candidates.length === 1 && !controls.some(node => !isOffer(node) && node !== candidates[0] && !/^(分享|Share|更多|More|临时聊天|Temporary chat)$/i.test(promotionLabel(node)));
        if (related) {
          const rect = candidates[0].getBoundingClientRect();
          if (rect.left >= box.right - 4 && rect.left - box.right <= 80 && Math.abs((rect.top + rect.bottom - box.top - box.bottom) / 2) <= 20) closes = candidates;
        }
        if (parent !== toolbar && !parent.matches('header,main,body,html') && parentBox.height <= 80 && parentBox.width <= box.width + 160 && controls.every(node => isOffer(node) || closes.includes(node))) component = parent;
        if (parent === toolbar) break;
      }
      const targets = [...new Set([component, ...closes.filter(node => !component.contains(node))])];
      hiddenPromotions.set(offer, { toolbar, component, closes, targets });
      if (!document.getElementById('sidechat-promotion-style')) {
        const style = document.createElement('style'); style.id = 'sidechat-promotion-style';
        style.textContent = '[' + promotionMarker + '="true"]{display:none!important}';
        document.head.append(style);
      }
      for (const target of targets) target.setAttribute(promotionMarker, 'true');
    }
    return 0;
  }
  globalThis.SidechatDOM = { root, entries, snapshot, text, editor, editorText, pasteContext, focusComposerEnd, generating, renameConversation, dismissSubscriptionPrompts, restoreSubscriptionPrompts };
})();

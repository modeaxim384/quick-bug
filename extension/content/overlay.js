// Quick Bug capture screen and toasts. Injected into a tab when you capture a bug.
(() => {
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };
  if (globalThis.__quickBugOverlay?.alive()) return;
  globalThis.__quickBugOverlay = { alive };

  const TAG = 'quick-bug-ui';
  let capture = null; // the open capture screen
  let toastUi = null;
  let toastTimer = 0;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message?.type) {
      case 'qb:prepare': {
        // Before a screenshot: say if the capture screen is already open, and get toasts out of the way.
        if (capture) {
          capture.focus();
          sendResponse({ open: true });
          return false;
        }
        hideToast();
        let answered = false;
        const answer = () => {
          if (!answered) sendResponse({ open: false });
          answered = true;
        };
        requestAnimationFrame(() => requestAnimationFrame(answer));
        setTimeout(answer, 150);
        return true;
      }
      case 'qb:open':
        openCapture(message);
        sendResponse({ ok: true });
        return false;
      case 'qb:toast':
        showToast(message);
        sendResponse({ ok: true });
        return false;
      default:
        return false;
    }
  });

  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) if (child != null && child !== false) el.append(child);
    return el;
  }

  // A host element in the top layer (above the page's own dialogs), with its own styles.
  function mountHost(placement) {
    const host = document.createElement(TAG);
    host.setAttribute('popover', 'manual');
    host.style.cssText = `all: initial; display: block; position: fixed; margin: 0; padding: 0; border: 0;
      background: transparent; overflow: visible; max-width: none; max-height: none;
      z-index: 2147483647; color-scheme: light dark; ${placement}`;
    document.documentElement.append(host);
    try {
      host.showPopover();
    } catch {
      // older Chrome: stays a plain fixed element
    }
    return host;
  }

  function removeHost(host) {
    try {
      host.hidePopover();
    } catch {
      // not a popover
    }
    host.remove();
  }

  function decodeImage(dataUrl) {
    const bytes = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
    const array = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) array[i] = bytes.charCodeAt(i);
    return createImageBitmap(new Blob([array], { type: 'image/png' }));
  }

  function deepActiveElement() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  async function openCapture(opts) {
    closeCapture();
    const W = innerWidth;
    const H = innerHeight;
    const previousFocus = deepActiveElement();
    const host = mountHost('inset: 0; width: 100vw; height: 100vh;');
    const root = host.attachShadow({ mode: 'open' });

    const canvas = h('canvas', { class: 'stage-canvas' });
    const dpr = devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const input = h('input', {
      class: 'title', type: 'text', placeholder: "What's wrong?", maxlength: '200',
      autocomplete: 'off', spellcheck: 'true', 'aria-label': "What's wrong?",
    });
    const send = h('button', { class: 'send', type: 'submit', text: 'File bug' });
    const datalist = h('datalist', { id: 'qb-repos' });
    const repoSlot = h('span', { class: 'repo' });
    let repoInput = null;

    function askForRepo(value) {
      repoInput = h('input', {
        class: 'repo-input', type: 'text', placeholder: 'owner/repo', value: value || '',
        list: 'qb-repos', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'GitHub repo to file to',
      });
      repoSlot.replaceChildren('Files to ', repoInput);
      chrome.runtime.sendMessage({ type: 'qb:list-repos' })
        .then((names) => datalist.replaceChildren(...(names || []).map((name) => h('option', { value: name }))))
        .catch(() => {});
    }
    if (opts.repo) {
      const change = h('button', {
        type: 'button', class: 'link', text: 'change',
        onclick: () => {
          askForRepo(opts.repo);
          repoInput.focus();
          repoInput.select();
        },
      });
      repoSlot.replaceChildren('Files to ', h('b', { text: opts.repo }), ' ', change);
    } else {
      askForRepo(opts.lastRepo);
    }

    const replayNote = opts.clip
      ? h('span', { class: 'good', text: `● Last ${opts.clip.seconds} s of video attached` })
      : h('span', { text: `Replay off${opts.shortcuts?.replay ? ` (${opts.shortcuts.replay} turns it on)` : ''}` });
    const boxNote = h('span');
    const tokenNote = opts.hasToken
      ? null
      : h('div', { class: 'warn', text: "No GitHub token yet: the bug is saved and filed as soon as you add one in Quick Bug's settings." });
    const form = h('form', { class: 'bar' },
      h('div', { class: 'row' }, input, send),
      h('div', { class: 'meta' }, repoSlot, replayNote, boxNote),
      tokenNote,
      datalist);
    const hint = h('div', { class: 'hint', text: "Drag over the problem to mark it · type what's wrong · Enter to file · Esc to cancel" });
    root.append(h('style', { text: CAPTURE_CSS }), h('div', { class: 'stage' }, canvas, hint, form));

    let shot = null;
    const boxes = [];
    let drag = null;
    const norm = (b) => ({
      x: Math.round(Math.min(b.x1, b.x2)),
      y: Math.round(Math.min(b.y1, b.y2)),
      w: Math.round(Math.abs(b.x2 - b.x1)),
      h: Math.round(Math.abs(b.y2 - b.y1)),
    });

    function draw() {
      ctx.clearRect(0, 0, W, H);
      if (shot) ctx.drawImage(shot, 0, 0, W, H);
      const all = (drag ? [...boxes, drag] : boxes).map(norm);
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      for (const r of all) ctx.rect(r.x, r.y, r.w, r.h);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
      ctx.fill('evenodd');
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#ef4444';
      for (const r of all) ctx.strokeRect(r.x - 1.5, r.y - 1.5, r.w + 3, r.h + 3);
    }

    function updateBoxNote() {
      boxNote.textContent = boxes.length
        ? `${boxes.length} area${boxes.length > 1 ? 's' : ''} marked · Backspace with no text removes the last`
        : 'Nothing marked: the whole screen is sent';
    }

    const clamp = (v, max) => Math.max(0, Math.min(max, v));
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      drag = { x1: event.clientX, y1: event.clientY, x2: event.clientX, y2: event.clientY };
      draw();
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!drag) return;
      drag.x2 = clamp(event.clientX, W);
      drag.y2 = clamp(event.clientY, H);
      draw();
    });
    const endDrag = () => {
      if (!drag) return;
      const r = norm(drag);
      if (r.w >= 6 && r.h >= 6) boxes.push(drag);
      drag = null;
      draw();
      updateBoxNote();
      input.focus({ preventScroll: true });
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Backspace' && !input.value && boxes.length) {
        event.preventDefault();
        boxes.pop();
        draw();
        updateBoxNote();
      }
    });

    function nudge(el) {
      el.classList.remove('nudge');
      void el.offsetWidth;
      el.classList.add('nudge');
      el.focus();
    }

    function submit() {
      const title = input.value.trim();
      if (!title) return nudge(input);
      let repo = opts.repo;
      if (repoInput) {
        repo = repoInput.value.trim().replace(/^https?:\/\/[^/]+\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return nudge(repoInput);
      }
      const message = {
        type: 'qb:submit', captureId: opts.captureId, title, repo,
        boxes: boxes.map(norm), viewport: { width: W, height: H },
      };
      closeCapture();
      showToast({ state: 'busy', text: 'Filing bug…' });
      chrome.runtime.sendMessage(message).catch(() => {
        showToast({ state: 'error', text: 'Quick Bug was updated or reloaded. Reload this page and capture again.' });
      });
    }

    function cancel() {
      closeCapture();
      chrome.runtime.sendMessage({ type: 'qb:cancel', captureId: opts.captureId }).catch(() => {});
    }

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit();
    });

    // Keep your keystrokes away from the page while this screen is open.
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        cancel();
      } else if (!event.composedPath().includes(host)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        input.focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onKey, true);
    for (const type of ['keydown', 'keyup', 'keypress', 'input', 'beforeinput', 'paste', 'copy', 'cut', 'focusin', 'focusout']) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    host.addEventListener('wheel', (event) => event.preventDefault(), { passive: false });

    capture = {
      focus: () => input.focus({ preventScroll: true }),
      close() {
        window.removeEventListener('keydown', onKey, true);
        removeHost(host);
        try {
          previousFocus?.focus?.({ preventScroll: true });
        } catch {
          // the element is gone
        }
      },
    };

    updateBoxNote();
    draw();
    input.focus({ preventScroll: true });
    requestAnimationFrame(() => capture?.focus());
    try {
      shot = await decodeImage(opts.shot);
      draw();
    } catch (error) {
      console.warn('Quick Bug: could not show the screenshot', error);
    }
  }

  function closeCapture() {
    if (!capture) return;
    const open = capture;
    capture = null;
    open.close();
  }

  function showToast({ state = 'ok', text = '', url, linkText, action }) {
    if (!toastUi?.host.isConnected) {
      const host = mountHost('inset: auto; right: 16px; bottom: 16px; width: auto; height: auto;');
      const root = host.attachShadow({ mode: 'open' });
      const box = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
      root.append(h('style', { text: TOAST_CSS }), box);
      toastUi = { host, box };
    }
    const icon = state === 'busy' ? h('span', { class: 'spinner' }) : { ok: '✓', warn: '!', error: '×' }[state] || '';
    const parts = [h('span', { class: `icon ${state}` }, icon), h('span', { class: 'text', text })];
    if (url) parts.push(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: linkText || 'Open' }));
    if (action === 'settings') {
      parts.push(h('button', {
        type: 'button', class: 'action', text: linkText || 'Settings',
        onclick: () => chrome.runtime.sendMessage({ type: 'qb:open-settings' }).catch(() => {}),
      }));
    }
    parts.push(h('button', { type: 'button', class: 'close', 'aria-label': 'Dismiss', text: '×', onclick: hideToast }));
    toastUi.box.replaceChildren(...parts);
    clearTimeout(toastTimer);
    if (state !== 'busy') toastTimer = setTimeout(hideToast, state === 'ok' ? 7000 : 15000);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (!toastUi) return;
    removeHost(toastUi.host);
    toastUi = null;
  }

  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  const CAPTURE_CSS = `
    .stage { position: fixed; inset: 0; overflow: hidden; cursor: crosshair; font: 14px/1.45 ${FONT}; color: #0f172a; user-select: none; }
    .stage-canvas { position: absolute; left: 0; top: 0; }
    .hint { position: absolute; top: 14px; left: 50%; transform: translateX(-50%); padding: 6px 14px; border-radius: 999px;
      background: rgba(15, 23, 42, .9); color: #fff; font-size: 13px; white-space: nowrap; pointer-events: none; }
    .bar { position: absolute; left: 50%; bottom: 24px; transform: translateX(-50%); box-sizing: border-box;
      width: min(660px, calc(100vw - 32px)); padding: 12px; border-radius: 14px; background: #fff;
      box-shadow: 0 12px 48px rgba(0, 0, 0, .35); cursor: auto; user-select: text; }
    .row { display: flex; gap: 8px; }
    input { font: inherit; color: inherit; box-sizing: border-box; outline: none; }
    .title { flex: 1; min-width: 0; padding: 10px 12px; font-size: 16px; border: 1px solid #cbd5e1; border-radius: 10px; background: #fff; }
    .title:focus, .repo-input:focus { border-color: #e5484d; box-shadow: 0 0 0 3px rgba(229, 72, 77, .2); }
    .send { padding: 0 16px; border: 0; border-radius: 10px; background: #e5484d; color: #fff;
      font-family: inherit; font-size: 14px; font-weight: 600; cursor: pointer; }
    .send:hover { background: #d63c41; }
    .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; margin-top: 8px; font-size: 12px; color: #475569; }
    .repo-input { width: 190px; margin-left: 4px; padding: 3px 7px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 12px; background: #fff; }
    .link { padding: 0; border: 0; background: none; color: #e5484d; font: inherit; text-decoration: underline; cursor: pointer; }
    .good { color: #15803d; }
    .warn { margin-top: 8px; font-size: 12px; color: #b45309; }
    .nudge { animation: nudge .3s; border-color: #e5484d !important; }
    @keyframes nudge { 25% { transform: translateX(-4px); } 75% { transform: translateX(4px); } }
    @media (prefers-color-scheme: dark) {
      .bar { background: #0f172a; color: #e2e8f0; }
      .title, .repo-input { background: #1e293b; border-color: #334155; color: #f8fafc; }
      .meta { color: #94a3b8; }
      .good { color: #4ade80; }
      .warn { color: #fbbf24; }
    }`;

  const TOAST_CSS = `
    .toast { display: flex; align-items: center; gap: 10px; max-width: 440px; padding: 10px 10px 10px 14px; border-radius: 12px;
      background: #0f172a; color: #f8fafc; box-shadow: 0 10px 30px rgba(0, 0, 0, .3); font: 14px/1.4 ${FONT}; }
    .icon { display: inline-grid; place-items: center; flex: none; width: 20px; height: 20px; border-radius: 50%; font-size: 12px; font-weight: 700; }
    .icon.ok { background: #16a34a; }
    .icon.warn { background: #d97706; }
    .icon.error { background: #dc2626; }
    .spinner { width: 14px; height: 14px; box-sizing: border-box; border: 2px solid rgba(255, 255, 255, .35);
      border-top-color: #fff; border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .text { flex: 1; }
    a, .action { flex: none; padding: 0; border: 0; background: none; color: #fca5a5; font: inherit; font-weight: 600; text-decoration: none; cursor: pointer; }
    a:hover, .action:hover { text-decoration: underline; }
    .close { flex: none; padding: 0 4px; border: 0; background: none; color: #94a3b8; font: 18px/1 ${FONT}; cursor: pointer; }`;
})();

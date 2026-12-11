// Quick Bug capture screen and corner messages. Injected into a tab when you capture a bug.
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
  const SVG = 'http://www.w3.org/2000/svg';
  let capture = null; // the open capture screen
  let toastUi = null;
  let toastTimer = 0;
  let recording = false; // instant replay is recording this tab
  let replayKey = ''; // its shortcut, for the Stop button's tooltip
  let pillUi = null; // the Recording pill, with its Stop button
  let pillPause = 0; // set while the pill is out of the way for a screenshot

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message?.type) {
      case 'qb:prepare': {
        // Before a screenshot: say if the capture screen is already open, and get messages out of the way.
        if (capture) {
          capture.focus();
          sendResponse({ open: true });
          return false;
        }
        hideToast();
        pausePill();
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
      case 'qb:recording':
        setRecording(Boolean(message.on), message.key, message.error);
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

  // Line icons on a 24 px grid
  const ICONS = {
    x: 'M18 6 6 18M6 6l12 12',
    check: 'M20 6 9 17l-5-5',
    alert: 'M12 8v5M12 16.5v.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
    repo: 'M5 19.5V5a2 2 0 0 1 2-2h12v14H7a2 2 0 0 0-2 2.5Zm0 0A2 2 0 0 0 7 21h12v-4',
    steps: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
    console: 'm5 7 5 5-5 5M12 18h7',
    network: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3.5 9h17M3.5 15h17M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9M12 3C9.5 5.5 8.5 8.5 8.5 12s1 6.5 3.5 9',
    chevron: 'm7 10 5 5 5-5',
    external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
    copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
    settings: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z', // a gear (Lucide, ISC licence)
    pointer: 'M5 3l14 7-6.5 2L10 19z',
  };

  function icon(name, size = 16) {
    const svg = document.createElementNS(SVG, 'svg');
    const attrs = {
      viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'i',
    };
    for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  // A host element in the top layer (above the page's own dialogs), with its own styles.
  function mountHost(placement) {
    const host = document.createElement(TAG);
    host.setAttribute('popover', 'manual');
    host.style.cssText = `all: initial; display: block; position: fixed; margin: 0; padding: 0; border: 0;
      background: transparent; overflow: visible; max-width: none; max-height: none;
      z-index: 2147483647; color-scheme: light; ${placement}`;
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

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const times = (item) => (item.count > 1 ? `  ×${item.count}` : '');
  const shortUrl = (url) => {
    try {
      const u = new URL(url);
      return u.origin === location.origin ? u.pathname + u.search : u.href;
    } catch {
      return String(url);
    }
  };
  const openSettings = () => chrome.runtime.sendMessage({ type: 'qb:open-settings' }).catch(() => {});

  // What the recorder kept, shown as chips you can open
  const LISTS = [
    {
      key: 'steps', icon: 'steps',
      label: (items) => plural(items.length, 'step', 'steps'),
      row: (s) => h('li', {}, h('span', { class: 'line', text: s.text + times(s) })),
    },
    {
      key: 'console', icon: 'console', tone: 'bad',
      label: (items) => {
        const errors = items.filter((c) => c.level === 'error').length;
        if (errors === items.length) return plural(errors, 'error', 'errors');
        if (!errors) return plural(items.length, 'warning', 'warnings');
        return `${items.length} errors and warnings`;
      },
      row: (c) => h('li', {},
        h('span', { class: `tag ${c.level === 'error' ? 'error' : 'warn'}`, text: c.level === 'error' ? 'error' : 'warning' }),
        h('span', { class: 'line', text: c.text + times(c) })),
    },
    {
      key: 'network', icon: 'network', tone: 'bad',
      label: (items) => plural(items.length, 'failed request', 'failed requests'),
      row: (n) => h('li', {},
        h('span', { class: 'method', text: n.method }),
        h('span', { class: 'line', text: shortUrl(n.url) + (n.what ? ` (${n.what})` : '') }),
        h('span', {
          class: 'status',
          text: (typeof n.status === 'number' ? `${n.status}${n.statusText ? ` ${n.statusText}` : ''}` : `failed${n.statusText ? `: ${n.statusText}` : ''}`) + times(n),
        })),
    },
  ];

  async function openCapture(opts) {
    closeCapture();
    const W = innerWidth;
    const H = innerHeight;
    const previousFocus = deepActiveElement();
    const host = mountHost('inset: 0; width: 100vw; height: 100vh;');
    const root = host.attachShadow({ mode: 'open' });
    const details = { steps: [], console: [], network: [], ...(opts.details || {}) };
    const keys = opts.shortcuts || {};

    const canvas = h('canvas', { class: 'shot' });
    const dpr = devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    const marks = h('div', { class: 'marks' });

    // ---- the dock: what's wrong, where it goes, what's attached
    const input = h('input', {
      class: 'title', type: 'text', placeholder: "What's wrong?", maxlength: '200',
      autocomplete: 'off', spellcheck: 'true', 'aria-label': "What's wrong?",
    });
    const send = h('button', { class: 'send', type: 'submit', title: 'File bug (Enter)' }, h('span', { text: 'File bug' }), h('span', { class: 'enter', 'aria-hidden': 'true', text: '↵' }));
    const settingsButton = h('button', {
      class: 'icon-btn settings', type: 'button', title: 'Settings and recent bugs', 'aria-label': 'Settings', onclick: openSettings,
    }, icon('settings', 18));
    const closeButton = h('button', {
      class: 'icon-btn', type: 'button', title: 'Cancel (Esc)', 'aria-label': 'Cancel', onclick: () => cancel(),
    }, icon('x', 18));

    const datalist = h('datalist', { id: 'qb-repos' });
    const repoSlot = h('div', { class: 'repo' });
    let repoInput = null;
    function askForRepo(value) {
      repoInput = h('input', {
        class: 'repo-input', type: 'text', placeholder: 'owner/repo', value: value || '',
        list: 'qb-repos', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'GitHub repo to file to',
      });
      repoSlot.replaceChildren(h('span', { class: 'label', text: 'File to' }), repoInput);
      chrome.runtime.sendMessage({ type: 'qb:list-repos' })
        .then((names) => datalist.replaceChildren(...(Array.isArray(names) ? names : []).map((name) => h('option', { value: name }))))
        .catch(() => {});
    }
    if (opts.repo) {
      repoSlot.append(h('button', {
        type: 'button', class: 'repo-name', title: 'Change the repo for this site',
        onclick: () => {
          askForRepo(opts.repo);
          repoInput.focus();
          repoInput.select();
        },
      }, icon('repo', 14), h('b', { text: opts.repo }), icon('chevron', 14)));
    } else {
      askForRepo(opts.lastRepo);
    }

    const shotLabel = h('span');
    const shotChip = h('span', { class: 'chip picture', title: 'A screenshot of the page, with your marks' }, shotLabel);

    const panel = h('div', { class: 'panel', hidden: true });
    const chipFor = new Map();
    let openList = '';
    function closePanel() {
      openList = '';
      panel.hidden = true;
      for (const chip of chipFor.values()) chip.setAttribute('aria-expanded', 'false');
    }
    function togglePanel(list) {
      if (openList === list.key) return closePanel();
      openList = list.key;
      for (const [key, chip] of chipFor) chip.setAttribute('aria-expanded', String(key === list.key));
      panel.replaceChildren(
        h('div', { class: 'panel-head' },
          icon(list.icon, 15),
          h('b', { text: list.label(details[list.key]) }),
          h('span', { class: 'panel-note', text: 'included in the issue' }),
          h('button', { type: 'button', class: 'icon-btn small', 'aria-label': 'Close', onclick: closePanel }, icon('x', 15))),
        h('ol', { class: `lines ${list.key}` }, details[list.key].map(list.row)));
      panel.hidden = false;
    }
    const listChips = LISTS.filter((list) => details[list.key]?.length).map((list) => {
      const chip = h('button', {
        type: 'button', class: `chip ${list.tone || ''}`.trim(), 'data-list': list.key, 'aria-expanded': 'false',
        title: 'See what goes into the issue',
        onclick: (event) => {
          togglePanel(list);
          if (event.detail) input.focus({ preventScroll: true }); // after a mouse click, keep typing
        },
      }, list.tone === 'bad' ? h('span', { class: 'dot bad' }) : null, h('span', { text: list.label(details[list.key]) }));
      chipFor.set(list.key, chip);
      return chip;
    });

    // This bug's video, and a Turn on or Stop for instant replay beside it.
    // Browsers without instant replay (Firefox) get no video item at all.
    let videoState = '';
    let video = opts.canReplay === false && !opts.clip ? null : videoItem(opts.replayOn ? 'recording' : 'off');
    function setVideo(state, error) {
      if (!video) return;
      const next = videoItem(state, error);
      video.replaceWith(next);
      video = next;
    }
    function videoItem(state, error) {
      videoState = state;
      const clipText = opts.clip ? `${opts.clip.seconds} s video` : '';
      const label = (text) => h('span', { class: 'label', text });
      if (state === 'starting') return h('span', { class: 'chip video' }, h('span', { class: 'spinner' }), label('Starting replay…'));
      if (state === 'waiting') { // Firefox: the recorder tab is asking you to share the window
        return h('span', { class: 'chip video', title: 'Share the window in the Quick Bug tab to turn on instant replay' }, h('span', { class: 'spinner' }), label('Waiting for you to share the window…'));
      }
      if (state === 'recording') {
        return h('span', {
          class: 'chip video on',
          title: clipText ? 'The last seconds of this tab, as video. Instant replay is still recording.' : 'Instant replay is recording this tab. Your next bug includes the last 30 seconds as video.',
        }, h('span', { class: 'rec' }), label(clipText || 'Recording for your next bug'),
        h('button', {
          type: 'button', class: 'action stop', title: `Stop instant replay on this tab${keys.replay ? ` (${keys.replay})` : ''}`, onclick: stopReplay,
        }, h('span', { class: 'square' }), h('span', { text: 'Stop' })));
      }
      if (clipText) return h('span', { class: 'chip video', title: 'The last seconds of this tab, as video' }, h('span', { class: 'dot video' }), label(clipText));
      return h('button', {
        type: 'button', class: 'chip video off', onclick: turnOnReplay,
        title: error || `Instant replay keeps the last 30 seconds of this tab as video${keys.replay ? ` (${keys.replay})` : ''}`,
      }, label(state === 'failed' ? "Replay didn't start" : 'No video'), h('span', { class: 'action', text: state === 'failed' ? 'Try again' : 'Turn on' }));
    }

    async function turnOnReplay() {
      setVideo('starting');
      let result;
      try {
        result = await chrome.runtime.sendMessage({ type: 'qb:replay-on' });
      } catch (error) {
        result = { ok: false, error: error.message };
      }
      if (capture !== self) return;
      if (result?.pending) return setVideo('waiting'); // Firefox: the Recording message follows
      setVideo(result?.ok ? 'recording' : 'failed', result?.error);
      input.focus({ preventScroll: true });
    }

    async function stopReplay(event) {
      event.currentTarget.disabled = true;
      try {
        await chrome.runtime.sendMessage({ type: 'qb:replay-off' });
      } catch {
        // Quick Bug was reloaded: nothing is recording any more
      }
      recording = false;
      if (capture !== self) return;
      setVideo('off');
      input.focus({ preventScroll: true });
    }

    const notices = [];
    if (!opts.hasToken) {
      notices.push(h('div', { class: 'notice' },
        icon('alert', 15),
        h('span', { text: "GitHub isn't connected yet. The bug is saved and filed once you connect." }),
        h('button', { type: 'button', class: 'link', text: 'Connect', onclick: openSettings })));
    }
    if (details.missing) {
      notices.push(h('div', { class: 'notice' },
        icon('alert', 15),
        h('span', { text: "Steps and errors weren't recorded: this page was open before Quick Bug started. Reload it before you reproduce the bug." })));
    }

    const form = h('form', { class: 'dock', 'aria-label': 'Quick Bug' },
      panel,
      h('div', { class: 'row' }, input, send, settingsButton, closeButton),
      h('div', { class: 'chips' }, repoSlot, h('div', { class: 'attached' }, shotChip, listChips, video)),
      notices,
      datalist);
    const hintText = h('span');
    const hint = h('div', { class: 'hint' },
      icon('pointer', 14), hintText,
      h('span', { class: 'keys' }, h('span', { class: 'sep' }), h('kbd', { text: 'esc' }), h('span', { class: 'dim', text: 'to cancel' })));
    root.append(h('style', { text: CAPTURE_CSS }), h('div', { class: 'stage' }, canvas, marks, hint, form));

    // ---- marking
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
      for (const r of all) ctx.roundRect(r.x, r.y, r.w, r.h, 6);
      ctx.fillStyle = all.length ? 'rgba(15, 23, 42, 0.3)' : 'rgba(15, 23, 42, 0.14)';
      ctx.fill('evenodd');
      ctx.save();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ef4444';
      ctx.shadowColor = 'rgba(15, 23, 42, 0.25)';
      ctx.shadowBlur = 8;
      for (const r of all) {
        ctx.beginPath();
        ctx.roundRect(r.x - 1, r.y - 1, r.w + 2, r.h + 2, 7);
        ctx.stroke();
      }
      ctx.restore();
    }

    function renderMarks() {
      marks.replaceChildren(...boxes.map(norm).map((r, i) => h('div', {
        class: 'mark', style: `left: ${r.x}px; top: ${r.y}px; width: ${r.w}px; height: ${r.h}px;`,
      },
      boxes.length > 1 ? h('span', { class: 'num', text: String(i + 1) }) : null,
      h('button', {
        type: 'button', class: 'remove', title: 'Remove this mark', 'aria-label': `Remove mark ${i + 1}`,
        onclick: () => {
          boxes.splice(i, 1);
          refresh();
          input.focus({ preventScroll: true });
        },
      }, icon('x', 13)))));
    }

    function refresh() {
      draw();
      renderMarks();
      shotLabel.textContent = boxes.length ? plural(boxes.length, 'area marked', 'areas marked') : 'Whole screen';
      hintText.textContent = boxes.length ? 'Drag to mark another area' : 'Drag over the problem to mark it';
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
      refresh();
      input.focus({ preventScroll: true });
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Backspace' && !input.value && boxes.length) {
        event.preventDefault();
        boxes.pop();
        refresh();
      }
    });

    // ---- filing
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
      showToast({ state: 'busy', title: 'Filing bug…', text: title });
      chrome.runtime.sendMessage(message).catch(() => {
        showToast({ state: 'error', title: 'Quick Bug was updated', text: 'Reload this page, then capture the bug again.' });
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
        if (openList) closePanel();
        else cancel();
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
    host.addEventListener('wheel', (event) => {
      if (!event.composedPath().includes(panel)) event.preventDefault();
    }, { passive: false });

    const self = {
      focus: () => input.focus({ preventScroll: true }),
      // Instant replay started or stopped some other way, like its shortcut
      recording(on, error) {
        if (videoState === 'starting') return;
        if (on && videoState !== 'recording') setVideo('recording');
        else if (!on && (videoState === 'recording' || videoState === 'waiting')) setVideo(error ? 'failed' : 'off', error);
      },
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
    capture = self;
    recording = Boolean(opts.replayOn);
    replayKey = keys.replay || replayKey;
    clearTimeout(pillPause);
    pillPause = 0;
    syncPill();

    refresh();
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
    syncPill();
  }

  // ---- the Recording pill: in a corner of the page while instant replay records this tab

  function setRecording(on, key, error) {
    recording = on;
    if (key !== undefined) replayKey = key || '';
    capture?.recording(on, error);
    syncPill();
  }

  // Out of the way for a screenshot, and back on its own if no capture screen opens.
  function pausePill() {
    clearTimeout(pillPause);
    pillPause = setTimeout(() => {
      pillPause = 0;
      syncPill();
    }, 5000);
    syncPill();
  }

  function syncPill() {
    // A narrow window has no room for both: a corner message hides the pill until it goes.
    const crowded = Boolean(toastUi) && innerWidth < 600;
    const show = recording && alive() && !capture && !pillPause && !crowded;
    if (show && !pillUi?.host.isConnected) mountPill();
    else if (!show && pillUi) {
      clearInterval(pillUi.watch);
      removeHost(pillUi.host);
      pillUi = null;
    }
  }

  function mountPill() {
    const host = mountHost('inset: auto; left: 16px; bottom: 16px; width: auto; height: auto;');
    const root = host.attachShadow({ mode: 'open' });
    const stop = h('button', {
      type: 'button', class: 'stop', 'aria-label': 'Stop instant replay',
      title: `Stop instant replay on this tab${replayKey ? ` (${replayKey})` : ''}`,
      onclick: async () => {
        stop.disabled = true;
        try {
          await chrome.runtime.sendMessage({ type: 'qb:replay-off' });
        } catch {
          // Quick Bug was reloaded: nothing is recording any more
        }
        setRecording(false);
      },
    }, h('span', { class: 'square' }), h('span', { text: 'Stop' }));
    root.append(h('style', { text: PILL_CSS }), h('div', {
      class: 'pill', title: 'Quick Bug keeps the last 30 seconds of this tab, so your next bug includes them as video',
    }, h('span', { class: 'rec' }), h('span', { class: 'label', text: 'Recording' }), stop));
    for (const type of ['keydown', 'keyup', 'keypress', 'focusin', 'focusout']) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    // If Quick Bug is reloaded or removed, the recording stops with it: take the pill away too.
    const watch = setInterval(() => {
      if (alive()) return;
      recording = false;
      syncPill();
    }, 2000);
    pillUi = { host, watch };
  }

  // Back from the back/forward cache: recording may have stopped meanwhile.
  addEventListener('pageshow', (event) => {
    if (!event.persisted || !alive()) return;
    chrome.runtime.sendMessage({ type: 'qb:replay-state' })
      .then((state) => setRecording(Boolean(state?.on)))
      .catch(() => setRecording(false));
  });

  // ---- corner messages

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // not a secure page, or no clipboard access: fall back to a hidden text box
      const area = h('textarea', { style: 'position: fixed; top: 0; left: 0; opacity: 0;' });
      area.value = text;
      toastUi?.root.append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    }
  }

  function showToast({ state = 'ok', title = '', text = '', url, linkText, action }) {
    if (!title) [title, text] = [text, ''];
    if (!toastUi?.host.isConnected) {
      const host = mountHost('inset: auto; right: 16px; bottom: 16px; width: auto; height: auto;');
      const root = host.attachShadow({ mode: 'open' });
      const box = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
      box.addEventListener('mouseenter', () => {
        clearTimeout(toastTimer);
        box.classList.add('held');
      });
      box.addEventListener('mouseleave', () => {
        box.classList.remove('held');
        restartToastTimer();
      });
      root.append(h('style', { text: TOAST_CSS }), box);
      toastUi = { host, root, box, life: 0 };
    }
    const badge = h('span', { class: `badge ${state}` },
      state === 'busy' ? h('span', { class: 'spinner' })
        : state === 'rec' ? h('span', { class: 'rec-dot' })
          : icon({ ok: 'check', warn: 'clock', error: 'alert' }[state] || 'check', 16));
    const body = h('div', { class: 'body' }, h('div', { class: 'title', text: title }), text ? h('div', { class: 'text', text }) : null);
    const actions = [];
    if (url) {
      actions.push(h('a', { class: 'btn primary', href: url, target: '_blank', rel: 'noopener noreferrer' },
        h('span', { text: linkText || 'Open' }), icon('external', 14)));
      const copyLabel = h('span', { text: 'Copy link' });
      actions.push(h('button', {
        type: 'button', class: 'btn',
        onclick: async () => {
          copyLabel.textContent = (await copyText(url)) ? 'Copied' : "Couldn't copy";
        },
      }, icon('copy', 14), copyLabel));
    }
    if (action === 'settings') {
      actions.push(h('button', { type: 'button', class: 'btn', onclick: openSettings }, icon('settings', 14), h('span', { text: linkText || 'Settings' })));
    }
    if (actions.length) body.append(h('div', { class: 'actions' }, actions));
    const close = h('button', { type: 'button', class: 'close', 'aria-label': 'Dismiss', onclick: hideToast }, icon('x', 16));
    toastUi.box.className = `toast ${state}`;
    toastUi.box.replaceChildren(badge, body, close, h('span', { class: 'life' }));
    toastUi.life = state === 'busy' ? 0 : state === 'ok' || state === 'rec' ? 7000 : 15000;
    restartToastTimer();
    syncPill();
  }

  function restartToastTimer() {
    clearTimeout(toastTimer);
    if (!toastUi?.life) return;
    const bar = toastUi.box.querySelector('.life');
    bar.style.animation = 'none';
    void bar.offsetWidth;
    bar.style.animation = `life ${toastUi.life}ms linear forwards`;
    toastTimer = setTimeout(hideToast, toastUi.life);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (!toastUi) return;
    removeHost(toastUi.host);
    toastUi = null;
    syncPill();
  }

  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  const MONO = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace';
  // Frosted glass: a see-through white that blurs whatever is behind it.
  const GLASS = `background: rgba(255, 255, 255, .74); -webkit-backdrop-filter: blur(24px) saturate(180%); backdrop-filter: blur(24px) saturate(180%);
    border: 1px solid rgba(255, 255, 255, .65); box-shadow: 0 0 0 1px rgba(15, 23, 42, .06), 0 16px 48px rgba(15, 23, 42, .18), inset 0 1px 0 rgba(255, 255, 255, .7);`;
  const BLUE = 'background: linear-gradient(180deg, #4b8dff, #2563eb); color: #fff; box-shadow: inset 0 1px 0 rgba(255, 255, 255, .28), 0 1px 2px rgba(37, 99, 235, .35), 0 6px 16px rgba(37, 99, 235, .22);';

  // Light and calm on any site: blue for actions, red only for the marks.
  const CAPTURE_CSS = `
    [hidden] { display: none !important; }
    .stage { position: fixed; inset: 0; overflow: hidden; cursor: crosshair; color: #0f172a; font: 14px/1.4 ${FONT}; user-select: none; -webkit-font-smoothing: antialiased; }
    .shot { position: absolute; left: 0; top: 0; }
    .marks { position: absolute; inset: 0; pointer-events: none; }
    .mark { position: absolute; }
    .num, .remove { position: absolute; top: -11px; display: grid; place-items: center; box-sizing: border-box; height: 22px; border-radius: 11px; box-shadow: 0 1px 2px rgba(15, 23, 42, .2), 0 4px 12px rgba(15, 23, 42, .18); }
    .num { left: -11px; min-width: 22px; padding: 0 6px; background: #ef4444; color: #fff; font: 600 12px/1 ${FONT}; }
    .remove { right: -11px; width: 22px; padding: 0; border: 0; background: #fff; color: #334155; cursor: pointer; pointer-events: auto; }
    .remove:hover { background: #0f172a; color: #fff; }
    .hint { position: absolute; top: 16px; left: 0; right: 0; margin: 0 auto; width: max-content; max-width: calc(100vw - 32px); box-sizing: border-box; display: flex; align-items: center; gap: 8px; padding: 7px 10px 7px 12px; border-radius: 999px; ${GLASS} color: #334155; font-size: 13px; font-weight: 500; white-space: nowrap; pointer-events: none; }
    .hint > .i { color: #2563eb; }
    .keys { display: flex; align-items: center; gap: 6px; }
    .sep { width: 1px; height: 14px; margin: 0 2px; background: rgba(15, 23, 42, .12); }
    .dim { color: #64748b; font-weight: 400; }
    kbd { display: inline-grid; place-items: center; min-width: 22px; height: 20px; padding: 0 6px; box-sizing: border-box; border: 1px solid rgba(15, 23, 42, .12); border-bottom-width: 2px; border-radius: 6px; background: #fff; color: #334155; font: 600 11px/1 ${FONT}; }
    .dock { position: absolute; left: 0; right: 0; bottom: 24px; margin: 0 auto; width: min(720px, calc(100vw - 32px)); box-sizing: border-box; padding: 10px; border-radius: 22px; ${GLASS} cursor: auto; user-select: text; animation: rise .22s cubic-bezier(.2, .8, .2, 1); }
    @keyframes rise { from { opacity: 0; transform: translateY(12px) scale(.98); } }
    button, input { margin: 0; font: inherit; color: inherit; }
    button:focus-visible { outline: 2px solid #3b82f6; outline-offset: 2px; }
    .row { display: flex; align-items: center; gap: 8px; }
    .title { flex: 1; min-width: 0; height: 48px; box-sizing: border-box; padding: 0 16px; border: 1px solid rgba(15, 23, 42, .1); border-radius: 14px; background: rgba(255, 255, 255, .92); color: #0f172a; font-size: 16px; outline: none; transition: border-color .15s, box-shadow .15s; }
    .title::placeholder, .repo-input::placeholder { color: #94a3b8; }
    .title:focus, .repo-input:focus { border-color: #3b82f6; box-shadow: 0 0 0 4px rgba(59, 130, 246, .16); }
    .send { display: inline-flex; align-items: center; gap: 8px; height: 48px; padding: 0 18px; border: 0; border-radius: 14px; ${BLUE} font-size: 15px; font-weight: 600; white-space: nowrap; cursor: pointer; transition: filter .15s, transform .05s; }
    .send:hover { filter: brightness(1.06); }
    .send:active { transform: translateY(1px); }
    .enter { font-size: 15px; opacity: .75; }
    .icon-btn { display: grid; place-items: center; flex: none; width: 40px; height: 40px; padding: 0; border: 0; border-radius: 12px; background: transparent; color: #64748b; cursor: pointer; }
    .icon-btn:hover { background: rgba(15, 23, 42, .06); color: #0f172a; }
    .icon-btn.small { width: 28px; height: 28px; border-radius: 8px; }
    .chips { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; margin-top: 8px; }
    .attached { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 2px; }
    .chip, .repo-name { display: inline-flex; align-items: center; gap: 6px; height: 30px; box-sizing: border-box; padding: 0 9px; border: 0; border-radius: 9px; background: transparent; color: #475569; font-size: 13px; font-weight: 500; white-space: nowrap; }
    .chip.picture { color: #64748b; font-weight: 400; }
    button.chip, .repo-name { cursor: pointer; transition: background .15s, color .15s; }
    button.chip:hover, .repo-name:hover { background: rgba(15, 23, 42, .06); color: #0f172a; }
    button.chip[aria-expanded="true"] { background: rgba(37, 99, 235, .1); color: #1d4ed8; }
    .repo-name { padding-left: 8px; color: #0f172a; }
    .repo-name .i { color: #64748b; }
    .repo-name b { font-weight: 600; }
    .repo { display: inline-flex; align-items: center; gap: 8px; padding-left: 4px; }
    .repo .label { color: #64748b; font-size: 13px; }
    .repo-input { width: 220px; height: 32px; box-sizing: border-box; padding: 0 10px; border: 1px solid rgba(15, 23, 42, .12); border-radius: 10px; background: rgba(255, 255, 255, .92); color: #0f172a; font-size: 13px; outline: none; }
    .dot { flex: none; width: 7px; height: 7px; border-radius: 50%; }
    .dot.bad { background: #f43f5e; }
    .dot.video { background: #2563eb; }
    .chip .action { color: #2563eb; font-weight: 600; }
    .chip:disabled { cursor: progress; }
    .chip.video.on { padding-right: 3px; }
    .stop { display: inline-flex; align-items: center; gap: 6px; height: 24px; margin-left: 2px; padding: 0 8px; border: 0; border-radius: 7px; background: transparent; cursor: pointer; transition: background .15s; }
    .stop:hover { background: rgba(37, 99, 235, .1); }
    .stop:disabled { opacity: .6; cursor: progress; }
    .square { flex: none; width: 8px; height: 8px; border-radius: 2px; background: currentColor; }
    .rec { flex: none; width: 8px; height: 8px; border-radius: 50%; background: #ef4444; box-shadow: 0 0 0 3px rgba(239, 68, 68, .18); animation: pulse 1.6s ease-in-out infinite; }
    @keyframes pulse { 50% { box-shadow: 0 0 0 5px rgba(239, 68, 68, .05); } }
    .spinner { flex: none; width: 13px; height: 13px; box-sizing: border-box; border: 2px solid rgba(37, 99, 235, .2); border-top-color: #2563eb; border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .notice { display: flex; align-items: center; gap: 8px; margin-top: 8px; padding: 9px 12px; border-radius: 12px; background: rgba(254, 243, 199, .8); color: #92400e; font-size: 13px; }
    .notice .i { flex: none; color: #d97706; }
    .link { flex: none; margin-left: auto; padding: 0; border: 0; background: none; color: #1d4ed8; font-weight: 600; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
    .panel { max-height: min(42vh, 360px); overflow: auto; margin: 0 0 10px; padding: 0 4px 6px; border: 1px solid rgba(15, 23, 42, .06); border-radius: 14px; background: rgba(255, 255, 255, .72); overscroll-behavior: contain; }
    .panel-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 8px; padding: 8px 2px 8px 8px; background: rgba(250, 251, 253, .96); color: #0f172a; }
    .panel-head .i { color: #64748b; }
    .panel-note { color: #64748b; font-size: 13px; }
    .panel-head .icon-btn { margin-left: auto; }
    .lines { margin: 0; padding: 0; list-style: none; counter-reset: n; }
    .lines li { display: flex; align-items: baseline; gap: 10px; padding: 6px 8px; border-radius: 8px; color: #334155; font: 12.5px/1.5 ${MONO}; overflow-wrap: anywhere; }
    .lines li:nth-child(odd) { background: rgba(15, 23, 42, .035); }
    .lines.steps li::before { counter-increment: n; content: counter(n); flex: none; min-width: 16px; color: #94a3b8; text-align: right; }
    .line { flex: 1; min-width: 0; white-space: pre-wrap; }
    .tag { flex: none; padding: 0 6px; border-radius: 5px; font: 600 11.5px/1.6 ${FONT}; }
    .tag.error { background: #ffe4e6; color: #be123c; }
    .tag.warn { background: #fef3c7; color: #92400e; }
    .method { flex: none; color: #64748b; font-weight: 600; }
    .status { flex: 0 1 auto; max-width: 45%; color: #e11d48; text-align: right; }
    .nudge { animation: nudge .3s; border-color: #f43f5e !important; box-shadow: 0 0 0 4px rgba(244, 63, 94, .16) !important; }
    @keyframes nudge { 25% { transform: translateX(-4px); } 75% { transform: translateX(4px); } }
    @media (max-width: 600px) {
      .dock { bottom: 10px; width: calc(100vw - 16px); padding: 8px; }
      .enter, .hint .keys { display: none; }
      .attached { justify-content: flex-start; }
    }
    @media (prefers-reduced-motion: reduce) { .dock, .rec, .nudge, .spinner { animation: none; } }`;

  const PILL_CSS = `
    .pill { display: inline-flex; align-items: center; gap: 8px; height: 36px; box-sizing: border-box; padding: 0 4px 0 14px; border-radius: 999px;
      background: rgba(255, 255, 255, .78); -webkit-backdrop-filter: blur(20px) saturate(180%); backdrop-filter: blur(20px) saturate(180%);
      border: 1px solid rgba(255, 255, 255, .65); box-shadow: 0 0 0 1px rgba(15, 23, 42, .07), 0 6px 20px rgba(15, 23, 42, .14), inset 0 1px 0 rgba(255, 255, 255, .7);
      color: #0f172a; font: 600 13px/1 ${FONT}; -webkit-font-smoothing: antialiased; user-select: none; animation: in .22s cubic-bezier(.2, .8, .2, 1); }
    @keyframes in { from { opacity: 0; transform: translateY(8px); } }
    .rec { flex: none; width: 8px; height: 8px; border-radius: 50%; background: #ef4444; box-shadow: 0 0 0 3px rgba(239, 68, 68, .18); animation: pulse 1.6s ease-in-out infinite; }
    @keyframes pulse { 50% { box-shadow: 0 0 0 5px rgba(239, 68, 68, .05); } }
    .label { padding-right: 6px; border-right: 1px solid rgba(15, 23, 42, .1); line-height: 18px; }
    .stop { display: inline-flex; align-items: center; gap: 6px; height: 28px; margin: 0; padding: 0 12px 0 10px; border: 0; border-radius: 999px; background: transparent; color: #1d4ed8; font: inherit; cursor: pointer; transition: background .15s; }
    .stop:hover { background: rgba(37, 99, 235, .1); }
    .stop:focus-visible { outline: 2px solid #3b82f6; outline-offset: 1px; }
    .stop:disabled { opacity: .6; cursor: progress; }
    .square { flex: none; width: 8px; height: 8px; border-radius: 2px; background: currentColor; }
    @media (prefers-reduced-motion: reduce) { .pill, .rec { animation: none; } }`;

  const TOAST_CSS = `
    .toast { position: relative; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; gap: 12px; width: min(380px, calc(100vw - 32px)); box-sizing: border-box; padding: 14px 10px 14px 14px; overflow: hidden; border-radius: 18px; ${GLASS} color: #0f172a; font: 14px/1.4 ${FONT}; -webkit-font-smoothing: antialiased; animation: in .22s cubic-bezier(.2, .8, .2, 1); }
    @keyframes in { from { opacity: 0; transform: translateY(10px) scale(.98); } }
    .badge { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%; }
    .badge.ok { background: #dcfce7; color: #16a34a; }
    .badge.warn { background: #fef3c7; color: #d97706; }
    .badge.error { background: #ffe4e6; color: #e11d48; }
    .badge.busy, .badge.rec { background: rgba(15, 23, 42, .05); }
    .body { padding-top: 5px; }
    .title { color: #0f172a; font-weight: 600; overflow-wrap: anywhere; }
    .text { margin-top: 2px; color: #64748b; font-size: 13px; overflow-wrap: anywhere; }
    .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
    .btn { display: inline-flex; align-items: center; gap: 6px; height: 32px; box-sizing: border-box; padding: 0 12px; border: 1px solid rgba(15, 23, 42, .1); border-radius: 10px; background: rgba(255, 255, 255, .88); color: #0f172a; font: 600 13px/1 ${FONT}; text-decoration: none; cursor: pointer; }
    .btn:hover { border-color: rgba(15, 23, 42, .18); background: #fff; }
    .btn.primary { border-color: transparent; ${BLUE} }
    .btn.primary:hover { filter: brightness(1.06); }
    .btn:focus-visible, .close:focus-visible { outline: 2px solid #3b82f6; outline-offset: 2px; }
    .close { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: #94a3b8; cursor: pointer; }
    .close:hover { background: rgba(15, 23, 42, .06); color: #0f172a; }
    .spinner { width: 16px; height: 16px; box-sizing: border-box; border: 2px solid rgba(37, 99, 235, .2); border-top-color: #2563eb; border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .rec-dot { width: 10px; height: 10px; border-radius: 50%; background: #ef4444; box-shadow: 0 0 0 4px rgba(239, 68, 68, .18); }
    .life { position: absolute; left: 0; bottom: 0; width: 100%; height: 2px; transform-origin: left; opacity: .7; }
    .toast.ok .life { background: #22c55e; }
    .toast.rec .life { background: #3b82f6; }
    .toast.warn .life { background: #f59e0b; }
    .toast.error .life { background: #f43f5e; }
    .busy .life, .held .life { display: none; }
    @keyframes life { to { transform: scaleX(0); } }
    @media (prefers-reduced-motion: reduce) { .toast, .spinner { animation: none; } }`;
})();

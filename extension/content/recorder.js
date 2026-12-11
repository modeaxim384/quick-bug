// Quick Bug recorder. Keeps a short log of what happened in this tab (your last clicks and inputs,
// console errors, failed requests) so a bug report can include it. The log stays in the tab and
// only goes anywhere when you capture a bug here. Password and card fields are never recorded.
(() => {
  if (window.top !== window) return;
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };
  if (globalThis.__quickBugRecorder?.alive()) return;
  globalThis.__quickBugRecorder = { alive };

  const LIMITS = { steps: 15, console: 20, network: 15 };
  const HANDOFF = '__quickbug_handoff';
  const UI_TAG = 'QUICK-BUG-UI';
  let log = { steps: [], console: [], network: [] };

  // Keep the log across reloads and page loads on the same site in this tab.
  try {
    const raw = sessionStorage.getItem(HANDOFF);
    if (raw) {
      sessionStorage.removeItem(HANDOFF);
      const saved = JSON.parse(raw);
      if (Date.now() - saved.at < 30 * 60 * 1000) {
        log = { steps: saved.steps || [], console: saved.console || [], network: saved.network || [] };
      }
    }
  } catch {
    // storage is blocked on this page
  }
  addEventListener('pagehide', () => {
    if (!alive()) return;
    try {
      sessionStorage.setItem(HANDOFF, JSON.stringify({ at: Date.now(), ...log }));
    } catch {
      // storage is blocked or full
    }
  });
  addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    try {
      sessionStorage.removeItem(HANDOFF);
    } catch {
      // ignore
    }
    step(`Went back to ${place()}`);
  });

  function add(list, entry, same, withinMs = Infinity) {
    const items = log[list];
    const last = items[items.length - 1];
    if (last && same(last, entry) && entry.t - last.t < withinMs) {
      last.count = (last.count || 1) + 1;
      last.t = entry.t;
      return;
    }
    items.push(entry);
    if (items.length > LIMITS[list]) items.splice(0, items.length - LIMITS[list]);
  }
  const step = (text) => add('steps', { t: Date.now(), text }, (a, b) => a.text === b.text, 3000);
  const place = () => location.pathname + location.search + (/^#!?\//.test(location.hash) ? location.hash : '');

  if (document.readyState === 'loading') {
    const nav = performance.getEntriesByType('navigation')[0];
    const verb = nav?.type === 'reload' ? 'Reloaded' : nav?.type === 'back_forward' ? 'Went back to' : 'Opened';
    step(`${verb} ${place()}`);
  }

  // Console errors, failed requests and in-app navigation, from page-hooks.js
  document.addEventListener('__quickbug', (event) => {
    let d;
    try {
      d = JSON.parse(event.detail);
    } catch {
      return;
    }
    const t = Date.now();
    if (d.kind === 'console') {
      add('console', {
        t,
        level: d.level === 'warn' ? 'warn' : 'error',
        text: String(d.text || '').slice(0, 600),
        stack: String(d.stack || '').slice(0, 500),
      }, (a, b) => a.level === b.level && a.text === b.text);
    } else if (d.kind === 'network') {
      add('network', {
        t,
        method: String(d.method || 'GET').slice(0, 10),
        url: String(d.url || '').slice(0, 500),
        status: typeof d.status === 'number' ? d.status : 'failed',
        statusText: String(d.statusText || '').slice(0, 120),
        what: String(d.what || '').slice(0, 20), // img, script, link… for files that failed to load
        ms: typeof d.ms === 'number' ? d.ms : null,
      }, (a, b) => a.method === b.method && a.url === b.url && a.status === b.status);
    } else if (d.kind === 'nav') {
      step(`Went to ${String(d.place || '').slice(0, 200)}`);
    }
  });

  // Your clicks and inputs
  const CLICKABLE = [
    'a[href]', 'button', 'summary', 'label', 'select', 'input', 'textarea', '[onclick]',
    '[role=button]', '[role=link]', '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]',
    '[role=tab]', '[role=option]', '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=treeitem]',
  ].join(',');
  const TEXT_FIELD = 'textarea, input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=hidden])';
  const SET_FIELD = 'input[type=range], input[type=color], input[type=date], input[type=time], input[type=datetime-local], input[type=month], input[type=week]';
  const EDITABLE = '[contenteditable]:not([contenteditable=false])';
  const SENSITIVE = /pass|pwd|secret|token|otp|one.?time|cvc|cvv|card.?num|cc-?num|iban|ssn|\bpin\b/i;

  const fromQuickBug = (event) => event.composedPath().some((node) => node.nodeName === UI_TAG);
  const clean = (value, max = 50) => {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  // innerText keeps the gaps between blocks ("Welcome back Sign in"), textContent runs them together.
  const textOf = (el, max) => clean(String(el?.innerText ?? el?.textContent ?? '').slice(0, 300), max);

  // A short name for something with text inside: its text if short, else its heading.
  function shortTextOf(el) {
    const text = textOf(el, 300);
    if (text.length <= 50) return text;
    const heading = el.querySelector('h1, h2, h3, h4, h5, h6, [role=heading], legend, strong, b');
    const name = heading && textOf(heading);
    return name || clean(text);
  }

  const pointer = (el) => getComputedStyle(el).cursor === 'pointer';
  const isPage = (el) => el === document.documentElement || el === document.body;

  // The element a click was meant for: a real control, or (for apps that make divs clickable)
  // the outermost element under the pointer that shows a hand cursor. Null for a click on
  // plain page content, such as the background of a card.
  function clickTarget(path) {
    const control = path.find((node) => node.matches(CLICKABLE));
    if (control) return control;
    let el = path.slice(0, 8).find((node) => !isPage(node) && pointer(node));
    if (!el) return null;
    for (let up = 0; up < 6 && el.parentElement && !isPage(el.parentElement) && pointer(el.parentElement); up++) el = el.parentElement;
    return el;
  }

  function nameOf(el) {
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    const ids = el.getAttribute('aria-labelledby');
    if (ids) {
      const t = clean(ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' '));
      if (t) return t;
    }
    if (el.labels?.length) {
      const t = textOf(el.labels[0]);
      if (t) return t;
    }
    if (el.matches('input[type=button], input[type=submit], input[type=reset]')) return clean(el.value);
    if (!el.matches('input, textarea, select')) {
      const t = shortTextOf(el);
      if (t) return t;
    }
    const img = el.localName === 'img' ? el : el.querySelector('img[alt]');
    if (img?.alt) return clean(img.alt);
    return clean(el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '');
  }

  function kindOf(el) {
    const role = el.getAttribute('role');
    if (role) return role.replace(/^menuitem/, 'menu item ').trim();
    const tag = el.localName;
    if (tag === 'a') return 'link';
    if (tag === 'button' || el.matches('input[type=button], input[type=submit], input[type=reset], input[type=image]')) return 'button';
    if (tag === 'select') return 'dropdown';
    if (tag === 'input' || tag === 'textarea') return 'field';
    if (tag === 'summary') return 'toggle';
    if (tag === 'img') return 'image';
    return '';
  }

  function describe(el) {
    const kind = kindOf(el);
    const name = nameOf(el);
    if (kind && name) return `${kind} "${name}"`;
    if (name) return `"${name}"`;
    if (kind) return kind;
    const classes = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    return `<${el.localName}${el.id ? `#${el.id}` : classes ? `.${classes}` : ''}>`;
  }

  const labelOf = (el) => {
    const name = nameOf(el);
    return name ? `"${name}"` : 'a field';
  };

  function isSensitive(el) {
    if (el.type === 'password') return true;
    if (/cc-|password|one-time-code/i.test(el.getAttribute('autocomplete') || '')) return true;
    const hints = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.labels?.[0]?.textContent];
    return SENSITIVE.test(hints.filter(Boolean).join(' '));
  }

  const typed = new WeakMap();
  function noteTyping(el) {
    if (!(el instanceof Element) || !el.matches(TEXT_FIELD)) return;
    const value = String(el.value ?? '');
    if (typed.get(el) === value) return;
    typed.set(el, value);
    if (isSensitive(el)) step(`Typed into ${labelOf(el)} (value hidden)`);
    else if (el.matches(SET_FIELD)) step(`Set ${labelOf(el)} to "${clean(value, 60)}"`);
    else if (!value) step(`Cleared ${labelOf(el)}`);
    else step(`Typed "${clean(value, 60)}" into ${labelOf(el)}`);
  }

  document.addEventListener('click', (event) => {
    if (!event.isTrusted || fromQuickBug(event)) return;
    const path = event.composedPath().filter((node) => node instanceof Element);
    const el = clickTarget(path);
    if (!el) {
      // Plain content: worth a step only when it's a short bit of text, like a word or a number.
      const text = path[0] && !isPage(path[0]) ? textOf(path[0], 300) : '';
      if (text && text.length <= 50) step(`Clicked "${text}"`);
      return;
    }
    // Fields, dropdowns and checkboxes are recorded when their value changes.
    if (el.matches(`select, input, textarea, ${EDITABLE}`) && !el.matches('input[type=button], input[type=submit], input[type=reset], input[type=image]')) return;
    if (el.localName === 'label' && el.control?.matches('input, select, textarea')) return;
    step(`Clicked ${describe(el)}`);
  }, true);

  document.addEventListener('change', (event) => {
    if (!event.isTrusted || fromQuickBug(event)) return;
    const el = event.composedPath()[0];
    if (!(el instanceof Element)) return;
    if (el.localName === 'select') {
      step(`Selected "${clean([...el.selectedOptions].map((o) => o.text).join(', '))}" in ${labelOf(el)}`);
    } else if (el.type === 'checkbox') {
      step(`${el.checked ? 'Checked' : 'Unchecked'} ${labelOf(el)}`);
    } else if (el.type === 'radio') {
      step(`Chose ${labelOf(el)}`);
    } else if (el.type === 'file') {
      const names = [...(el.files || [])].map((f) => `"${clean(f.name, 40)}"`).join(', ');
      step(`Chose ${names || 'no file'} for ${labelOf(el)}`);
    } else {
      noteTyping(el);
    }
  }, true);

  document.addEventListener('keydown', (event) => {
    if (!event.isTrusted || event.repeat || fromQuickBug(event)) return;
    const el = event.composedPath()[0];
    if (event.key === 'Enter' && el instanceof Element && el.matches('input')) {
      noteTyping(el);
      step(`Pressed Enter in ${labelOf(el)}`);
    } else if (event.key === 'Escape') {
      step('Pressed Escape');
    }
  }, true);

  document.addEventListener('submit', (event) => {
    if (fromQuickBug(event)) return;
    const form = event.target;
    const name = form instanceof Element ? clean(form.getAttribute('aria-label') || form.getAttribute('name') || form.id || '') : '';
    step(name ? `Submitted form "${name}"` : 'Submitted the form');
  }, true);

  function focusedField() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'qb:collect') return;
    noteTyping(focusedField()); // text typed but not yet committed with Tab or Enter
    const ua = navigator.userAgentData;
    sendResponse({
      steps: log.steps,
      console: log.console,
      network: log.network,
      page: {
        url: location.href,
        title: document.title,
        viewport: { width: innerWidth, height: innerHeight },
        dpr: devicePixelRatio,
        screen: { width: screen.width, height: screen.height },
        language: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: navigator.userAgent,
        brands: ua?.brands?.map((b) => ({ brand: b.brand, version: b.version })) || [],
        platform: ua?.platform || '',
      },
    });
  });
})();

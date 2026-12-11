// Quick Bug, page side. Runs in the page's own JavaScript world so it can see console errors,
// failed requests and in-app navigation. It only passes them to recorder.js in the same tab;
// nothing leaves the page unless you capture a bug on it.
(() => {
  const FLAG = Symbol.for('quick-bug.page-hooks');
  if (window[FLAG]) return;
  Object.defineProperty(window, FLAG, { value: true });

  const emit = (data) => {
    try {
      document.dispatchEvent(new CustomEvent('__quickbug', { detail: JSON.stringify(data) }));
    } catch {
      // never break the page
    }
  };
  const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
  const stackOf = (error) =>
    error && typeof error.stack === 'string'
      ? error.stack.split('\n').filter((line) => /^\s*at\s/.test(line)).slice(0, 3).map((line) => line.trim()).join('\n')
      : '';
  const show = (value) => {
    try {
      if (value instanceof Error) return `${value.name}: ${value.message}`;
      if (typeof value === 'string') return value;
      if (value === undefined) return 'undefined';
      if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
      if (typeof Node !== 'undefined' && value instanceof Node) return `<${value.nodeName.toLowerCase()}>`;
      return clip(JSON.stringify(value) ?? String(value), 300);
    } catch {
      return String(value);
    }
  };
  const absolute = (url) => {
    try {
      return new URL(String(url), location.href).href;
    } catch {
      return String(url);
    }
  };

  // Console errors and warnings
  for (const level of ['error', 'warn']) {
    const original = console[level];
    if (typeof original !== 'function') continue;
    console[level] = function (...args) {
      emit({ kind: 'console', level, text: clip(args.map(show).join(' '), 600), stack: stackOf(args.find((a) => a instanceof Error)) });
      return original.apply(this, args);
    };
  }

  // Uncaught errors, and images/scripts/styles that failed to load
  window.addEventListener('error', (event) => {
    const target = event.target;
    if (target && target !== window && target.tagName) {
      const url = target.currentSrc || target.src || target.href;
      if (!url) return;
      const timing = performance.getEntriesByName(String(url)).pop();
      emit({ kind: 'network', method: 'GET', url: absolute(url), status: timing?.responseStatus || 'failed', what: target.tagName.toLowerCase() });
      return;
    }
    const where = event.filename ? `at ${event.filename}:${event.lineno}:${event.colno}` : '';
    emit({ kind: 'console', level: 'error', text: clip(`Uncaught ${event.error ? show(event.error) : event.message}`, 600), stack: stackOf(event.error) || where });
  }, true);

  window.addEventListener('unhandledrejection', (event) => {
    emit({ kind: 'console', level: 'error', text: clip(`Unhandled promise rejection: ${show(event.reason)}`, 600), stack: stackOf(event.reason) });
  });

  // fetch() calls that failed or returned 4xx/5xx
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      const started = performance.now();
      let method = 'GET';
      let url = '';
      try {
        if (typeof Request !== 'undefined' && input instanceof Request) {
          method = input.method;
          url = input.url;
        } else {
          url = String(input);
        }
        if (init && init.method) method = String(init.method);
        url = absolute(url);
      } catch {
        // keep defaults
      }
      // The app gets a promise that settles exactly like fetch's own, so a failure nobody handles
      // still shows up as "Uncaught (in promise)" for the app, as it would without Quick Bug.
      return nativeFetch.apply(this, arguments).then(
        (response) => {
          if (response.status >= 400) {
            emit({ kind: 'network', method: method.toUpperCase(), url, status: response.status, statusText: response.statusText, ms: Math.round(performance.now() - started) });
          }
          return response;
        },
        (error) => {
          if (!(error && error.name === 'AbortError')) {
            emit({ kind: 'network', method: method.toUpperCase(), url, status: 'failed', statusText: clip(String((error && error.message) || error), 120), ms: Math.round(performance.now() - started) });
          }
          throw error;
        },
      );
    };
  }

  // XMLHttpRequest calls that failed or returned 4xx/5xx
  const Xhr = window.XMLHttpRequest;
  if (Xhr) {
    const info = new WeakMap();
    const watched = new WeakSet();
    const open = Xhr.prototype.open;
    const send = Xhr.prototype.send;
    Xhr.prototype.open = function (method, url) {
      try {
        info.set(this, { method: String(method).toUpperCase(), url: absolute(url) });
      } catch {
        // ignore
      }
      return open.apply(this, arguments);
    };
    Xhr.prototype.send = function () {
      const meta = info.get(this);
      if (meta) {
        meta.started = performance.now();
        meta.aborted = false;
        if (!watched.has(this)) {
          watched.add(this);
          this.addEventListener('abort', () => {
            const m = info.get(this);
            if (m) m.aborted = true;
          });
          this.addEventListener('loadend', () => {
            const m = info.get(this);
            if (!m || m.aborted) return;
            const ms = Math.round(performance.now() - m.started);
            if (this.status >= 400) emit({ kind: 'network', method: m.method, url: m.url, status: this.status, statusText: this.statusText, ms });
            else if (this.status === 0) emit({ kind: 'network', method: m.method, url: m.url, status: 'failed', statusText: 'network error', ms });
          });
        }
      }
      return send.apply(this, arguments);
    };
  }

  // In-app navigation (single-page apps)
  const place = () => location.pathname + location.search + (/^#!?\//.test(location.hash) ? location.hash : '');
  let lastPlace = place();
  const navigated = () => {
    const now = place();
    if (now === lastPlace) return;
    lastPlace = now;
    emit({ kind: 'nav', place: now });
  };
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    if (typeof original !== 'function') continue;
    history[name] = function () {
      const result = original.apply(this, arguments);
      navigated();
      return result;
    };
  }
  window.addEventListener('popstate', navigated);
  window.addEventListener('hashchange', navigated);
})();

// The wrappers above sit on the stack whenever the page calls console.error/warn, fetch or
// history.pushState, so without the two lines below Chrome would list the page's own messages as
// Quick Bug errors on chrome://extensions, and DevTools would show this file as their source.
// sourceURL gives this script a name that isn't an extension address, so Chrome doesn't file
// them under Quick Bug. The source map marks it for DevTools' ignore list ("x_google_ignoreList"),
// so DevTools skips it and shows the line in your app that made the call. Decoded, the map is:
// {"version":3,"file":"page-hooks.js","sources":["quick-bug-page-hooks.js"],"sourcesContent":["// Quick Bug's page hooks listen to console errors, failed requests and in-app navigation.\n// DevTools hides them from stack traces, so your app's own code shows as the source.\n// The code is in the Quick Bug extension folder: content/page-hooks.js\n"],"names":[],"mappings":"AAAA","x_google_ignoreList":[0]}
//# sourceURL=quick-bug://page-hooks.js
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicGFnZS1ob29rcy5qcyIsInNvdXJjZXMiOlsicXVpY2stYnVnLXBhZ2UtaG9va3MuanMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8gUXVpY2sgQnVnJ3MgcGFnZSBob29rcyBsaXN0ZW4gdG8gY29uc29sZSBlcnJvcnMsIGZhaWxlZCByZXF1ZXN0cyBhbmQgaW4tYXBwIG5hdmlnYXRpb24uXG4vLyBEZXZUb29scyBoaWRlcyB0aGVtIGZyb20gc3RhY2sgdHJhY2VzLCBzbyB5b3VyIGFwcCdzIG93biBjb2RlIHNob3dzIGFzIHRoZSBzb3VyY2UuXG4vLyBUaGUgY29kZSBpcyBpbiB0aGUgUXVpY2sgQnVnIGV4dGVuc2lvbiBmb2xkZXI6IGNvbnRlbnQvcGFnZS1ob29rcy5qc1xuIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiJBQUFBIiwieF9nb29nbGVfaWdub3JlTGlzdCI6WzBdfQ==

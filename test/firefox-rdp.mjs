// A small client for Firefox's Remote Debugging Protocol, the one web-ext and about:debugging use.
// The Firefox test needs it to install Quick Bug as a temporary add-on and to run code in its
// background page: Playwright can't open moz-extension:// pages.
import net from 'node:net';

export async function connect(port, timeout = 20_000) {
  const socket = await new Promise((resolve, reject) => {
    const end = Date.now() + timeout;
    const attempt = () => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => resolve(s));
      s.once('error', () => (Date.now() > end ? reject(new Error(`Firefox's debugger server didn't answer on port ${port}`)) : setTimeout(attempt, 200)));
    };
    attempt();
  });

  const replies = new Map(); // actor -> waiting requests, answered in order
  const results = new Map(); // evaluation resultID -> resolve
  const early = new Map(); // evaluation results that came before their resultID did
  const targets = []; // pages a watcher reported: { actor, consoleActor, url, ... }
  let greeted;
  const greeting = new Promise((resolve) => { greeted = resolve; });
  let buffer = Buffer.alloc(0);

  function dispatch(packet) {
    if (packet.from === 'root' && packet.applicationType) return greeted(packet);
    if (packet.type === 'evaluationResult') {
      const done = results.get(packet.resultID);
      if (done) {
        results.delete(packet.resultID);
        done(packet);
      } else {
        early.set(packet.resultID, packet);
      }
      return;
    }
    if (packet.type === 'target-available-form') return targets.push(packet.target);
    if (packet.type && !packet.error && !replies.get(packet.from)?.length) return; // an event nobody asked for
    replies.get(packet.from)?.shift()?.(packet);
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const colon = buffer.indexOf(':');
      if (colon < 0) return;
      const length = Number(buffer.subarray(0, colon).toString());
      if (buffer.length < colon + 1 + length) return;
      const packet = JSON.parse(buffer.subarray(colon + 1, colon + 1 + length).toString('utf8'));
      buffer = buffer.subarray(colon + 1 + length);
      dispatch(packet);
    }
  });

  function request(packet) {
    return new Promise((resolve, reject) => {
      if (!replies.has(packet.to)) replies.set(packet.to, []);
      replies.get(packet.to).push((reply) => (reply.error ? reject(new Error(`${reply.error}: ${reply.message || ''}`)) : resolve(reply)));
      const json = Buffer.from(JSON.stringify(packet), 'utf8');
      socket.write(Buffer.concat([Buffer.from(`${json.length}:`), json]));
    });
  }

  await greeting;
  const root = await request({ to: 'root', type: 'getRoot' });

  return {
    async installTemporaryAddon(addonPath) {
      const { addon } = await request({ to: root.addonsActor, type: 'installTemporaryAddon', addonPath, openDevTools: false });
      return addon;
    },

    // Runs `source` (an async function body) in the add-on's background page and returns its
    // JSON-able result.
    async background(addonId) {
      const { addons } = await request({ to: 'root', type: 'listAddons' });
      const descriptor = addons.find((a) => a.id === addonId);
      if (!descriptor) throw new Error(`${addonId} isn't installed`);
      // The add-on's pages come through a watcher; the background page is the one Firefox generates.
      const { actor: watcher } = await request({ to: descriptor.actor, type: 'getWatcher', isServerTargetSwitchingEnabled: true });
      await request({ to: watcher, type: 'watchTargets', targetType: 'frame' });
      const isBackground = (t) => /_generated_background_page\.html$/.test(t.url || '');
      const end = Date.now() + 10_000;
      while (!targets.some(isBackground)) {
        if (Date.now() > end) throw new Error(`No background page. Pages seen: ${targets.map((t) => t.url).join(', ') || 'none'}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const form = targets.find(isBackground);
      return async function evaluate(source, arg) {
        const text = `(async (arg) => JSON.stringify(await (async () => { ${source} })(arg)))(${JSON.stringify(arg ?? null)})`;
        const { resultID } = await request({ to: form.consoleActor, type: 'evaluateJSAsync', text, mapped: { await: true } });
        const packet = early.get(resultID) || (await new Promise((resolve) => results.set(resultID, resolve)));
        early.delete(resultID);
        if (packet.hasException) {
          const message = packet.exceptionMessage || packet.exception?.preview?.message || JSON.stringify(packet.exception);
          throw new Error(`In the background page: ${message}`);
        }
        let value = packet.result;
        if (value?.type === 'longString') {
          const { substring } = await request({ to: value.actor, type: 'substring', start: 0, end: value.length });
          value = substring;
        }
        if (value?.type === 'undefined' || value === undefined) return undefined;
        return JSON.parse(value);
      };
    },

    close: () => socket.end(),
  };
}

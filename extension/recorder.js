// Firefox's instant replay recorder: a pinned tab that holds the shared window's video and keeps
// its last 30 seconds. Chrome records tabs with the offscreen page instead.
import { WindowReplay } from './lib/window-replay.js';
import { store } from './lib/store.js';

const $ = (selector) => document.querySelector(selector);
const forTab = Number(new URLSearchParams(location.search).get('tab')) || null;
const replay = new WindowReplay({ seconds: 30 });
const send = (message) => chrome.runtime.sendMessage({ target: 'background', ...message }).catch(() => {});

replay.onended = () => {
  // Stopped from Firefox's sharing indicator, or the window closed
  send({ type: 'replay:ended', tabId: forTab });
};

async function start(getStream) {
  $('#start').disabled = true;
  $('#ask-status').textContent = '';
  try {
    const stream = await getStream();
    replay.start(stream);
  } catch (error) {
    $('#start').disabled = false;
    const text = error?.name === 'NotAllowedError' ? "Firefox didn't share a window. Click Start to try again." : `Couldn't start: ${error?.message || error}`;
    $('#ask-status').textContent = text;
    $('#ask-status').className = 'status bad';
    send({ type: 'replay:window-failed', tabId: forTab, error: text });
    return false;
  }
  $('#ask').hidden = true;
  $('#on').hidden = false;
  document.title = 'Recording · Quick Bug';
  try {
    const page = forTab && (await chrome.tabs.get(forTab));
    if (page?.title) $('#for-page').textContent = page.title;
  } catch {
    // the page was closed
  }
  await send({ type: 'replay:window-started', tabId: forTab });
  return true;
}

$('#start').addEventListener('click', () => start(() => navigator.mediaDevices.getDisplayMedia({
  video: { frameRate: { ideal: 15, max: 15 }, width: { max: 1920 }, height: { max: 1920 } },
  audio: false,
})));
$('#back').addEventListener('click', () => forTab && chrome.tabs.update(forTab, { active: true }).catch(() => {}));
$('#stop').addEventListener('click', () => send({ type: 'replay:user-stop', tabId: forTab }));

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'recorder') return false;
  (async () => {
    switch (message.type) {
      case 'replay:snapshot': {
        if (!replay.running || message.tabId !== forTab) return { ok: true, clip: null };
        const clip = await replay.snapshot();
        if (!clip) return { ok: true, clip: null };
        await store.put('blobs', clip.blob, message.key);
        return { ok: true, clip: { key: message.key, seconds: clip.seconds, bytes: clip.blob.size } };
      }
      case 'replay:stop':
        replay.stop();
        return { ok: true };
      case 'replay:ping':
        return { ok: true, running: replay.running, tabId: forTab };
      default:
        return { ok: false, error: `Unknown message ${message.type}` };
    }
  })().then(sendResponse, (error) => sendResponse({ ok: false, error: String(error?.message || error) }));
  return true;
});

// For the automated test (test/firefox.mjs): start with a stream it makes, as no one can click
// through Firefox's share prompt there.
globalThis.quickBugRecorder = { start, running: () => replay.running };

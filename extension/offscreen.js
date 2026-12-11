// Hidden page that records the tab for instant replay (service workers can't hold a video stream).
import { ReplayBuffer } from './lib/replay.js';
import { store } from './lib/store.js';

const replay = new ReplayBuffer({ seconds: 30 });
let recordingTabId = null;

replay.onended = () => {
  const tabId = recordingTabId;
  recordingTabId = null;
  chrome.runtime.sendMessage({ target: 'background', type: 'replay:ended', tabId }).catch(() => {});
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  handle(message).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error?.message || error) }));
  return true;
});

async function handle(message) {
  switch (message.type) {
    case 'replay:start': {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: message.streamId,
            maxWidth: 1280,
            maxHeight: 1280,
            maxFrameRate: 15,
          },
        },
      });
      replay.start(stream);
      recordingTabId = message.tabId;
      return { ok: true };
    }
    case 'replay:stop':
      replay.stop();
      recordingTabId = null;
      return { ok: true };
    case 'replay:snapshot': {
      if (!replay.running || recordingTabId !== message.tabId) return { ok: true, clip: null };
      const clip = replay.snapshot();
      if (!clip) return { ok: true, clip: null };
      await store.put('blobs', clip.blob, message.key);
      return { ok: true, clip: { key: message.key, seconds: clip.seconds, bytes: clip.blob.size } };
    }
    default:
      return { ok: false, error: `Unknown message ${message.type}` };
  }
}

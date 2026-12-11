// Quick Bug background (a service worker in Chrome, an event page in Firefox): takes captures, files them on GitHub, runs instant replay.
import { getSettings, saveSettings } from './lib/settings.js';
import { store } from './lib/store.js';
import { createClient, commitFiles, createIssue, listRepos, blobToBase64, textToBase64, fileLinks } from './lib/github.js';
import { buildReport, folderName } from './lib/report.js';

const BRANCH = 'bug-reports';
const FOLDER = 'bug-reports';
const RETRY_ALARM = 'quick-bug-retry';
const KEEP_FILED = 100;
const DEFAULT_TITLE = 'Quick Bug: capture a bug';
// Instant replay. Chrome records a tab (tabCapture and an offscreen page). Firefox has neither, so
// there a pinned recorder tab records a window the person shares (recorder.html).
const REPLAY_MODE = chrome.tabCapture?.getMediaStreamId && chrome.offscreen
  ? 'tab'
  : typeof MediaRecorder === 'function' && globalThis.navigator?.mediaDevices ? 'window' : null;
const CAN_REPLAY = Boolean(REPLAY_MODE);

// ---------------------------------------------------------------- entry points

chrome.runtime.onInstalled.addListener(({ reason }) => {
  chrome.contextMenus.removeAll(() => {
    if (CAN_REPLAY) chrome.contextMenus.create({ id: 'replay', title: 'Start or stop instant replay on this tab', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'settings', title: 'Settings and recent bugs', contexts: ['action'] });
  });
  if (reason === 'install') chrome.runtime.openOptionsPage();
  refreshBadge();
});

chrome.runtime.onStartup.addListener(() => {
  refreshBadge();
  retryQueued();
});

chrome.action.onClicked.addListener((tab) => startCapture(tab));

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'capture-bug') startCapture(tab);
  if (command === 'toggle-replay') toggleReplay(tab);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'replay') toggleReplay(tab);
  if (info.menuItemId === 'settings') chrome.runtime.openOptionsPage();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RETRY_ALARM) retryQueued();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await replayTab()) === tabId) return stopReplay();
  const { recorderTabId = null, recorderFor = null } = await chrome.storage.session.get(['recorderTabId', 'recorderFor']);
  if (recorderTabId !== tabId) return;
  // Firefox's recorder tab was closed: that stops instant replay, or cancels turning it on.
  await chrome.storage.session.set({ recorderTabId: null });
  await stopReplay();
  if (recorderFor) chrome.tabs.sendMessage(recorderFor, { type: 'qb:recording', on: false }, { frameId: 0 }).catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (!change.status || (await replayTab()) !== tabId) return;
  if (change.status === 'loading') showRecBadge(tabId);
  if (change.status === 'complete') showRecording(tabId, true); // a new page: show its Recording pill
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || ['offscreen', 'recorder', 'options'].includes(message.target)) return false;
  const answer = (promise) => {
    promise.then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
    return true;
  };
  switch (message.type) {
    case 'qb:submit':
      submitCapture(message, sender.tab?.id).catch((error) => console.error('Quick Bug: submit failed', error));
      sendResponse({ ok: true });
      return false;
    case 'qb:cancel':
      return answer(discardCapture(message.captureId).then(() => ({ ok: true })));
    case 'qb:list-repos':
      return answer(reposForPicker());
    case 'qb:open-settings':
      chrome.runtime.openOptionsPage();
      sendResponse({ ok: true });
      return false;
    case 'qb:replay-on':
      return answer(sender.tab?.id ? startReplay(sender.tab.id) : Promise.resolve({ ok: false, error: 'no tab' }));
    case 'qb:replay-off':
      return answer(stopReplayIn(sender.tab?.id));
    case 'qb:replay-state':
      return answer(replayTab().then((id) => ({ on: Boolean(sender.tab?.id) && id === sender.tab.id })));
    case 'qb:retry':
      return answer(retryOne(message.id).then(() => ({ ok: true })));
    case 'qb:retry-all':
      return answer(retryQueued({ includeFailed: true }).then(() => ({ ok: true })));
    case 'qb:delete':
      return answer(deleteBug(message.id).then(() => ({ ok: true })));
    case 'replay:ended':
      return answer(replayEnded(message.tabId).then(() => ({ ok: true })));
    case 'replay:window-started':
      return answer(windowReplayStarted(message.tabId, sender.tab));
    case 'replay:window-failed':
      if (message.tabId) chrome.tabs.sendMessage(message.tabId, { type: 'qb:recording', on: false, error: message.error }, { frameId: 0 }).catch(() => {});
      sendResponse({ ok: true });
      return false;
    case 'replay:user-stop':
      return answer(stopReplay().then(() => ({ ok: true })));
    default:
      return false;
  }
});

// ---------------------------------------------------------------- capture

const preparing = new Set();

async function startCapture(tab) {
  if (!tab?.id || preparing.has(tab.id)) return;
  if (!/^https?:/i.test(tab.url || '')) {
    flashBadge(tab.id, "Quick Bug can't capture this kind of page (only http and https pages).");
    return;
  }
  preparing.add(tab.id);
  try {
    let state = null;
    try {
      state = await chrome.tabs.sendMessage(tab.id, { type: 'qb:prepare' }, { frameId: 0 });
    } catch {
      // the capture screen isn't in this page yet
    }
    if (state?.open) return; // already capturing here

    const id = crypto.randomUUID();
    const shotUrl = await screenshot(tab.windowId);
    const [clip, info, settings] = await Promise.all([snapshotReplay(tab.id, id), collectPageInfo(tab), getSettings()]);
    const origin = new URL(tab.url).origin;
    await store.put('blobs', await (await fetch(shotUrl)).blob(), `${id}:shot`);
    await store.put('captures', { id, tabId: tab.id, created: Date.now(), origin, info, clip });
    dropStaleCaptures();

    await injectUi(tab.id);
    await chrome.tabs.sendMessage(tab.id, {
      type: 'qb:open',
      captureId: id,
      shot: shotUrl,
      clip,
      repo: settings.siteRepos[origin] || '',
      lastRepo: settings.lastRepo,
      hasToken: Boolean(settings.token),
      canReplay: CAN_REPLAY,
      replayOn: (await replayTab()) === tab.id,
      shortcuts: await shortcutLabels(),
      details: { steps: info.steps, console: info.console, network: info.network, missing: Boolean(info.missingRecorder) },
    }, { frameId: 0 });
  } catch (error) {
    console.error('Quick Bug: capture failed', error);
    flashBadge(tab.id, `Quick Bug couldn't capture this page: ${error.message}`);
  } finally {
    preparing.delete(tab.id);
  }
}

// Chrome allows two screenshots a second; wait and try again if we hit that.
async function screenshot(windowId) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    } catch (error) {
      if (attempt >= 4 || !/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(error.message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
}

function injectUi(tabId) {
  return chrome.scripting.executeScript({ target: { tabId }, files: ['content/overlay.js'] });
}

async function collectPageInfo(tab) {
  const ask = () => chrome.tabs.sendMessage(tab.id, { type: 'qb:collect' }, { frameId: 0 });
  try {
    const info = await ask();
    if (info) return info;
  } catch {
    // no recorder in this page
  }
  // The page was open before Quick Bug was installed or updated: start recording now for next time.
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page-hooks.js'], world: 'MAIN' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/recorder.js'] });
    const info = await ask();
    if (info) return { ...info, missingRecorder: true };
  } catch {
    // a page we may not script
  }
  return { steps: [], console: [], network: [], page: { url: tab.url, title: tab.title }, missingRecorder: true };
}

async function submitCapture(message, tabId) {
  const capture = await store.get('captures', message.captureId);
  if (!capture) {
    toast(tabId, { state: 'error', title: 'That capture expired', text: 'Capture the bug again.' });
    return;
  }
  const shot = await store.get('blobs', `${capture.id}:shot`);
  if (message.boxes?.length) await store.put('blobs', await drawBoxes(shot, message.boxes, message.viewport), `${capture.id}:shot`);

  const bug = {
    id: capture.id,
    created: capture.created,
    title: String(message.title).trim().slice(0, 200),
    repo: message.repo,
    origin: capture.origin,
    info: capture.info,
    boxes: message.boxes || [],
    clip: capture.clip,
    status: 'queued',
    progress: {},
    attempts: 0,
  };
  await store.put('bugs', bug);
  await store.delete('captures', capture.id);

  const settings = await getSettings();
  if (bug.repo && (settings.siteRepos[bug.origin] !== bug.repo || settings.lastRepo !== bug.repo)) {
    await saveSettings({ siteRepos: { ...settings.siteRepos, [bug.origin]: bug.repo }, lastRepo: bug.repo });
  }
  await fileBug(bug, tabId);
}

async function discardCapture(id) {
  if (!id) return;
  await store.delete('captures', id);
  await store.delete('blobs', `${id}:shot`);
  await store.delete('blobs', `${id}:clip`);
}

async function dropStaleCaptures() {
  const hourAgo = Date.now() - 60 * 60 * 1000;
  for (const capture of await store.getAll('captures')) {
    if (capture.created < hourAgo) await discardCapture(capture.id);
  }
}

async function drawBoxes(blob, boxes, viewport) {
  const image = await createImageBitmap(blob);
  const scale = image.width / (viewport?.width || image.width);
  const canvas = new OffscreenCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const line = Math.max(2, Math.round(3 * scale));
  ctx.lineWidth = line;
  ctx.strokeStyle = '#ef4444';
  for (const b of boxes) ctx.strokeRect(b.x * scale - line / 2, b.y * scale - line / 2, b.w * scale + line, b.h * scale + line);
  return canvas.convertToBlob({ type: 'image/png' });
}

// ---------------------------------------------------------------- filing on GitHub

const filing = new Set();

async function fileBug(bug, tabId) {
  if (filing.has(bug.id)) return;
  filing.add(bug.id);
  const keepAwake = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
  try {
    bug.status = 'filing';
    await store.put('bugs', bug);
    notifySettingsPage();

    const settings = await getSettings();
    if (!settings.token) throw Object.assign(new Error("GitHub isn't connected yet."), { setup: true });
    if (!bug.repo) throw Object.assign(new Error('No repo chosen for this site.'), { setup: true });
    const call = createClient(settings);
    const folder = `${FOLDER}/${folderName(bug)}`;
    const links = fileLinks({ webBase: settings.webBase, repo: bug.repo, branch: BRANCH, folder });
    const report = buildReport(bug, { screenshot: links.file('screenshot.png'), replay: links.file('replay.webm'), folder: links.folder }, { canReplay: CAN_REPLAY });

    if (!bug.progress.commit) {
      const files = [
        { path: `${folder}/report.md`, base64: await textToBase64(report.markdown) },
        { path: `${folder}/screenshot.png`, base64: await blobToBase64(await store.get('blobs', `${bug.id}:shot`)) },
      ];
      const clip = bug.clip && (await store.get('blobs', `${bug.id}:clip`));
      if (clip) files.push({ path: `${folder}/replay.webm`, base64: await blobToBase64(clip) });
      bug.progress.commit = await commitFiles(call, bug.repo, BRANCH, files, `Bug report: ${bug.title}`);
      await store.put('bugs', bug);
    }
    if (!bug.progress.issue) {
      bug.progress.issue = await createIssue(call, bug.repo, { title: bug.title, body: report.issueBody, labels: settings.labels });
    }

    bug.status = 'filed';
    bug.issue = bug.progress.issue;
    bug.error = '';
    bug.filedAt = Date.now();
    await store.put('bugs', bug);
    await store.delete('blobs', `${bug.id}:shot`);
    await store.delete('blobs', `${bug.id}:clip`);
    await pruneFiled();
    toast(tabId, { state: 'ok', title: `Filed #${bug.issue.number} in ${bug.repo}`, text: bug.title, url: bug.issue.url, linkText: 'Open issue' });
  } catch (error) {
    bug.attempts = (bug.attempts || 0) + 1;
    bug.status = error.retry ? 'queued' : 'failed'; // queued: retried on its own; failed: waits for you
    bug.error = error.message;
    await store.put('bugs', bug);
    if (error.retry) scheduleRetry(bug.attempts);
    toast(tabId, error.retry
      ? { state: 'warn', title: 'Saved. Will retry on its own', text: error.message, action: 'settings', linkText: 'See waiting bugs' }
      : { state: 'error', title: 'Saved but not filed', text: error.message, action: 'settings', linkText: 'Fix in settings' });
  } finally {
    clearInterval(keepAwake);
    filing.delete(bug.id);
    refreshBadge();
    notifySettingsPage();
  }
}

function scheduleRetry(attempts) {
  const minutes = Math.min(30, 2 ** Math.min(attempts - 1, 5)); // 1, 2, 4, 8, 16, 30
  chrome.alarms.create(RETRY_ALARM, { delayInMinutes: minutes });
}

async function retryQueued({ includeFailed = false } = {}) {
  for (const bug of await store.getAll('bugs')) {
    if (bug.status === 'filed' || filing.has(bug.id)) continue;
    if (bug.status === 'failed' && !includeFailed) continue;
    await fileBug(bug, null);
  }
}

async function retryOne(id) {
  const bug = await store.get('bugs', id);
  if (bug && bug.status !== 'filed') await fileBug(bug, null);
}

async function deleteBug(id) {
  await store.delete('bugs', id);
  await store.delete('blobs', `${id}:shot`);
  await store.delete('blobs', `${id}:clip`);
  refreshBadge();
  notifySettingsPage();
}

async function pruneFiled() {
  const filed = (await store.getAll('bugs')).filter((b) => b.status === 'filed').sort((a, b) => b.created - a.created);
  for (const old of filed.slice(KEEP_FILED)) await store.delete('bugs', old.id);
}

async function reposForPicker() {
  const settings = await getSettings();
  if (!settings.token) return [];
  try {
    return await listRepos(createClient(settings));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- instant replay

async function replayTab() {
  const { replayTabId = null } = await chrome.storage.session.get('replayTabId');
  return replayTabId;
}

// Is the recorder there: Chrome's offscreen page, or Firefox's recorder tab?
async function recorderAlive() {
  if (REPLAY_MODE === 'window') {
    const { recorderTabId = null } = await chrome.storage.session.get('recorderTabId');
    if (!recorderTabId) return false;
    return chrome.tabs.get(recorderTabId).then(() => true, () => false);
  }
  if (REPLAY_MODE !== 'tab') return false;
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return contexts.length > 0;
}

let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await recorderAlive()) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Keeps the last 30 seconds of the tab for bug reports (instant replay).',
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

async function toggleReplay(tab) {
  if (!tab?.id || !CAN_REPLAY) return;
  if ((await replayTab()) === tab.id) {
    await stopReplay();
    await notice(tab.id, { state: 'ok', title: 'Instant replay is off', text: 'Bugs from this tab no longer include video.' });
    return;
  }
  if (!/^https?:/i.test(tab.url || '')) {
    flashBadge(tab.id, "Instant replay can't record this kind of page (only http and https pages).");
    return;
  }
  const result = await startReplay(tab.id);
  if (result.pending) return; // Firefox: the recorder tab asks you to share the window
  if (result.ok) await notice(tab.id, { state: 'rec', title: 'Instant replay is on', text: 'Bugs from this tab include the last 30 seconds as video.' });
  else await notice(tab.id, { state: 'error', title: "Instant replay didn't start", text: result.error });
}

// Also started from the capture screen's video chip: the capture gave Quick Bug access to this tab.
async function startReplay(tabId) {
  if (!CAN_REPLAY) return { ok: false, error: "This browser can't record tabs for instant replay." };
  if (REPLAY_MODE === 'window') return startWindowReplay(tabId);
  try {
    const current = await replayTab();
    if (current === tabId && (await recorderAlive())) return { ok: true }; // already recording this tab
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    await ensureOffscreen();
    const result = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'replay:start', streamId, tabId });
    if (!result?.ok) throw new Error(result?.error || 'the recorder did not start');
    if (current && current !== tabId) {
      clearTabBadge(current);
      showRecording(current, false);
    }
    await chrome.storage.session.set({ replayTabId: tabId });
    showRecBadge(tabId);
    await showRecording(tabId, true);
    return { ok: true };
  } catch (error) {
    console.error('Quick Bug: replay did not start', error);
    return { ok: false, error: error.message };
  }
}

async function stopReplay() {
  const current = await replayTab();
  await chrome.storage.session.set({ replayTabId: null });
  if (current) {
    clearTabBadge(current);
    showRecording(current, false);
  }
  if (REPLAY_MODE === 'window') {
    const { recorderTabId = null } = await chrome.storage.session.get('recorderTabId');
    await chrome.storage.session.set({ recorderTabId: null, recorderFor: null });
    if (recorderTabId) {
      await chrome.runtime.sendMessage({ target: 'recorder', type: 'replay:stop' }).catch(() => {});
      await chrome.tabs.remove(recorderTabId).catch(() => {});
    }
    return;
  }
  if (await recorderAlive()) {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'replay:stop' }).catch(() => {});
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

// Firefox: open the recorder tab next to the page. It asks you to share the window, then reports back.
async function startWindowReplay(tabId) {
  try {
    const current = await replayTab();
    if (current === tabId && (await recorderAlive())) return { ok: true }; // already recording this tab
    if (current) await stopReplay();
    const { recorderTabId = null } = await chrome.storage.session.get('recorderTabId');
    if (recorderTabId) { // one still waiting for Start
      await chrome.storage.session.set({ recorderTabId: null });
      await chrome.tabs.remove(recorderTabId).catch(() => {});
    }
    const tab = await chrome.tabs.get(tabId);
    const recorder = await chrome.tabs.create({ url: `recorder.html?tab=${tabId}`, windowId: tab.windowId, index: tab.index + 1, active: true });
    await chrome.storage.session.set({ recorderTabId: recorder.id, recorderFor: tabId });
    return { ok: true, pending: true };
  } catch (error) {
    console.error('Quick Bug: replay did not start', error);
    return { ok: false, error: error.message };
  }
}

async function windowReplayStarted(tabId, recorderTab) {
  if (!tabId || !recorderTab?.id) return { ok: false, error: 'no tab' };
  await chrome.storage.session.set({ replayTabId: tabId, recorderTabId: recorderTab.id, recorderFor: tabId });
  await chrome.tabs.update(recorderTab.id, { pinned: true }).catch(() => {});
  showRecBadge(tabId);
  await chrome.tabs.update(tabId, { active: true }).catch(() => {}); // back to the page
  await showRecording(tabId, true);
  return { ok: true };
}

async function replayEnded(tabId) {
  if ((await replayTab()) === tabId) await stopReplay();
}

// Stop pressed on the page: the Recording pill or the capture screen.
async function stopReplayIn(tabId) {
  if (tabId && (await replayTab()) === tabId) await stopReplay();
  return { ok: true };
}

// The Recording pill, with its Stop button, sits on the page while instant replay records it.
async function showRecording(tabId, on) {
  try {
    if (on) await injectUi(tabId);
    const key = on ? (await shortcutLabels()).replay : '';
    await chrome.tabs.sendMessage(tabId, { type: 'qb:recording', on, key }, { frameId: 0 });
  } catch {
    // a page we can't script, or the tab is gone
  }
}

async function snapshotReplay(tabId, id) {
  if ((await replayTab()) !== tabId) return null;
  if (!(await recorderAlive())) {
    await chrome.storage.session.set({ replayTabId: null });
    clearTabBadge(tabId);
    showRecording(tabId, false);
    return null;
  }
  try {
    const target = REPLAY_MODE === 'window' ? 'recorder' : 'offscreen';
    const result = await chrome.runtime.sendMessage({ target, type: 'replay:snapshot', tabId, key: `${id}:clip` });
    return result?.clip || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- badge, toasts, misc

async function refreshBadge() {
  const waiting = (await store.getAll('bugs')).filter((b) => b.status !== 'filed').length;
  await chrome.action.setBadgeBackgroundColor({ color: '#d97706' });
  await chrome.action.setBadgeText({ text: waiting ? String(waiting) : '' });
  await chrome.action.setTitle({ title: waiting ? `Quick Bug: ${waiting} bug${waiting > 1 ? 's' : ''} waiting to be filed` : DEFAULT_TITLE });
}

function showRecBadge(tabId) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#dc2626' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: 'REC' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: 'Quick Bug is recording this tab for instant replay. Press Stop on the page, or right-click here.' }).catch(() => {});
}

async function clearTabBadge(tabId) {
  try {
    await chrome.action.setBadgeText({ tabId, text: null }); // back to the global badge
  } catch {
    await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  }
  chrome.action.setTitle({ tabId, title: DEFAULT_TITLE }).catch(() => {});
}

function flashBadge(tabId, message) {
  if (!tabId) return;
  console.warn('Quick Bug:', message);
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#dc2626' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: '×' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: message }).catch(() => {});
  setTimeout(async () => {
    if ((await replayTab()) === tabId) showRecBadge(tabId);
    else clearTabBadge(tabId);
  }, 4000);
}

function toast(tabId, payload) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { type: 'qb:toast', ...payload }, { frameId: 0 }).catch(() => {});
}

// A toast on a page that may not have the capture screen script yet.
async function notice(tabId, payload) {
  try {
    await injectUi(tabId);
    await chrome.tabs.sendMessage(tabId, { type: 'qb:toast', ...payload }, { frameId: 0 });
  } catch {
    flashBadge(tabId, [payload.title, payload.text].filter(Boolean).join(': '));
  }
}

async function shortcutLabels() {
  const commands = await chrome.commands.getAll();
  const find = (name) => commands.find((c) => c.name === name)?.shortcut || '';
  return { capture: find('capture-bug'), replay: find('toggle-replay') };
}

function notifySettingsPage() {
  chrome.runtime.sendMessage({ target: 'options', type: 'bugs-changed' }).catch(() => {});
}

// Handles for the automated tests (test/e2e.mjs).
globalThis.quickBug = { startCapture, toggleReplay, retryQueued };

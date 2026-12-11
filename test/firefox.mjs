// Firefox test: builds the Firefox version, installs it in Playwright's Firefox as a temporary
// add-on (like about:debugging does), files bugs on the test page and checks what reaches a fake
// GitHub. Nothing is sent to the real GitHub.
//
//   npx playwright install firefox   (once)
//   npm run test:firefox             (HEADED=1 npm run test:firefox to watch it run)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGitHub, startTestApp } from './servers.mjs';
import { connect } from './firefox-rdp.mjs';

const ADDON_ID = 'quick-bug@modeaxim384';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const addonDir = path.join(root, 'dist', 'firefox');
const outDir = path.join(root, 'test', '.out', 'firefox');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

execFileSync(process.execPath, [path.join(root, 'scripts', 'build-firefox.mjs')], { stdio: 'ignore' });

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.log(`  ✗ ${name}\n      ${String(error?.message || error).split('\n').join('\n      ')}`);
  }
}

async function until(what, fn, timeout = 15_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const tmp = process.env.QUICK_BUG_TMP || os.tmpdir();
const profile = fs.mkdtempSync(path.join(tmp, 'quick-bug-firefox-'));
// Firefox on macOS looks for its folders in the real home folder first; give it one of its own.
const home = fs.mkdtempSync(path.join(tmp, 'quick-bug-firefox-home-'));
const port = 6100 + Math.floor(Math.random() * 800);

// Errors from Quick Bug's own pages and scripts. Firefox prints them on its error output, which
// Playwright only passes to its debug log, so turn that on and take the lines from there.
const extensionErrors = [];
process.env.DEBUG = [process.env.DEBUG, 'pw:browser'].filter(Boolean).join(',');
const writeError = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  const text = String(chunk);
  if (!text.includes('pw:browser')) return writeError(chunk, ...rest);
  fs.appendFileSync(path.join(outDir, 'browser.log'), text);
  for (const line of text.split('\n')) {
    if (/JavaScript error: moz-extension:/.test(line)) extensionErrors.push(line.replace(/^.*?JavaScript error: /, ''));
  }
  if (process.env.SHOW_FIREFOX_LOG) writeError(chunk, ...rest);
  return true;
};
const { firefox } = await import('playwright'); // after DEBUG is set
const github = await startFakeGitHub();
const app = await startTestApp(path.join(root, 'extension'));
const context = await firefox.launchPersistentContext(profile, {
  headless: !process.env.HEADED,
  viewport: { width: 1280, height: 800 },
  args: ['-start-debugger-server', String(port)],
  env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home },
  firefoxUserPrefs: {
    'devtools.debugger.remote-enabled': true,
    'devtools.chrome.enabled': true,
    'devtools.debugger.prompt-connection': false,
    'devtools.console.stdout.chrome': true,
    // A fake camera stands in for the shared window: no one can click through the share prompt here.
    'media.navigator.streams.fake': true,
    'media.navigator.permission.disabled': true,
  },
});

let rdp;
try {
  rdp = await connect(port);
  console.log('Installs in Firefox');
  await rdp.installTemporaryAddon(addonDir);
  const bg = await rdp.background(ADDON_ID);
  await until('the background page', () => bg('return typeof globalThis.quickBug === "object";'));

  await check('both shortcuts, and no tab recording', async () => {
    const facts = await bg(`return {
      commands: (await chrome.commands.getAll()).map((c) => c.name),
      tabCapture: typeof chrome.tabCapture,
      sites: await chrome.permissions.contains({ origins: ['<all_urls>'] }),
    };`);
    assert.deepEqual(facts.commands, ['capture-bug', 'toggle-replay']);
    assert.equal(facts.tabCapture, 'undefined');
    assert.equal(facts.sites, true, 'access to websites');
  });

  await check('the settings page opens, with instant replay for the window, and no errors', async () => {
    const view = await until('the settings page', () => bg(`
      const page = chrome.extension.getViews({ type: 'tab' }).find((w) => w.location.pathname === '/options.html');
      if (!page) { await chrome.runtime.openOptionsPage(); return null; }
      const $ = (s) => page.document.querySelector(s);
      if ($('#connection').textContent === 'Checking GitHub…') return null;
      return {
        replayTile: $('#replay-tile')?.textContent,
        single: $('.how').classList.contains('single'),
        captureKey: $('#key-capture').textContent,
        accessHidden: $('#site-access').hidden,
      };`));
    assert.equal(view.replayTile?.replace(/\s+/g, ' ').trim(), 'Alt+Shift+R Instant replay Keeps the last 30 seconds of the window as video.');
    assert.equal(view.single, false);
    assert.equal(view.captureKey, 'Alt+Shift+B');
    assert.equal(view.accessHidden, true, 'the "Let Quick Bug see your sites" card shows though access is on');
    assert.deepEqual(extensionErrors, []);
  });

  await check('the right-click menu has instant replay and Settings', async () => {
    const has = (id) => bg('return chrome.contextMenus.update(arg, {}).then(() => true, () => false);', id);
    assert.equal(await has('settings'), true, 'Settings and recent bugs');
    assert.equal(await has('replay'), true, 'instant replay');
  });

  await bg(`await chrome.storage.local.set({ token: 'test-token', apiBase: arg, webBase: arg + '/web', siteRepos: {}, labels: ['bug'] });`, github.url);

  const page = await context.newPage();
  const titleInput = page.locator('quick-bug-ui input.title');
  const toastText = () => page.locator('quick-bug-ui .toast').textContent({ timeout: 500 }).catch(() => '');
  const tabIdOf = (prefix) => bg(`return (await chrome.tabs.query({})).find((t) => t.url?.startsWith(arg))?.id;`, prefix);
  let tabId;

  async function capture() {
    await page.bringToFront();
    await bg('await quickBug.startCapture(await chrome.tabs.get(arg)); return true;', tabId);
    try {
      await titleInput.waitFor({ timeout: 10_000 });
    } catch (error) {
      const reason = await bg('return chrome.action.getTitle({ tabId: arg });', tabId);
      throw new Error(`The capture screen didn't open. Toolbar tooltip: ${reason}\n${error.message}`);
    }
  }

  async function inspectVideo(bytes) {
    const probe = await context.newPage();
    await probe.goto(`${app.url}/blank`);
    const result = await probe.evaluate(async (b64) => {
      const binary = atob(b64);
      const array = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) array[i] = binary.charCodeAt(i);
      const video = document.createElement('video');
      video.muted = true;
      video.src = URL.createObjectURL(new Blob([array], { type: 'video/webm' }));
      document.body.append(video);
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error(`video error ${video.error?.code}: ${video.error?.message}`));
      });
      const duration = video.duration;
      video.currentTime = duration / 2;
      const seeked = await Promise.race([
        new Promise((resolve) => { video.onseeked = () => resolve(true); }),
        new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let lit = 0;
      for (let i = 0; i < data.length; i += 4 * 101) if (data[i] + data[i + 1] + data[i + 2] > 60) lit++;
      return { duration, seeked, width: video.videoWidth, height: video.videoHeight, lit };
    }, bytes.toString('base64'));
    await probe.close();
    return result;
  }

  async function redAt(png, x, y) {
    const probe = await context.newPage();
    await probe.goto(`${app.url}/blank`);
    const result = await probe.evaluate(async ({ b64, x, y }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(x - 4, y - 4, 9, 9).data;
      let red = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] < 110 && data[i + 2] < 110) red++;
      return { width: img.naturalWidth, height: img.naturalHeight, red };
    }, { b64: png.toString('base64'), x, y });
    await probe.close();
    return result;
  }

  // ------------------------------------------------------------ a bug, start to finish
  console.log('Filing a bug in Firefox');
  await page.goto(`${app.url}/settings`);
  tabId = await until('the test tab', () => tabIdOf(app.url));
  await page.fill('#name', 'Sam');
  await page.fill('#pw', 'hunter2');
  await page.click('#save');
  await page.waitForTimeout(400);
  await page.click('#orders');
  await page.fill('#name', 'Sam Q');
  await capture();

  await check('asks which repo the first time', async () => {
    await page.locator('quick-bug-ui input.repo-input').waitFor({ timeout: 2000 });
  });
  await page.mouse.move(100, 120);
  await page.mouse.down();
  await page.mouse.move(300, 260, { steps: 8 });
  await page.mouse.up();
  await check('lists steps, errors and failed requests, and offers video', async () => {
    const chip = (list) => page.locator(`quick-bug-ui .chip[data-list=${list}]`);
    assert.match(await page.locator('quick-bug-ui .chips').textContent(), /1 area marked/);
    assert.match(await chip('steps').textContent(), /^\d+ steps$/);
    assert.match(await chip('console').textContent(), /^\d+ errors?$/);
    assert.match(await chip('network').textContent(), /^\d+ failed requests?$/);
    assert.match(await page.locator('quick-bug-ui .chip.video').textContent(), /^No video\s*Turn on$/);
  });
  await check('the Settings button in the capture screen opens the settings page', async () => {
    // Firefox put the settings page opened earlier in a window of its own: close it first.
    const settingsTabs = () => bg(`return (await chrome.tabs.query({})).filter((t) => t.url?.endsWith('/options.html')).map((t) => t.id);`);
    await bg('await chrome.tabs.remove(arg); return true;', await settingsTabs());
    await until('no settings page', async () => (await settingsTabs()).length === 0, 5000);
    await page.locator('quick-bug-ui .icon-btn.settings').click();
    await until('the settings page', async () => (await settingsTabs()).length === 1, 5000);
    fs.writeFileSync(path.join(outDir, 'settings.png'), await rdp.screenshot(/\/options\.html$/));
    await page.bringToFront();
    assert.ok(await titleInput.isVisible(), 'the capture screen closed');
  });
  await page.locator('quick-bug-ui input.repo-input').fill('acme/shop');
  await titleInput.click();
  const keysBefore = await page.evaluate(() => window.pageKeys);
  await page.keyboard.type('Save button does nothing');
  await check('typing in the capture screen does not reach the page', async () => {
    assert.equal(await page.evaluate(() => window.pageKeys), keysBefore);
  });
  await page.screenshot({ path: path.join(outDir, 'capture-screen.png') });
  await page.keyboard.press('Enter');
  await until('issue #1', async () => github.state.issues.length >= 1);
  const issue = github.state.issues[0];
  fs.writeFileSync(path.join(outDir, 'issue-1.md'), `# ${issue.title}\n\n${issue.body}\n`);

  await check('issue has the title, label and page facts', async () => {
    assert.equal(issue.title, 'Save button does nothing');
    assert.equal(issue.repo, 'acme/shop');
    assert.deepEqual(issue.labels, ['bug']);
    assert.ok(issue.body.includes(`**Page:** <${app.url}/orders?page=2>`), 'page URL');
    assert.match(issue.body, /\*\*Browser:\*\* Firefox \d+ on \w+ · window 1280×800/);
  });
  await check('steps are recorded, passwords are not', async () => {
    for (const text of [
      'Opened /settings',
      'Typed "Sam" into "Display name"',
      'Typed into "Password" (value hidden)',
      'Clicked button "Save"',
      'Clicked link "Orders"',
      'Went to /orders?page=2',
      'Typed "Sam Q" into "Display name"',
    ]) assert.ok(issue.body.includes(text), `missing step: ${text}`);
    assert.ok(!issue.body.includes('hunter2'), 'the password leaked');
  });
  await check('console errors and failed requests are included', async () => {
    assert.ok(issue.body.includes('[error] Save failed with status 500'), 'console.error');
    assert.match(issue.body, /\[error\] Uncaught TypeError: can.t access property "id", user is undefined/);
    assert.match(issue.body, /PUT\s+\/api\/save\s+→\s+500 Internal Server Error/);
  });
  await check('says there is no replay', async () => {
    assert.ok(issue.body.includes('_No replay: instant replay was off for this tab._'));
  });

  const head = github.state.refs.get('acme/shop:bug-reports');
  const files = head ? github.filesOf(head) : {};
  const folder = Object.keys(files).find((p) => p.endsWith('/report.md'))?.replace(/\/report\.md$/, '');
  await check('files go to the bug-reports branch', async () => {
    assert.match(folder, /^bug-reports\/\d{4}-\d{2}-\d{2}_\d{6}_save-button-does-nothing$/);
    assert.ok(files[`${folder}/screenshot.png`], 'screenshot');
    assert.ok(!files[`${folder}/replay.webm`], 'a replay');
  });
  await check('screenshot is full size with the marked area in red', async () => {
    const png = files[`${folder}/screenshot.png`];
    fs.writeFileSync(path.join(outDir, 'screenshot-1.png'), png);
    const edge = await redAt(png, 99, 190);
    assert.equal(edge.width, 1280);
    assert.equal(edge.height, 800);
    assert.ok(edge.red > 5, `no red border at the box edge (${edge.red} red pixels)`);
    assert.equal((await redAt(png, 600, 500)).red, 0, 'red outside the box');
  });
  await check('says it was filed', async () => {
    await until('the Filed message', async () => /Filed #1 in acme\/shop/.test(await toastText()));
    await page.screenshot({ path: path.join(outDir, 'filed.png') });
  });

  // ------------------------------------------------------------ GitHub is down
  console.log('When GitHub is down');
  github.state.down = true;
  await page.waitForTimeout(1200);
  await capture();
  await page.keyboard.type('Orders page is empty');
  await page.keyboard.press('Enter');
  await check('the bug is kept and will be retried', async () => {
    await until('the retry message', async () => /Will retry on its own/.test(await toastText()));
  });
  github.state.down = false;
  await bg('await quickBug.retryQueued(); return true;');
  await check('the retry files it', async () => {
    await until('issue #2', async () => github.state.issues.some((i) => i.title === 'Orders page is empty'));
  });

  // ------------------------------------------------------------ instant replay
  console.log('Instant replay in Firefox');
  const recorderTabs = () => bg(`return (await chrome.tabs.query({})).filter((t) => t.url?.includes('/recorder.html')).map((t) => ({ id: t.id, pinned: t.pinned, active: t.active }));`);
  const badge = () => bg('return chrome.action.getBadgeText({ tabId: arg });', tabId);
  const videoChip = page.locator('quick-bug-ui .chip.video');
  const pill = page.locator('quick-bug-ui .pill');
  // The recorder tab's Start opens Firefox's share prompt, which no one can click through in a test,
  // so start it the same way with Firefox's fake camera (or a refusal) instead.
  const startRecorder = async (refuse) => (await rdp.page(/\/recorder\.html/))(refuse
    ? `return quickBugRecorder.start(() => Promise.reject(new DOMException('refused', 'NotAllowedError')));`
    : `return quickBugRecorder.start(() => navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 400 } }));`);

  await capture();
  await videoChip.click();
  await check('Turn on opens the recorder tab, and the capture screen waits for the share', async () => {
    await until('the recorder tab in front', async () => (await recorderTabs()).some((t) => t.active));
    await until('the waiting message', async () => /Waiting for you to share the window/.test(await videoChip.textContent()));
    fs.writeFileSync(path.join(outDir, 'recorder.png'), await rdp.screenshot(/\/recorder\.html/));
  });
  await check('if Firefox does not share, the capture screen says so', async () => {
    assert.equal(await startRecorder(true), false);
    await until('the failed message', async () => /Replay didn't start\s*Try again/.test(await videoChip.textContent()));
  });
  await page.bringToFront();
  await videoChip.click(); // Try again
  await until('a new recorder tab', async () => (await recorderTabs()).some((t) => t.active));
  await check('sharing turns it on: back to the page, recorder pinned, REC badge', async () => {
    assert.equal(await startRecorder(false), true);
    await until('the page in front again', () => bg('return (await chrome.tabs.get(arg)).active;', tabId));
    const tabs = await recorderTabs();
    assert.equal(tabs.length, 1, 'one recorder tab');
    assert.equal(tabs[0].pinned, true, 'pinned');
    assert.equal(await badge(), 'REC');
    fs.writeFileSync(path.join(outDir, 'recorder-on.png'), await rdp.screenshot(/\/recorder\.html/));
    await until('the capture screen shows it recording', async () => /Recording for your next bug/.test(await videoChip.textContent()));
    await page.screenshot({ path: path.join(outDir, 'capture-recording.png') });
  });
  await page.bringToFront();
  await page.keyboard.press('Escape');
  await check('a Recording pill with Stop sits on the page', async () => {
    await pill.waitFor({ timeout: 5000 });
    assert.match(await pill.textContent(), /Recording\s*Stop/);
  });
  await page.waitForTimeout(4500);
  await capture();
  await check('the next bug has the last seconds as video', async () => {
    assert.match(await videoChip.textContent(), /\d+ s video\s*Stop/);
  });
  await page.keyboard.type('Video bug in Firefox');
  await page.keyboard.press('Enter');
  await check('the issue links the replay, and the video plays and seeks in Firefox', async () => {
    const issue = await until('the issue with video', async () => github.state.issues.find((i) => i.title === 'Video bug in Firefox'));
    fs.writeFileSync(path.join(outDir, 'issue-video.md'), `# ${issue.title}\n\n${issue.body}\n`);
    assert.match(issue.body, /▶ \*\*\[Watch the last \d+ seconds\]\(.+\/replay\.webm\?raw=true\)\*\*/);
    const files = github.filesOf(github.state.refs.get('acme/shop:bug-reports'));
    const webm = Object.entries(files).find(([p]) => /_video-bug-in-firefox\/replay\.webm$/.test(p))?.[1];
    assert.ok(webm, 'replay.webm committed');
    fs.writeFileSync(path.join(outDir, 'replay.webm'), webm);
    const video = await inspectVideo(webm);
    assert.ok(video.duration >= 2, `only ${video.duration} s`);
    assert.equal(video.seeked, true, 'seeks');
    assert.ok(video.lit > 0, 'a picture');
  });
  await check('Stop on the pill stops it and closes the recorder tab', async () => {
    await until('the Filed message', async () => /Filed #\d+ in acme\/shop/.test(await toastText()));
    await page.bringToFront();
    await pill.locator('.stop').click();
    await until('no recorder tab', async () => (await recorderTabs()).length === 0);
    await until('no pill', async () => (await pill.count()) === 0);
    assert.equal(await badge(), '');
  });
  await check('⌥⇧R starts it, and closing the recorder tab stops it', async () => {
    await bg('await quickBug.toggleReplay(await chrome.tabs.get(arg)); return true;', tabId);
    await until('the recorder tab', async () => (await recorderTabs()).length === 1);
    assert.equal(await startRecorder(false), true);
    await until('REC', async () => (await badge()) === 'REC');
    await page.bringToFront();
    await pill.waitFor({ timeout: 5000 });
    await bg('await chrome.tabs.remove(arg); return true;', (await recorderTabs())[0].id);
    await until('no REC', async () => (await badge()) === '');
    await until('no pill', async () => (await pill.count()) === 0);
  });

  await check('no errors from Quick Bug itself', async () => {
    // First make sure an error from the add-on would be seen at all: a bad call fails inside background.js.
    await bg('void quickBug.retryQueued(null); return true;');
    const planted = (e) => /\/background\.js, line \d+: TypeError: null has no properties/.test(e);
    await until('the planted error', async () => extensionErrors.some(planted), 5000)
      .catch((error) => { throw new Error(`${error.message}. Seen: ${JSON.stringify(extensionErrors)}`); });
    assert.deepEqual(extensionErrors.filter((e) => !planted(e)), []);
  });
} catch (error) {
  failures++;
  console.log(`  ✗ the test stopped: ${error.stack || error}`);
} finally {
  rdp?.close();
  await context.close();
  await github.close?.();
  await app.close();
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll Firefox checks passed. Files from the run are in test/.out/firefox/');
process.exit(failures ? 1 : 0);

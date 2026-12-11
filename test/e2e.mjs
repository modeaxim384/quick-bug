// End-to-end test: loads Quick Bug into Chromium, captures bugs on a small test app and checks
// what reaches a fake GitHub. Nothing is sent to the real GitHub.
//
//   npx playwright install chromium   (once)
//   npm test                          (HEADED=1 npm test to watch it run)
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGitHub, startTestApp } from './servers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionDir = fs.realpathSync(path.join(root, 'extension'));
const outDir = path.join(root, 'test', '.out');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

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
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Chrome's id for an unpacked extension: sha256 of its folder path, first 32 hex digits written as a-p.
function extensionIdFor(dir) {
  const hex = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

const github = await startFakeGitHub();
const app = await startTestApp(extensionDir);
const profile = fs.mkdtempSync(path.join(process.env.QUICK_BUG_TMP || os.tmpdir(), 'quick-bug-profile-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: !process.env.HEADED,
  viewport: { width: 1280, height: 800 },
  args: [
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    // Lets the test start instant replay without a real click on the toolbar icon.
    `--allowlisted-extension-id=${extensionIdFor(extensionDir)}`,
  ],
});

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extensionId = new URL(sw.url()).host;
  if (extensionId !== extensionIdFor(extensionDir)) console.log(`  (note: extension id ${extensionId} differs from the computed one)`);

  await sw.evaluate(async (api) => {
    await chrome.storage.local.set({ token: 'test-token', apiBase: api, webBase: `${api}/web`, siteRepos: {}, labels: ['bug'] });
  }, github.url);

  // Chrome only fills an extension's Errors list (chrome://extensions) in developer mode, which
  // you need for an unpacked extension. Turn it on, as it is in a real setup.
  const extensionsPage = await context.newPage();
  await extensionsPage.goto('chrome://extensions');
  const developerPrivate = (method, ...args) =>
    extensionsPage.evaluate(([m, a]) => new Promise((resolve) => chrome.developerPrivate[m](...a, resolve)), [method, args]);
  await developerPrivate('updateProfileConfiguration', { inDeveloperMode: true });
  // "Load unpacked" also turns on "Collect errors" for the extension; loading it from the command line doesn't.
  await developerPrivate('updateExtensionConfiguration', { extensionId, errorCollection: true });

  const tabIdOf = (prefix) => sw.evaluate(async (p) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(p))?.id, prefix);
  const bugsInDb = () => sw.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('quick-bug');
    request.onupgradeneeded = () => request.transaction.abort(); // not created yet: don't create it here
    request.onerror = () => resolve([]);
    request.onsuccess = () => {
      const all = request.result.transaction('bugs', 'readonly').objectStore('bugs').getAll();
      all.onsuccess = () => {
        resolve(all.result.map(({ title, status, error, issue }) => ({ title, status, error, issue })));
        request.result.close();
      };
      all.onerror = () => reject(all.error);
    };
  }));
  const countIn = (storeName) => sw.evaluate((name) => new Promise((resolve) => {
    const request = indexedDB.open('quick-bug');
    request.onupgradeneeded = () => request.transaction.abort();
    request.onerror = () => resolve(-1);
    request.onsuccess = () => {
      const count = request.result.transaction(name, 'readonly').objectStore(name).count();
      count.onsuccess = () => {
        resolve(count.result);
        request.result.close();
      };
    };
  }), storeName);

  await check('the right-click menu has instant replay and Settings', async () => {
    const has = (id) => sw.evaluate((menu) => new Promise((resolve) => chrome.contextMenus.update(menu, {}, () => resolve(!chrome.runtime.lastError))), id);
    assert.equal(await has('replay'), true, 'Start or stop instant replay');
    assert.equal(await has('settings'), true, 'Settings and recent bugs');
  });

  const page = await context.newPage();
  const titleInput = page.locator('quick-bug-ui input.title');
  const toastText = () => page.locator('quick-bug-ui .toast').textContent({ timeout: 500 }).catch(() => '');
  let tabId;

  async function capture() {
    await page.bringToFront();
    await sw.evaluate(async (id) => globalThis.quickBug.startCapture(await chrome.tabs.get(id)), tabId);
    try {
      await titleInput.waitFor({ timeout: 10_000 });
    } catch (error) {
      // flashBadge() puts the reason in the icon's tooltip
      const reason = await sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId);
      throw new Error(`The capture screen didn't open. Toolbar tooltip: ${reason}\n${error.message}`);
    }
  }

  async function inspectPng(bytes, x, y) {
    const probe = await context.newPage();
    await probe.goto(`${app.url}/blank`);
    const result = await probe.evaluate(async ({ b64, x, y }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(x - 4, y - 4, 9, 9).data;
      let red = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] < 110 && data[i + 2] < 110) red++;
      return { width: img.naturalWidth, height: img.naturalHeight, red };
    }, { b64: bytes.toString('base64'), x, y });
    await probe.close();
    return result;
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

  // ------------------------------------------------------------ 1. first bug on a new site
  console.log('First bug on a new site');
  await page.goto(`${app.url}/settings`);
  tabId = await until('the test tab', () => tabIdOf(app.url));
  await page.fill('#name', 'Sam');
  await page.fill('#pw', 'hunter2');
  await page.click('#save');
  await page.waitForTimeout(400);
  await page.click('#orders');
  await page.fill('#name', 'Sam Q'); // still typing when the capture starts
  await capture();

  await check('asks which repo the first time', async () => {
    await page.locator('quick-bug-ui input.repo-input').waitFor({ timeout: 2000 });
  });
  const drag = async (x1, y1, x2, y2) => {
    await page.mouse.move(x1, y1);
    await page.mouse.down();
    await page.mouse.move(x2, y2, { steps: 8 });
    await page.mouse.up();
  };
  const marks = page.locator('quick-bug-ui .mark');
  await drag(100, 120, 300, 260);
  await drag(520, 300, 720, 420);
  await check('each marked area can be removed on its own', async () => {
    assert.equal(await marks.count(), 2);
    assert.match(await page.locator('quick-bug-ui .chips').textContent(), /2 areas marked/);
    await marks.nth(1).locator('.remove').click();
    assert.equal(await marks.count(), 1);
    assert.match(await page.locator('quick-bug-ui .chips').textContent(), /1 area marked/);
  });
  await check('the capture screen shows what goes into the issue', async () => {
    const chip = (list) => page.locator(`quick-bug-ui .chip[data-list=${list}]`);
    assert.match(await chip('steps').textContent(), /^\d+ steps$/);
    assert.match(await chip('console').textContent(), /^\d+ errors?$/);
    assert.match(await chip('network').textContent(), /^\d+ failed requests?$/);
    await chip('steps').click();
    const panel = page.locator('quick-bug-ui .panel');
    assert.match(await panel.textContent(), /Typed "Sam" into "Display name"/);
    await page.screenshot({ path: path.join(outDir, 'capture-details.png') });
    await chip('network').click();
    assert.match(await panel.textContent(), /\/api\/save.*500 Internal Server Error/);
    await chip('network').click();
    assert.equal(await panel.isVisible(), false);
  });
  await check('the Settings button in the capture screen opens the settings page', async () => {
    const settingsInFront = () => sw.evaluate(async () => (await chrome.tabs.query({ active: true })).some((t) => t.url?.endsWith('/options.html')));
    assert.equal(await settingsInFront(), false);
    await page.locator('quick-bug-ui .icon-btn.settings').click();
    await until('the settings page in front', settingsInFront, 5000);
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
  await until('issue #1', () => github.state.issues.length >= 1);
  const issue1 = github.state.issues[0];
  fs.writeFileSync(path.join(outDir, 'issue-1.md'), `# ${issue1.title}\n\n${issue1.body}\n`);

  await check('issue has the title, label and page facts', async () => {
    assert.equal(issue1.title, 'Save button does nothing');
    assert.equal(issue1.repo, 'acme/shop');
    assert.deepEqual(issue1.labels, ['bug']);
    assert.ok(issue1.body.includes(`**Page:** <${app.url}/orders?page=2>`), 'page URL');
    assert.match(issue1.body, /\*\*Browser:\*\* .+ · window 1280×800/);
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
    ]) assert.ok(issue1.body.includes(text), `missing step: ${text}`);
    assert.ok(!issue1.body.includes('hunter2'), 'the password leaked');
    assert.ok(!issue1.body.includes('Save button does nothing"'), 'the capture screen typing was recorded as a step');
  });
  await check('console errors are included', async () => {
    assert.ok(issue1.body.includes('[error] Save failed with status 500'), 'console.error');
    assert.match(issue1.body, /\[error\] Uncaught TypeError: Cannot read properties of undefined \(reading 'id'\)/);
  });
  await check('failed requests are included', async () => {
    assert.match(issue1.body, /PUT\s+\/api\/save\s+→\s+500 Internal Server Error/);
    assert.match(issue1.body, /GET\s+\/missing\.png\s+→\s+(404|failed) \(img\)/);
  });
  await check('says there is no replay', async () => {
    assert.ok(issue1.body.includes('_No replay: instant replay was off for this tab._'));
  });

  const branchHead1 = github.state.refs.get('acme/shop:bug-reports');
  const files1 = branchHead1 ? github.filesOf(branchHead1) : {};
  const folder1 = Object.keys(files1).find((p) => p.endsWith('/report.md'))?.replace(/\/report\.md$/, '');
  await check('files committed to a new bug-reports branch with no shared history', async () => {
    assert.ok(branchHead1, 'branch created');
    assert.deepEqual(github.state.commits.get(branchHead1).parents, []);
    assert.match(folder1, /^bug-reports\/\d{4}-\d{2}-\d{2}_\d{6}_save-button-does-nothing$/);
    assert.ok(files1['README.md'], 'branch README');
    assert.ok(files1[`${folder1}/screenshot.png`], 'screenshot');
    assert.ok(!files1[`${folder1}/replay.webm`], 'no replay expected');
  });
  await check('issue links to the screenshot and the folder', async () => {
    assert.ok(issue1.body.includes(`](${github.url}/web/acme/shop/blob/bug-reports/${folder1}/screenshot.png?raw=true)`), 'screenshot link');
    assert.ok(issue1.body.includes(`(${github.url}/web/acme/shop/tree/bug-reports/${folder1})`), 'folder link');
  });
  await check('report.md matches the issue', async () => {
    const md = files1[`${folder1}/report.md`].toString('utf8');
    assert.ok(md.startsWith('# Save button does nothing\n'));
    assert.ok(md.includes('![Screenshot, problem marked in red](screenshot.png)'));
    assert.ok(md.includes('Clicked button "Save"'));
  });
  await check('screenshot is full size with the marked area in red', async () => {
    const png = files1[`${folder1}/screenshot.png`];
    fs.writeFileSync(path.join(outDir, 'screenshot-1.png'), png);
    const left = await inspectPng(png, 99, 190);
    assert.equal(left.width, 1280);
    assert.equal(left.height, 800);
    assert.ok(left.red > 5, `no red border at the box edge (${left.red} red pixels)`);
    const outside = await inspectPng(png, 600, 500);
    assert.equal(outside.red, 0, 'red outside the box');
  });
  await check('toast links to the new issue', async () => {
    await until('the toast', async () => (await toastText()).includes('Filed #1 in acme/shop'));
    assert.equal(await page.locator('quick-bug-ui .toast a').getAttribute('href'), issue1.html_url);
    await page.screenshot({ path: path.join(outDir, 'toast.png') });
  });

  // ------------------------------------------------------------ 2. cancel, then a second bug
  console.log('Cancel, then a second bug on the same site');
  await capture();
  await check('remembers the repo for this site', async () => {
    assert.equal(await page.locator('quick-bug-ui input.repo-input').count(), 0);
    assert.match(await page.locator('quick-bug-ui .repo').textContent(), /acme\/shop/);
    await page.waitForTimeout(300); // let the dock finish sliding in
    await page.screenshot({ path: path.join(outDir, 'capture-repo-known.png') });
  });
  await page.keyboard.press('Escape');
  await check('Esc closes the capture screen and throws the capture away', async () => {
    await until('capture screen closed', async () => (await titleInput.count()) === 0);
    await until('capture discarded', async () => (await countIn('captures')) === 0);
  });
  await page.click('#promo p');          // a clickable box: named by its heading
  await page.click('#blurb');            // long plain text: not a step
  await page.click('.card', { position: { x: 400, y: 20 } }); // the card's background: not a step
  await page.click('#count');            // short plain text: named by its text
  await capture();
  await titleInput.fill('Orders page shows no orders');
  await page.keyboard.press('Enter');
  await until('issue #2', () => github.state.issues.length >= 2);
  await check('clicks are named briefly, clicks on page background are left out', async () => {
    const body = github.state.issues[1].body;
    fs.writeFileSync(path.join(outDir, 'issue-2.md'), body);
    assert.ok(body.includes('Clicked "Free shipping"'), 'clickable box named by its heading');
    assert.ok(body.includes('Clicked "42"'), 'short text named');
    assert.ok(!body.includes('This paragraph'), 'long text recorded as a click');
    assert.ok(!/Clicked "Orders\s?Display name/.test(body) && !body.includes('Orders over'), 'card background recorded as a click');
  });
  await check('second bug is committed on top of the first', async () => {
    const head2 = github.state.refs.get('acme/shop:bug-reports');
    assert.notEqual(head2, branchHead1);
    assert.deepEqual(github.state.commits.get(head2).parents, [branchHead1]);
    assert.ok(Object.keys(github.filesOf(head2)).some((p) => p.endsWith('_orders-page-shows-no-orders/screenshot.png')));
  });

  // ------------------------------------------------------------ 3. GitHub down, then back
  console.log('GitHub is down, then comes back');
  github.state.down = true;
  await capture();
  await titleInput.fill('Filed later');
  await page.keyboard.press('Enter');
  await check('the bug waits and the toast says it will retry', async () => {
    await until('queued bug', async () => (await bugsInDb()).find((b) => b.title === 'Filed later')?.status === 'queued');
    await until('retry toast', async () => /Will retry/.test(await toastText()));
    assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), '1');
  });
  github.state.down = false;
  await sw.evaluate(() => globalThis.quickBug.retryQueued());
  await check('retry files it', async () => {
    await until('filed after retry', async () => (await bugsInDb()).find((b) => b.title === 'Filed later')?.status === 'filed');
    assert.ok(github.state.issues.some((i) => i.title === 'Filed later'));
    assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), '');
  });

  // ------------------------------------------------------------ 4. a bad token
  console.log('A token GitHub rejects');
  await sw.evaluate(() => chrome.storage.local.set({ token: 'wrong-token' }));
  await capture();
  await titleInput.fill('Needs a better token');
  await page.keyboard.press('Enter');
  await check('the bug is kept and marked as not filed', async () => {
    const bug = await until('failed bug', async () => (await bugsInDb()).find((b) => b.title === 'Needs a better token' && b.status === 'failed'));
    assert.match(bug.error, /rejected the token/);
    await until('warning toast', async () => /Saved but not filed/.test(await toastText()));
  });
  await sw.evaluate(() => chrome.storage.local.set({ token: 'test-token' }));
  await sw.evaluate(() => globalThis.quickBug.retryQueued({ includeFailed: true }));
  await check('after fixing the token, retry files it', async () => {
    await until('filed', async () => (await bugsInDb()).find((b) => b.title === 'Needs a better token')?.status === 'filed');
  });

  // ------------------------------------------------------------ 5. instant replay on a real tab
  console.log('Instant replay');
  const pill = page.locator('quick-bug-ui .pill');
  const videoChip = page.locator('quick-bug-ui .chip.video');
  const replayTabNow = () => sw.evaluate(async () => (await chrome.storage.session.get('replayTabId')).replayTabId);
  const badgeOf = () => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
  const toggleReplay = () => sw.evaluate(async (id) => globalThis.quickBug.toggleReplay(await chrome.tabs.get(id)), tabId);
  await capture();
  await check('the capture screen turns replay on, with a Stop beside it', async () => {
    assert.match(await videoChip.textContent(), /No video/);
    await videoChip.click();
    await until('recording', async () => /Recording/.test(await videoChip.textContent()));
    assert.equal(await videoChip.locator('.stop').count(), 1);
  });
  await check('the Recording pill waits until the capture screen closes', async () => {
    assert.equal(await pill.count(), 0);
  });
  await page.keyboard.press('Escape');
  await until('capture screen closed', async () => (await titleInput.count()) === 0);
  const replayOn = (await replayTabNow()) === tabId;
  await check('turns on with a REC badge', async () => {
    assert.ok(replayOn, `replay did not start: ${await toastText()}`);
    assert.equal(await badgeOf(), 'REC');
  });
  if (replayOn) {
    await check('a Recording pill with Stop sits in the corner of the page', async () => {
      await pill.waitFor({ timeout: 5000 });
      assert.match(await pill.textContent(), /Recording\s*Stop/);
      const seen = await inspectPng(await page.screenshot({ path: path.join(outDir, 'recording-pill.png') }), 35, 766);
      assert.ok(seen.red > 0, 'the pill is not where the screenshot check looks');
    });
    await page.waitForTimeout(5000);
    await capture();
    await check('the pill is out of the way while capturing', async () => {
      assert.equal(await pill.count(), 0);
    });
    await check('the capture screen offers Stop beside the attached video', async () => {
      assert.match(await videoChip.locator('.label').textContent(), /^\d+ s video$/);
      assert.equal(await videoChip.locator('.stop').count(), 1);
      await page.screenshot({ path: path.join(outDir, 'capture-recording.png') });
    });
    await titleInput.fill('Green box jitters');
    await page.keyboard.press('Enter');
    const issue = await until('replay issue', () => github.state.issues.find((i) => i.title === 'Green box jitters'));
    const files = github.filesOf(github.state.refs.get('acme/shop:bug-reports'));
    await check('issue links the replay and the video plays and seeks', async () => {
      assert.match(issue.body, /▶ \*\*\[Watch the last \d+ seconds\]\(.+\/replay\.webm\?raw=true\)\*\*/);
      const webm = Object.entries(files).find(([p]) => p.endsWith('_green-box-jitters/replay.webm'))?.[1];
      assert.ok(webm, 'replay.webm committed');
      fs.writeFileSync(path.join(outDir, 'replay-tab.webm'), webm);
      const video = await inspectVideo(webm);
      assert.ok(video.duration >= 3 && video.duration < 40, `duration ${video.duration}`);
      assert.ok(video.seeked, 'seek did not finish');
      assert.ok(video.width > 0 && video.width <= 1280, `width ${video.width}`);
      assert.ok(video.lit > 0, 'the frame is black');
    });
    await check('the pill is left out of the screenshot', async () => {
      const png = Object.entries(files).find(([p]) => p.endsWith('_green-box-jitters/screenshot.png'))?.[1];
      assert.ok(png, 'screenshot.png committed');
      assert.equal((await inspectPng(png, 35, 766)).red, 0);
    });
    await check('the pill comes back after filing and after the page reloads', async () => {
      await pill.waitFor({ timeout: 5000 });
      await page.reload();
      await pill.waitFor({ timeout: 10_000 });
    });
    await check('Stop on the pill stops recording', async () => {
      await pill.locator('.stop').click();
      await until('replay off', async () => !(await replayTabNow()));
      await until('pill gone', async () => (await pill.count()) === 0);
      assert.notEqual(await badgeOf(), 'REC');
    });

    await toggleReplay();
    await check('the shortcut starts it again, with the pill and a readable message', async () => {
      await until('replay on', async () => (await replayTabNow()) === tabId);
      await pill.waitFor({ timeout: 5000 });
      assert.match(await toastText(), /Instant replay is on/);
      const box = await page.locator('quick-bug-ui .toast').boundingBox();
      assert.ok(box?.width > 250 && box?.height > 50, `the message is ${box?.width} x ${box?.height} px`);
    });
    await capture();
    await check('Stop in the capture screen stops recording', async () => {
      await videoChip.locator('.stop').click();
      await until('replay off', async () => !(await replayTabNow()));
      await until('Stop gone', async () => (await videoChip.locator('.stop').count()) === 0);
      assert.match(await videoChip.locator('.label').textContent(), /^(No video|\d+ s video)$/);
      assert.notEqual(await badgeOf(), 'REC');
    });
    await page.keyboard.press('Escape');
    await check('no pill once the capture screen closes', async () => {
      await until('capture screen closed', async () => (await titleInput.count()) === 0);
      await page.waitForTimeout(300);
      assert.equal(await pill.count(), 0);
    });

    await toggleReplay();
    await until('replay on', async () => (await replayTabNow()) === tabId);
    await toggleReplay();
    await check('the shortcut stops it too', async () => {
      await until('replay off', async () => !(await replayTabNow()));
      await until('pill gone', async () => (await pill.count()) === 0);
      assert.notEqual(await badgeOf(), 'REC');
    });
  }

  // ------------------------------------------------------------ 6. the replay recorder on its own
  console.log('Replay recorder and WebM writer (synthetic video)');
  await check('keeps only the last few seconds and writes a playable, seekable WebM', async () => {
    const probe = await context.newPage();
    await probe.goto(`${app.url}/blank`);
    const result = await probe.evaluate(async () => {
      const { ReplayBuffer } = await import('/ext/lib/replay.js');
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      document.body.append(canvas);
      const ctx = canvas.getContext('2d');
      let n = 0;
      const timer = setInterval(() => {
        n++;
        ctx.fillStyle = `hsl(${(n * 12) % 360} 80% 50%)`;
        ctx.fillRect(0, 0, 640, 360);
        ctx.fillStyle = '#fff';
        ctx.font = '64px sans-serif';
        ctx.fillText(String(n), 40, 120);
      }, 33);
      const replay = new ReplayBuffer({ seconds: 3 });
      replay.start(canvas.captureStream(30));
      await new Promise((resolve) => setTimeout(resolve, 7000));
      const clip = replay.snapshot();
      replay.stop();
      clearInterval(timer);
      const reader = new FileReader();
      const b64 = await new Promise((resolve) => {
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.readAsDataURL(clip.blob);
      });
      return { seconds: clip.seconds, b64 };
    });
    await probe.close();
    const bytes = Buffer.from(result.b64, 'base64');
    fs.writeFileSync(path.join(outDir, 'replay-synthetic.webm'), bytes);
    const video = await inspectVideo(bytes);
    assert.ok(video.duration >= 2.5 && video.duration <= 5.5, `kept ${video.duration}s, expected 3 to 5`);
    assert.ok(video.seeked, 'seek did not finish');
    assert.equal(video.width, 640);
    assert.equal(video.height, 360);
    assert.ok(video.lit > 0, 'the frame is black');
  });

  // ------------------------------------------------------------ 7. Chrome's Errors list for the extension
  console.log("Chrome's Errors list for Quick Bug");
  await page.bringToFront();
  const unhandled = await page.evaluate(() => new Promise((resolve) => {
    window.addEventListener('unhandledrejection', (event) => resolve(String(event.reason)), { once: true });
    setTimeout(() => resolve('nothing'), 5000);
    console.warn('App warning for the test');
    console.error('App error for the test');
    fetch('http://127.0.0.1:9/nothing-here'); // fails, and nobody handles it
  }));
  await check('a failed fetch nobody handles still reaches the app as an unhandled rejection', async () => {
    assert.match(unhandled, /Failed to fetch/);
  });
  // A real error from Quick Bug itself, to show the list is being filled
  await sw.evaluate(() => console.error('Quick Bug test: an error from the extension itself'));
  await page.waitForTimeout(1500);
  await check("the app's console messages and failed requests are not listed as Quick Bug errors", async () => {
    const info = await developerPrivate('getExtensionInfo', extensionId);
    const errors = (info.runtimeErrors || []).map((e) => `${e.message}   [source: ${e.source}]`);
    fs.writeFileSync(path.join(outDir, 'extension-errors.txt'), `${errors.join('\n')}\n`);
    assert.ok(errors.some((e) => e.includes('an error from the extension itself')), `Chrome isn't collecting errors, so this check proves nothing:\n${errors.join('\n')}`);
    const fromApp = errors.filter((e) => /App (warning|error) for the test|Save failed|Failed to fetch|TypeError/.test(e));
    assert.deepEqual(fromApp, [], 'app messages listed under Quick Bug');
  });

  // ------------------------------------------------------------ 8. settings page
  console.log('Settings page');
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await check('shows the connection, the site and recent bugs', async () => {
    await until('token check', async () => /Connected as @tester/.test(await options.locator('#token-status').textContent()));
    assert.equal(await options.locator('#sites input').inputValue(), 'acme/shop');
    const bugs = await options.locator('#bugs').textContent();
    assert.ok(bugs.includes('Save button does nothing') && bugs.includes('#1'), bugs);
  });
  await options.screenshot({ path: path.join(outDir, 'settings.png'), fullPage: true });
} finally {
  await context.close();
  await github.close();
  await app.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed. Files from the run are in test/.out/` : '\nAll checks passed. Files from the run are in test/.out/');
process.exit(failures ? 1 : 0);

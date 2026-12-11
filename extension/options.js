import { getSettings, saveSettings } from './lib/settings.js';
import { store } from './lib/store.js';
import { createClient, listRepos } from './lib/github.js';

const $ = (selector) => document.querySelector(selector);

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

const ICONS = {
  check: 'M20 6 9 17l-5-5',
  x: 'M18 6 6 18M6 6l12 12',
  alert: 'M12 8v5M12 16.5v.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  retry: 'M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
};

function icon(name, size = 16, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (className) svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

function setStatus(el, text, tone = '') {
  el.textContent = text;
  el.className = `status ${tone}`.trim();
}

// The numbered setup steps turn into check marks once done.
function setStep(id, done) {
  const step = $(id);
  step.dataset.number ||= step.textContent.trim();
  step.classList.toggle('done', done);
  step.replaceChildren(done ? icon('check') : h('span', { text: step.dataset.number }));
}

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

const hostOf = (origin) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin || '';
  }
};

const REPO = /^[\w.-]+\/[\w.-]+$/;
const cleanRepo = (value) => value.trim().replace(/^https?:\/\/[^/]+\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');

// ---------------------------------------------------------------- shortcuts

async function renderShortcuts() {
  const commands = await chrome.commands.getAll();
  const show = (id, name) => {
    const el = $(id);
    if (!el) return; // the replay tile is gone in Firefox
    const key = commands.find((c) => c.name === name)?.shortcut;
    el.textContent = key || 'Not set';
    el.classList.toggle('unset', !key);
  };
  show('#key-capture', 'capture-bug');
  show('#key-replay', 'toggle-replay');
}

// Instant replay records the tab in Chrome, and a window you share in Firefox (no tab recording there).
if (!chrome.tabCapture) {
  if (typeof MediaRecorder === 'function' && navigator.mediaDevices) {
    $('#replay-tile span').textContent = 'Keeps the last 30 seconds of the window as video.';
  } else {
    $('#replay-tile').remove();
    $('.how').classList.add('single');
  }
}

$('#change-keys').addEventListener('click', () => {
  if (chrome.commands.openShortcutSettings) chrome.commands.openShortcutSettings(); // Firefox
  else chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

// ---------------------------------------------------------------- site access

// Firefox lets people switch off an extension's access to websites. Without it the
// recorder can't run, so ask for it back.
const ALL_SITES = { origins: ['<all_urls>'] };

async function renderSiteAccess() {
  const allowed = await chrome.permissions.contains(ALL_SITES).catch(() => true);
  $('#site-access').hidden = allowed;
}

$('#allow-access').addEventListener('click', async () => {
  await chrome.permissions.request(ALL_SITES).catch(() => false);
  renderSiteAccess();
});
chrome.permissions.onAdded?.addListener(renderSiteAccess);
chrome.permissions.onRemoved?.addListener(renderSiteAccess);

// ---------------------------------------------------------------- GitHub

let replacing = false;
let checks = 0;

function setConnection(tone, text) {
  const pill = $('#connection');
  pill.className = `pill ${tone}`.trim();
  pill.textContent = text;
  setStep('#step-github', tone === 'ok');
}

function showAvatar(user) {
  const box = $('#avatar');
  box.classList.toggle('bad', !user);
  if (!user) return box.replaceChildren(icon('alert', 18));
  const initial = h('span', { text: (user.login || '?')[0].toUpperCase() });
  if (!/^https:\/\//.test(user.avatar_url || '')) return box.replaceChildren(initial);
  const img = h('img', { src: `${user.avatar_url}${user.avatar_url.includes('?') ? '&' : '?'}s=80`, alt: '' });
  img.addEventListener('error', () => box.replaceChildren(initial));
  box.replaceChildren(img);
}

async function renderToken() {
  const { token } = await getSettings();
  $('#account').hidden = !token;
  $('#connect').hidden = Boolean(token) && !replacing;
  $('#token-cancel').hidden = !token;
  $('#token-save').textContent = token ? 'Save new token' : 'Connect';
  if (!token) {
    setConnection('warn', 'GitHub not connected');
    setStatus($('#connect-status'), '');
  }
}

async function testToken() {
  const settings = await getSettings();
  if (!settings.token) return;
  const check = ++checks;
  const status = $('#token-status');
  setStatus(status, 'Checking the token…');
  $('#token-note').textContent = '';
  setConnection('', 'Checking GitHub…');
  try {
    const user = await createClient(settings)('GET', '/user');
    if (check !== checks) return;
    setStatus(status, `Connected as @${user.login}`, 'ok');
    $('#token-note').textContent = 'Saved in this browser only.';
    showAvatar(user);
    setConnection('ok', 'GitHub connected');
    loadRepoOptions();
  } catch (error) {
    if (check !== checks) return;
    setStatus(status, error.message, 'bad');
    $('#token-note').textContent = error.retry ? 'New bugs wait here and are filed once GitHub answers.' : 'Replace the token to file bugs again.';
    showAvatar(null);
    setConnection('bad', error.retry ? "Can't reach GitHub" : 'Token problem');
  }
}

$('#token-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = $('#token').value.trim();
  if (!token) {
    setStatus($('#connect-status'), 'Paste the token from GitHub first.', 'bad');
    return $('#token').focus();
  }
  if (/\s/.test(token)) {
    setStatus($('#connect-status'), "That doesn't look like a token: it has spaces in it.", 'bad');
    return $('#token').focus();
  }
  replacing = false;
  $('#token').value = '';
  setStatus($('#connect-status'), '');
  const unchanged = (await getSettings()).token === token;
  await saveSettings({ token }); // a new token reaches the storage listener, which shows and tests it
  if (unchanged) {
    await renderToken();
    testToken();
  }
  chrome.runtime.sendMessage({ type: 'qb:retry-all' }).catch(() => {});
});

$('#token-test').addEventListener('click', testToken);

$('#token-replace').addEventListener('click', async () => {
  replacing = true;
  await renderToken();
  $('#token').focus();
});

$('#token-cancel').addEventListener('click', async () => {
  replacing = false;
  $('#token').value = '';
  setStatus($('#connect-status'), '');
  await renderToken();
});

$('#token-remove').addEventListener('click', async () => {
  if (!confirm('Disconnect GitHub? Quick Bug forgets the token. New bugs wait here until you connect again.')) return;
  replacing = false;
  await saveSettings({ token: '' });
});

async function loadRepoOptions() {
  const settings = await getSettings();
  if (!settings.token) return;
  try {
    const names = await listRepos(createClient(settings));
    $('#repo-options').replaceChildren(...names.map((name) => h('option', { value: name })));
  } catch {
    // suggestions are optional
  }
}

// ---------------------------------------------------------------- sites

async function renderSites() {
  const { siteRepos } = await getSettings();
  const origins = Object.keys(siteRepos).sort();
  setStep('#step-sites', origins.length > 0);
  if (!origins.length) {
    $('#sites').replaceChildren(h('p', { class: 'empty', text: 'No sites yet. Capture a bug on any page and pick its repo, or add a site here.' }));
    return;
  }
  $('#sites').replaceChildren(...origins.map((origin) => {
    const repoInput = h('input', { value: siteRepos[origin], list: 'repo-options', spellcheck: 'false', 'aria-label': `Repo for ${origin}` });
    repoInput.addEventListener('change', async () => {
      const repo = cleanRepo(repoInput.value);
      if (!REPO.test(repo)) {
        setStatus($('#site-status'), 'Write the repo as owner/name.', 'bad');
        repoInput.focus();
        return;
      }
      const current = (await getSettings()).siteRepos;
      await saveSettings({ siteRepos: { ...current, [origin]: repo } });
      setStatus($('#site-status'), `${hostOf(origin)} now files to ${repo}.`, 'ok');
    });
    const remove = h('button', {
      type: 'button', class: 'secondary icon danger', title: 'Remove this site', 'aria-label': `Remove ${origin}`,
      onclick: async () => {
        const current = { ...(await getSettings()).siteRepos };
        delete current[origin];
        await saveSettings({ siteRepos: current });
        setStatus($('#site-status'), `Removed ${hostOf(origin)}. Quick Bug asks for a repo next time you capture there.`);
      },
    }, icon('x'));
    return h('div', { class: 'site' }, h('span', { class: 'origin', title: origin }, h('span', { text: origin })), icon('arrow', 16, 'arrow'), repoInput, remove);
  }));
}

$('#site-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const status = $('#site-status');
  let origin;
  try {
    const value = $('#site-origin').value.trim();
    origin = new URL(/^[a-z][\w+.-]*:\/\//i.test(value) ? value : `http://${value}`).origin;
    if (!/^https?:/.test(origin) || !value) throw new Error();
  } catch {
    setStatus(status, 'Write the site as an address, like http://localhost:3000.', 'bad');
    return $('#site-origin').focus();
  }
  const repo = cleanRepo($('#site-repo').value);
  if (!REPO.test(repo)) {
    setStatus(status, 'Write the repo as owner/name.', 'bad');
    return $('#site-repo').focus();
  }
  const current = (await getSettings()).siteRepos;
  await saveSettings({ siteRepos: { ...current, [origin]: repo } });
  $('#site-origin').value = '';
  $('#site-repo').value = '';
  setStatus(status, `${hostOf(origin)} files to ${repo}.`, 'ok');
});

// ---------------------------------------------------------------- recent bugs

const STATUS_TEXT = { filing: 'Filing…', queued: 'Waiting', failed: 'Not filed' };

async function renderBugs() {
  const bugs = (await store.getAll('bugs')).sort((a, b) => b.created - a.created);
  const unfiled = bugs.filter((bug) => bug.status === 'queued' || bug.status === 'failed');
  $('#retry-all').hidden = unfiled.length < 2;
  $('#bug-count').textContent = bugs.length ? String(bugs.length) : '';
  if (!bugs.length) {
    $('#bugs').replaceChildren(h('div', { class: 'empty-state' },
      h('b', { text: 'No bugs yet' }),
      h('span', {}, 'Press ', h('kbd', { text: $('#key-capture').textContent }), ' on any page to capture one.')));
    return;
  }
  $('#bugs').replaceChildren(...bugs.map((bug) => {
    const filed = bug.status === 'filed';
    const chip = filed
      ? h('span', { class: 'chip filed', title: 'Filed' }, icon('check'), `#${bug.issue.number}`)
      : h('span', { class: `chip ${bug.status}` }, bug.status === 'filing' ? h('span', { class: 'spinner' }) : null, STATUS_TEXT[bug.status] || bug.status);
    const actions = h('div', { class: 'actions' });
    if (filed) {
      actions.append(h('a', { class: 'button secondary small', href: bug.issue.url, target: '_blank', rel: 'noopener' }, 'Open issue', icon('external', 14)));
    } else {
      if (bug.status !== 'filing') {
        actions.append(h('button', {
          type: 'button', class: 'secondary small',
          onclick: () => chrome.runtime.sendMessage({ type: 'qb:retry', id: bug.id }),
        }, icon('retry', 14), 'Retry'));
      }
      actions.append(h('button', {
        type: 'button', class: 'secondary small icon danger', title: 'Delete', 'aria-label': `Delete "${bug.title}"`,
        onclick: () => {
          if (confirm(`Delete "${bug.title}"? It hasn't been filed, so it will be gone.`)) chrome.runtime.sendMessage({ type: 'qb:delete', id: bug.id });
        },
      }, icon('trash', 15)));
    }
    return h('div', { class: 'bug' },
      chip,
      h('div', { class: 'main' },
        h('div', { class: 'title', title: bug.title, text: bug.title }),
        h('div', { class: 'meta', text: [bug.repo || 'no repo yet', hostOf(bug.origin), ago(bug.created)].filter(Boolean).join(' · ') }),
        bug.error && !filed ? h('div', { class: `error ${bug.status}`, text: bug.error }) : null),
      actions);
  }));
}

$('#retry-all').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'qb:retry-all' }).catch(() => {}));

// ---------------------------------------------------------------- advanced

async function renderAdvanced() {
  const settings = await getSettings();
  $('#labels').value = settings.labels.join(', ');
  $('#api-base').value = settings.apiBase === 'https://api.github.com' ? '' : settings.apiBase;
}

$('#advanced-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const labels = $('#labels').value.split(',').map((label) => label.trim()).filter(Boolean);
  const apiBase = $('#api-base').value.trim() || 'https://api.github.com';
  try {
    new URL(apiBase);
  } catch {
    return setStatus($('#advanced-status'), 'That API address is not a valid URL.', 'bad');
  }
  await saveSettings({ labels, apiBase, webBase: '' });
  setStatus($('#advanced-status'), 'Saved.', 'ok');
});

// ---------------------------------------------------------------- start

chrome.runtime.onMessage.addListener((message) => {
  if (message?.target === 'options' && message.type === 'bugs-changed') renderBugs();
});
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.siteRepos) renderSites();
  if (changes.token) {
    await renderToken();
    testToken();
  }
});

await Promise.all([renderShortcuts(), renderSiteAccess()]);
await Promise.all([renderToken(), renderSites(), renderBugs(), renderAdvanced()]);
testToken();
setInterval(renderBugs, 60_000); // keep "x min ago" fresh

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

function setStatus(el, text, tone = '') {
  el.textContent = text;
  el.className = `status ${tone}`.trim();
}

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

const REPO = /^[\w.-]+\/[\w.-]+$/;
const cleanRepo = (value) => value.trim().replace(/^https?:\/\/[^/]+\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');

// ---------------------------------------------------------------- shortcuts

async function renderShortcuts() {
  const commands = await chrome.commands.getAll();
  const show = (id, name) => {
    const key = commands.find((c) => c.name === name)?.shortcut;
    $(id).textContent = key || 'not set';
  };
  show('#key-capture', 'capture-bug');
  show('#key-replay', 'toggle-replay');
}

$('#change-keys').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

// ---------------------------------------------------------------- token

async function renderToken() {
  const { token } = await getSettings();
  $('#token').placeholder = token ? 'Saved. Paste a new token to replace it.' : 'github_pat_…';
  $('#token-remove').hidden = !token;
  if (!token) setStatus($('#token-status'), 'Not connected yet.', 'warn');
}

async function testToken() {
  const status = $('#token-status');
  const settings = await getSettings();
  if (!settings.token) return setStatus(status, 'Not connected yet.', 'warn');
  setStatus(status, 'Checking…');
  try {
    const user = await createClient(settings)('GET', '/user');
    setStatus(status, `Connected as @${user.login}.`, 'ok');
    loadRepoOptions();
  } catch (error) {
    setStatus(status, error.message, 'bad');
  }
}

$('#token-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = $('#token').value.trim();
  if (!token) return $('#token').focus();
  await saveSettings({ token });
  $('#token').value = '';
  await renderToken();
  await testToken();
  chrome.runtime.sendMessage({ type: 'qb:retry-all' }).catch(() => {});
});

$('#token-test').addEventListener('click', testToken);

$('#token-remove').addEventListener('click', async () => {
  await saveSettings({ token: '' });
  await renderToken();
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
  if (!origins.length) {
    $('#sites').replaceChildren(h('p', { class: 'empty', text: 'No sites yet. Capture a bug on any page and pick a repo, or add one below.' }));
    return;
  }
  const rows = origins.map((origin) => {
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
      setStatus($('#site-status'), `${origin} now files to ${repo}.`, 'ok');
    });
    const remove = h('button', {
      type: 'button', class: 'secondary small', text: 'Remove',
      onclick: async () => {
        const current = { ...(await getSettings()).siteRepos };
        delete current[origin];
        await saveSettings({ siteRepos: current });
        renderSites();
      },
    });
    return h('tr', {}, h('td', { text: origin }), h('td', {}, repoInput), h('td', {}, remove));
  });
  $('#sites').replaceChildren(h('table', { class: 'sites' },
    h('thead', {}, h('tr', {}, h('th', { text: 'Site' }), h('th', { text: 'Files to repo' }), h('th'))),
    h('tbody', {}, rows)));
}

$('#site-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const status = $('#site-status');
  let origin;
  try {
    origin = new URL($('#site-origin').value.trim()).origin;
    if (!/^https?:/.test(origin)) throw new Error();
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
  setStatus(status, `${origin} files to ${repo}.`, 'ok');
});

// ---------------------------------------------------------------- recent bugs

const STATUS_TEXT = { filed: 'Filed', filing: 'Filing…', queued: 'Waiting', failed: 'Not filed' };

async function renderBugs() {
  const bugs = (await store.getAll('bugs')).sort((a, b) => b.created - a.created);
  if (!bugs.length) {
    const key = $('#key-capture').textContent;
    $('#bugs').replaceChildren(h('p', { class: 'empty', text: `No bugs yet. Press ${key} on any page to capture one.` }));
    return;
  }
  $('#bugs').replaceChildren(...bugs.map((bug) => {
    const chip = h('span', { class: `chip ${bug.status}`, text: bug.status === 'filed' ? `#${bug.issue.number}` : STATUS_TEXT[bug.status] || bug.status });
    const actions = h('div', { class: 'actions' });
    if (bug.status === 'filed') {
      actions.append(h('a', { href: bug.issue.url, target: '_blank', rel: 'noopener', text: 'Open issue' }));
    } else {
      if (bug.status !== 'filing') {
        actions.append(h('button', {
          type: 'button', class: 'secondary small', text: 'Retry',
          onclick: () => chrome.runtime.sendMessage({ type: 'qb:retry', id: bug.id }),
        }));
      }
      actions.append(h('button', {
        type: 'button', class: 'secondary small', text: 'Delete',
        onclick: () => {
          if (confirm(`Delete "${bug.title}"? It hasn't been filed, so it will be gone.`)) chrome.runtime.sendMessage({ type: 'qb:delete', id: bug.id });
        },
      }));
    }
    return h('div', { class: 'bug' },
      chip,
      h('div', { class: 'main' },
        h('div', { class: 'title', text: bug.title }),
        h('div', { class: 'meta', text: [bug.repo || 'no repo yet', bug.origin, ago(bug.created)].join(' · ') }),
        bug.error && bug.status !== 'filed' ? h('div', { class: 'error', text: bug.error }) : null),
      actions);
  }));
}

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
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.siteRepos) renderSites();
  if (changes.token) renderToken();
});

await renderShortcuts();
await Promise.all([renderToken(), renderSites(), renderBugs(), renderAdvanced()]);
testToken();
setInterval(renderBugs, 60_000); // keep "x min ago" fresh

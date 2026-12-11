// Test servers: a fake GitHub API that records what Quick Bug sends, and a small web app with bugs in it.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return raw;
  }
}

export async function startFakeGitHub() {
  const state = {
    down: false, // answer 503 to everything
    refs: new Map(), // "owner/repo:branch" -> commit sha
    commits: new Map(),
    trees: new Map(),
    blobs: new Map(),
    issues: [],
    requests: [],
  };
  let counter = 0;
  const newSha = () => (++counter).toString(16).padStart(40, '0');

  const server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    const url = new URL(req.url, 'http://localhost');
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' });
      res.end();
      return;
    }
    state.requests.push({ method: req.method, path: url.pathname, body });
    if (state.down) return send(503, { message: 'Service Unavailable' });
    if (req.headers.authorization !== 'Bearer test-token') return send(401, { message: 'Bad credentials' });

    const p = url.pathname;
    if (req.method === 'GET' && p === '/user') return send(200, { login: 'tester' });
    if (req.method === 'GET' && p === '/user/repos') return send(200, [{ full_name: 'acme/shop' }, { full_name: 'acme/blog' }]);
    const repoMatch = p.match(/^\/repos\/([^/]+\/[^/]+)\/(.+)$/);
    if (repoMatch) {
      const [, repo, rest] = repoMatch;
      let m;
      if (req.method === 'POST' && rest === 'git/blobs') {
        const sha = newSha();
        state.blobs.set(sha, body);
        return send(201, { sha });
      }
      if (req.method === 'GET' && (m = rest.match(/^git\/ref\/heads\/(.+)$/))) {
        const sha = state.refs.get(`${repo}:${m[1]}`);
        return sha ? send(200, { ref: `refs/heads/${m[1]}`, object: { sha } }) : send(404, { message: 'Not Found' });
      }
      if (req.method === 'GET' && (m = rest.match(/^git\/commits\/(\w+)$/))) {
        const commit = state.commits.get(m[1]);
        return commit ? send(200, { sha: m[1], tree: { sha: commit.tree } }) : send(404, { message: 'Not Found' });
      }
      if (req.method === 'POST' && rest === 'git/trees') {
        const sha = newSha();
        state.trees.set(sha, body);
        return send(201, { sha });
      }
      if (req.method === 'POST' && rest === 'git/commits') {
        const sha = newSha();
        state.commits.set(sha, body);
        return send(201, { sha });
      }
      if (req.method === 'POST' && rest === 'git/refs') {
        const key = `${repo}:${body.ref.replace(/^refs\/heads\//, '')}`;
        if (state.refs.has(key)) return send(422, { message: 'Reference already exists' });
        state.refs.set(key, body.sha);
        return send(201, { ref: body.ref, object: { sha: body.sha } });
      }
      if (req.method === 'PATCH' && (m = rest.match(/^git\/refs\/heads\/(.+)$/))) {
        const key = `${repo}:${m[1]}`;
        const commit = state.commits.get(body.sha);
        if (!commit || commit.parents[0] !== state.refs.get(key)) return send(422, { message: 'Update is not a fast forward' });
        state.refs.set(key, body.sha);
        return send(200, { object: { sha: body.sha } });
      }
      if (req.method === 'POST' && rest === 'issues') {
        const number = state.issues.length + 1;
        const issue = { ...body, repo, number, html_url: `https://github.example/${repo}/issues/${number}` };
        state.issues.push(issue);
        return send(201, issue);
      }
    }
    return send(404, { message: 'Not Found' });
  });

  const url = await listen(server);
  // The files a commit added, with their contents decoded.
  const filesOf = (commitSha) => {
    const commit = state.commits.get(commitSha);
    const tree = state.trees.get(commit.tree);
    return Object.fromEntries(tree.tree.map((entry) => {
      const blob = state.blobs.get(entry.sha);
      const bytes = blob.encoding === 'base64' ? Buffer.from(blob.content, 'base64') : Buffer.from(blob.content, 'utf8');
      return [entry.path, bytes];
    }));
  };
  return { url, state, filesOf, close: () => new Promise((resolve) => server.close(resolve)) };
}

const APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Shop settings</title>
<style>
  body { margin: 40px; font: 16px system-ui, sans-serif; background: #f4f5f7; }
  .card { max-width: 440px; padding: 24px; border-radius: 12px; background: #fff; box-shadow: 0 1px 4px #0002; }
  label { display: block; margin: 12px 0; }
  input { display: block; width: 100%; margin-top: 4px; padding: 8px; box-sizing: border-box; }
  button { margin-top: 16px; padding: 10px 18px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-size: 16px; }
  #mover { width: 60px; height: 60px; margin-top: 20px; background: #16a34a; }
</style>
</head>
<body>
<div class="card">
  <h1>Settings</h1>
  <label>Display name <input id="name"></label>
  <label>Password <input id="pw" type="password"></label>
  <button id="save">Save</button>
  <p><a href="/orders" id="orders">Orders</a></p>
  <img src="/missing.png" alt="logo" width="1" height="1">
  <div id="mover"></div>
  <div id="promo" style="cursor: pointer"><h2>Free shipping</h2><p>Orders over 50 dollars ship free this week, no code needed.</p></div>
  <p id="blurb">This paragraph is plain text that is long enough to be page content, not a control.</p>
  <p>Items in cart: <span id="count">42</span></p>
</div>
<script>
  window.pageKeys = 0;
  document.addEventListener('keydown', () => { window.pageKeys++; });
  document.getElementById('save').addEventListener('click', async () => {
    const res = await fetch('/api/save', { method: 'PUT', body: JSON.stringify({ name: document.getElementById('name').value }) });
    if (!res.ok) console.error('Save failed with status', res.status);
    setTimeout(() => { const user = undefined; return user.id; }, 0);
  });
  document.getElementById('orders').addEventListener('click', (event) => {
    event.preventDefault();
    history.pushState({}, '', '/orders?page=2');
    document.querySelector('h1').textContent = 'Orders';
  });
  let x = 0;
  setInterval(() => { x = (x + 6) % 320; document.getElementById('mover').style.marginLeft = x + 'px'; }, 40);
</script>
</body>
</html>`;

export async function startTestApp(extensionDir) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/save') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"boom"}');
      return;
    }
    if (url.pathname === '/missing.png') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname.startsWith('/ext/')) {
      // The extension's own modules, so the replay recorder can be tested on a plain page.
      const file = path.join(extensionDir, path.normalize(url.pathname.slice('/ext/'.length)));
      if (!file.startsWith(extensionDir) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(fs.readFileSync(file));
      return;
    }
    if (url.pathname === '/blank') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>blank</title><body></body>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(APP_HTML);
  });
  const url = await listen(server);
  return { url, close: () => new Promise((resolve) => server.close(resolve)) };
}

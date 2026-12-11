// A small GitHub REST client: commit files to a branch and open an issue.

export class GitHubError extends Error {
  constructor(message, { status = 0, retry = false } = {}) {
    super(message);
    this.status = status;
    this.retry = retry; // true: worth trying again later on its own
  }
}

export function createClient({ token, apiBase }) {
  return async function call(method, path, body) {
    let response;
    try {
      response = await fetch(apiBase + path, {
        method,
        cache: 'no-store',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new GitHubError(`Can't reach GitHub (${error.message}).`, { retry: true });
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON
    }
    if (!response.ok) throw explain(response, data);
    return data;
  };
}

function explain(response, data) {
  const status = response.status;
  const detail = data?.message || response.statusText || `HTTP ${status}`;
  const rateLimited = status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(detail));
  if (status === 401) return new GitHubError('GitHub rejected the token. It may have expired or been revoked.', { status });
  if (status === 429 || status >= 500 || rateLimited) return new GitHubError(`GitHub is busy (${detail}).`, { status, retry: true });
  if (status === 404) return new GitHubError("Repo not found, or the token can't access it.", { status });
  if (status === 403) return new GitHubError(`The token isn't allowed to do this (${detail}). It needs Contents and Issues: read and write, or the repo scope on a classic token.`, { status });
  if (status === 409 && /empty/i.test(detail)) return new GitHubError('The repo is empty. Push one commit to it first.', { status });
  if (status === 410) return new GitHubError('Issues are turned off for this repo.', { status });
  return new GitHubError(`${detail} (HTTP ${status}).`, { status });
}

const BRANCH_README = `# Bug reports

This branch holds bug reports filed with Quick Bug: one folder per bug, with a
report, a screenshot and, when instant replay was on, a short video.

It shares no history with the code branches. Don't merge it.
`;

// Adds files to `branch` in one commit, creating the branch (with no shared history) if needed.
export async function commitFiles(call, repo, branch, files, message) {
  const entries = [];
  for (const file of files) {
    const blob = await call('POST', `/repos/${repo}/git/blobs`, { content: file.base64, encoding: 'base64' });
    entries.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  for (let attempt = 1; ; attempt++) {
    const head = await branchHead(call, repo, branch);
    let tree;
    if (head) {
      const parent = await call('GET', `/repos/${repo}/git/commits/${head}`);
      tree = await call('POST', `/repos/${repo}/git/trees`, { base_tree: parent.tree.sha, tree: entries });
    } else {
      const readme = await call('POST', `/repos/${repo}/git/blobs`, { content: BRANCH_README, encoding: 'utf-8' });
      tree = await call('POST', `/repos/${repo}/git/trees`, {
        tree: [...entries, { path: 'README.md', mode: '100644', type: 'blob', sha: readme.sha }],
      });
    }
    const commit = await call('POST', `/repos/${repo}/git/commits`, { message, tree: tree.sha, parents: head ? [head] : [] });
    try {
      if (head) await call('PATCH', `/repos/${repo}/git/refs/heads/${branch}`, { sha: commit.sha, force: false });
      else await call('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
      return commit.sha;
    } catch (error) {
      // The branch moved (or was just created elsewhere): rebuild on top of it.
      if (error.status === 422 && attempt < 3) continue;
      throw error;
    }
  }
}

async function branchHead(call, repo, branch) {
  try {
    const ref = await call('GET', `/repos/${repo}/git/ref/heads/${branch}`);
    return ref.object.sha;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function createIssue(call, repo, { title, body, labels }) {
  const issue = await call('POST', `/repos/${repo}/issues`, { title, body, labels });
  return { number: issue.number, url: issue.html_url };
}

export async function listRepos(call) {
  const repos = await call('GET', '/user/repos?per_page=100&sort=pushed');
  return repos.map((repo) => repo.full_name);
}

export async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export const textToBase64 = (text) => blobToBase64(new Blob([text]));

// Links to files on the bug-reports branch, as GitHub's web pages show them.
export function fileLinks({ webBase, repo, branch, folder }) {
  const path = (p) => p.split('/').map(encodeURIComponent).join('/');
  return {
    file: (name) => `${webBase}/${repo}/blob/${path(branch)}/${path(folder)}/${encodeURIComponent(name)}?raw=true`,
    folder: `${webBase}/${repo}/tree/${path(branch)}/${path(folder)}`,
  };
}

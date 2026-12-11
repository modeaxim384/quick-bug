// Turns a captured bug into the GitHub issue text and the report.md saved next to the screenshot.

export function folderName(bug) {
  const d = new Date(bug.created);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const slug = bug.title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return `${stamp}_${slug || 'bug'}`;
}

export function browserLabel(page = {}) {
  const brands = page.brands || [];
  const named =
    brands.find((b) => /Google Chrome|Microsoft Edge|Brave|Opera|Vivaldi/.test(b.brand)) ||
    brands.find((b) => b.brand === 'Chromium');
  let browser = named ? `${named.brand.replace(/^(Google|Microsoft) /, '')} ${named.version}` : '';
  if (!browser) {
    const match = /Chrome\/(\d+)/.exec(page.userAgent || '');
    browser = match ? `Chrome ${match[1]}` : 'Unknown browser';
  }
  return page.platform ? `${browser} on ${page.platform}` : browser;
}

function when(ts, timeZone) {
  try {
    const text = new Date(ts).toLocaleString('en-GB', {
      weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      timeZone: timeZone || undefined,
    });
    return timeZone ? `${text} (${timeZone})` : text;
  } catch {
    return new Date(ts).toISOString();
  }
}

// A code fence longer than any backtick run inside the text, so nothing can break out of it.
// Text inside a fence is never turned into @mentions, links or HTML on GitHub.
function fenced(lines) {
  const text = lines.join('\n');
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

const times = (item) => (item.count > 1 ? ` (×${item.count})` : '');

function before(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s}s before` : `${Math.round(s / 60)} min before`;
}

function shortUrl(url, origin) {
  let text = String(url || '');
  if (origin && text.startsWith(`${origin}/`)) text = text.slice(origin.length);
  return text.length > 140 ? `${text.slice(0, 139)}…` : text;
}

function stepsSection(bug) {
  const steps = bug.info?.steps || [];
  const body = steps.length
    ? fenced(steps.map((s, i) => `${i + 1}. ${s.text}${times(s)}   (${before(bug.created - s.t)})`))
    : '_None recorded._';
  return `#### Steps (recorded)\n\n${body}`;
}

function consoleSection(bug) {
  const items = bug.info?.console || [];
  const body = items.length
    ? fenced(items.map((c) => {
        const stack = c.stack ? `\n${c.stack.split('\n').map((line) => `    ${line}`).join('\n')}` : '';
        return `[${c.level}] ${c.text}${times(c)}${stack}`;
      }))
    : '_None recorded._';
  return `#### Console errors and warnings (${items.length})\n\n${body}`;
}

function networkSection(bug) {
  const items = bug.info?.network || [];
  const body = items.length
    ? fenced(items.map((n) => {
        const status = typeof n.status === 'number' ? `${n.status}${n.statusText ? ` ${n.statusText}` : ''}` : `failed${n.statusText ? ` (${n.statusText})` : ''}`;
        const what = n.what ? ` (${n.what})` : '';
        const ms = typeof n.ms === 'number' ? `   ${n.ms} ms` : '';
        return `${n.method.padEnd(6)} ${shortUrl(n.url, bug.origin)}  →  ${status}${what}${ms}${times(n)}`;
      }))
    : '_None recorded._';
  return `#### Failed requests (${items.length})\n\n${body}`;
}

// links: { screenshot, replay, folder } for the issue; report.md uses file names next to it.
export function buildReport(bug, links) {
  const page = bug.info?.page || {};
  const viewport = page.viewport
    ? `window ${page.viewport.width}×${page.viewport.height}${page.dpr && page.dpr !== 1 ? ` @${Number(page.dpr.toFixed(2))}x` : ''}`
    : '';
  const facts = [
    `**Page:** <${page.url || bug.origin}>`,
    `**When:** ${when(bug.created, page.timeZone)}`,
    `**Browser:** ${[browserLabel(page), viewport].filter(Boolean).join(' · ')}`,
  ].join('  \n');
  const missing = bug.info?.missingRecorder
    ? "> Steps, console errors and failed requests weren't recorded: this page was open before Quick Bug was installed or updated. Reload the page before reproducing a bug."
    : '';
  const shotAlt = bug.boxes?.length ? 'Screenshot, problem marked in red' : 'Screenshot';
  const seconds = bug.clip?.seconds;

  const body = (screenshot, replay, footer) =>
    [
      facts,
      missing,
      `![${shotAlt}](${screenshot})`,
      seconds ? `▶ **[Watch the last ${seconds} seconds](${replay})**` : '_No replay: instant replay was off for this tab._',
      stepsSection(bug),
      consoleSection(bug),
      networkSection(bug),
      footer,
    ]
      .filter(Boolean)
      .join('\n\n');

  return {
    issueBody: body(links.screenshot, links.replay, `<sub>Filed with Quick Bug · [all files for this bug](${links.folder})</sub>`),
    markdown: `# ${bug.title}\n\n${body('screenshot.png', 'replay.webm', '<sub>Filed with Quick Bug</sub>')}\n`,
  };
}

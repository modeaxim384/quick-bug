// Builds the Firefox version of Quick Bug from ./extension into ./dist.
//   dist/firefox/                       load this folder in about:debugging
//   dist/quick-bug-firefox-<version>.zip upload this to addons.mozilla.org to have it signed
// Same code as Chrome. Firefox has no tab recording, so instant replay is left out.
import { cpSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'extension');
const dist = join(root, 'dist');
const out = join(dist, 'firefox');

// Instant replay's recorder: Chrome only.
const CHROME_ONLY_FILES = ['offscreen.html', 'offscreen.js', 'lib/replay.js', 'lib/webm.js'];
const CHROME_ONLY_PERMISSIONS = ['offscreen', 'tabCapture'];

rmSync(out, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(source, out, { recursive: true, filter: (path) => !path.endsWith('.DS_Store') });
for (const file of CHROME_ONLY_FILES) rmSync(join(out, file));

const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
delete manifest.minimum_chrome_version;
manifest.description = manifest.description.replace(', your steps and a replay.', ' and your steps.');
manifest.background = { scripts: ['background.js'], type: 'module' }; // Firefox runs it as an event page
manifest.permissions = manifest.permissions.filter((p) => !CHROME_ONLY_PERMISSIONS.includes(p));
delete manifest.commands['toggle-replay'];
delete manifest.options_page;
manifest.options_ui = { page: 'options.html', open_in_tab: true };
manifest.browser_specific_settings = {
  gecko: {
    id: 'quick-bug@modeaxim384',
    strict_min_version: '140.0',
    // Bugs go to the GitHub repo you pick: a screenshot of the page and its errors (content), your steps (activity).
    data_collection_permissions: { required: ['websiteContent', 'websiteActivity'] },
  },
};
writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const zip = join(dist, `quick-bug-firefox-${manifest.version}.zip`);
rmSync(zip, { force: true });
execFileSync('zip', ['-r', '-X', '-q', zip, '.'], { cwd: out });

console.log(`Built ${out}\nPacked ${zip}`);

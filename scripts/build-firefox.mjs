// Builds the Firefox version of Quick Bug from ./extension into ./dist.
//   dist/firefox/                       load this folder in about:debugging
//   dist/quick-bug-firefox-<version>.zip upload this to addons.mozilla.org to have it signed
// Same code as Chrome. Firefox has no tab recording, so instant replay is left out.
import { cpSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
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
writeFileSync(zip, zipFolder(out));
console.log(`Built ${out}\nPacked ${zip}`);

// A plain zip of a folder, written here so the build needs nothing but Node on any system.
function zipFolder(folder) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      else files.push({ name: `${prefix}${entry.name}`, data: readFileSync(join(dir, entry.name)) });
    }
  };
  walk(folder, '');
  const local = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // names are UTF-8
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt32LE(0x00210000, 10); // 1980-01-01, so builds are the same each time
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    local.push(header, nameBytes, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(0x00210000, 12);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += header.length + nameBytes.length + packed.length;
  }
  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

# Quick Bug

A browser extension for manual testing, for Chrome and Chrome-based browsers (Edge, Brave, Arc, Opera, Vivaldi), and Firefox. When something breaks, press **⌥⇧B** (**Alt+Shift+B** on Windows and Linux), drag a box over the problem, type one line and press **Enter**. Quick Bug files it as a GitHub issue in your app's repo with:

- a screenshot with your boxes drawn in red
- the page address, time, browser and window size
- your last steps on the page (clicks, typing, page changes)
- console errors and warnings
- failed network requests
- the last 30 seconds of video, if instant replay is on

There's no server to run and nothing to install besides the extension. See [Install](#install) to get started.

## Install

Quick Bug isn't in the Chrome Web Store or on Firefox Add-ons. You load it from this repo, which takes about two minutes.

### 1. Get the files

Download [the ZIP of this repo](https://github.com/modeaxim384/quick-bug/archive/refs/heads/main.zip) and unzip it somewhere you'll keep it, such as your Documents folder. You get a folder called `quick-bug-main`. Don't delete or move it later: the browser loads Quick Bug from there.

If you use git, cloning makes updating easier:

```bash
git clone https://github.com/modeaxim384/quick-bug.git
```

### 2. Add it to your browser

<details open>
<summary><b>Chrome, Edge, Brave, Arc, Opera or Vivaldi</b></summary>

1. Open your browser's extensions page:

   | Browser | Address |
   | --- | --- |
   | Chrome, Arc | `chrome://extensions` |
   | Edge | `edge://extensions` |
   | Brave | `brave://extensions` |
   | Opera | `opera://extensions` |
   | Vivaldi | `vivaldi://extensions` |

2. Turn on **Developer mode**. It's a switch at the top right (in Edge, in the left sidebar).
3. Click **Load unpacked** and choose the `extension` folder inside `quick-bug-main` (the folder that has `manifest.json` in it).
4. Pin it so it's easy to find: click the puzzle-piece icon in the toolbar, then the pin next to **Quick Bug**.

Quick Bug's settings page opens on its own. Go on to [step 3](#3-connect-github).

</details>

<details open>
<summary><b>Firefox</b> (version 140 or later)</summary>

Firefox can't load the repo folder as it is: it needs its own build. It does everything the Chrome version does; only [instant replay](#in-firefox) starts a little differently.

1. **Build it.** You need [Node.js](https://nodejs.org) 18 or later. In a terminal, go to the `quick-bug-main` folder and run:

   ```bash
   npm run build:firefox
   ```

   This makes `dist/firefox/` and `dist/quick-bug-firefox-1.0.0.zip`.

2. **Install it.** Choose one:
   - **Try it now.** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and choose `dist/firefox/manifest.json`. Firefox removes it when you quit, so you'll do this again after each restart.
   - **Keep it installed.** Firefox only keeps add-ons that Mozilla has signed. Signing is free and the add-on stays private:
     1. Sign in at [addons.mozilla.org/developers](https://addons.mozilla.org/developers/) and click **Submit a New Add-on**.
     2. Choose **On your own**, so it's unlisted and not in the public store, and upload the zip.
     3. When it's signed, download the `.xpi` file and drag it into a Firefox window. Click **Add** when Firefox asks.

     One person can do this once and share the `.xpi` with the team. Teammates just drag it into Firefox; they don't need Node.js or this repo.

3. **Pin it.** Click the puzzle-piece icon in the toolbar, then the gear next to **Quick Bug** → **Pin to Toolbar**.

Quick Bug's settings page opens on its own. If it shows *Let Quick Bug see your sites*, click **Allow**. Firefox lets you switch off an extension's access to websites, and without it bugs have no steps, console errors or failed requests.

</details>

### 3. Connect GitHub

On the settings page, under *Connect GitHub*, click one of the two token links. Each opens GitHub with the name and permissions filled in:

- **Fine-grained token** (recommended): set **Resource owner** to you or the organization that owns your app's repo, choose *Only select repositories* and pick the repos you test. The link already asks for *Contents* and *Issues: Read and write*. An organization may have to approve the token.
- **Classic token**: for organizations that block fine-grained tokens. The link asks for the `repo` scope.

Generate the token, paste it into Quick Bug and click **Connect**. It should say *Connected as* followed by your GitHub name.

### 4. Reload your open tabs

Reload any tabs that were open before you installed Quick Bug, so it can record steps and errors in them. Then press **⌥⇧B** (**Alt+Shift+B** on Windows and Linux) on your app to file your first bug.

The first time you file a bug on a new site (say `http://localhost:3000`), Quick Bug asks which repo it belongs to and remembers it. You can change this under *Sites and repos* in the settings.

### Updating

Get the new files into **the same folder**: run `git pull` in it, or download the ZIP again and replace the folder's contents. Then:

- **Chrome and other Chromium browsers:** on the extensions page, click the reload arrow on Quick Bug, then reload your open tabs. Keep the same folder: the browser ties Quick Bug's settings to where the folder is, so loading it from a new folder means connecting GitHub again.
- **Firefox, temporary:** run `npm run build:firefox` again and click **Reload** next to Quick Bug in `about:debugging`.
- **Firefox, signed:** raise `version` in `extension/manifest.json` (Mozilla needs a new number each time), run `npm run build:firefox`, upload the zip as a new version of the same add-on and install the new `.xpi`.

### Removing it

Remove Quick Bug from the extensions page (`about:addons` in Firefox). That also deletes its settings, the token and any bugs still waiting to be filed.

## Filing a bug

| Do this | To |
| --- | --- |
| **⌥⇧B** or click the icon | Freeze the page and open the capture screen |
| Drag on the page | Mark the problem (as many boxes as you like) |
| Type, then **Enter** | File it. Nothing marked means the whole screen is sent |
| **×** on a box, or **Backspace** with no text | Remove a box |
| **Esc** | Cancel |
| **⚙** in the capture screen, or right-click the icon → *Settings and recent bugs* | Open the settings: GitHub, sites and repos, and bugs waiting to be filed |

Under the text box, Quick Bug lists what goes into the issue: the screenshot, how many steps, console errors and failed requests were recorded, and whether there's video. Click an item to see its list before you file. Click the repo name to file somewhere else.

A message in the corner says *Filed #42 in owner/repo*, with buttons to open the issue or copy its link. Your list of bugs to work through is the repo's **Issues** tab, filtered by the `bug` label.

## Instant replay

Press **⌥⇧R** (**Alt+Shift+R** on Windows and Linux), or right-click the icon → *Start or stop instant replay on this tab*, on a tab to start recording it. You can also click **Turn on** next to *No video* in the capture screen: your next bug on that tab gets video. Quick Bug keeps only the last 30 seconds, in memory, so you can leave it running while you test. When you file a bug, those 30 seconds are attached as a video.

While it records, a small **Recording** pill sits in the bottom-left corner of the page, and the icon shows a red **REC**. To stop, do any of these:

- click **Stop** on the pill
- click **Stop** next to the video in the capture screen
- press **⌥⇧R** again

The pill is left out of your screenshots, but it does show in the replay video.

Replay records one tab at a time, video only (no sound), and turns off when you close the tab or quit the browser.

To change the shortcuts, go to `chrome://extensions/shortcuts`, or click **Change shortcuts** on the settings page.

### In Firefox

Firefox doesn't let extensions record a tab, so there Quick Bug records your Firefox window instead:

1. Turn it on the same ways: **Alt+Shift+R**, the right-click menu, or **Turn on** in the capture screen. Quick Bug opens a tab with a **Start** button.
2. Click **Start**. Firefox asks what to share: choose the window called *Quick Bug instant replay* (the one you're in), then **Allow**.
3. Quick Bug takes you back to your page and pins its tab at the left. The Recording pill, the **REC** icon and **Stop** work as in Chrome.

Good to know:

- It records the whole window, so the video shows whichever tab you're looking at in it. Bugs from the page you turned it on for get the video.
- Firefox shows its sharing icon in the address bar while it records. Stopping sharing there, or closing Quick Bug's pinned tab, stops instant replay.
- Firefox asks you to share again each time you turn it on.

## Where things go

Each bug becomes:

- **An issue** in the repo, labelled `bug`, showing the screenshot and linking the video.
- **A folder** in that repo: `bug-reports/2026-12-11_142530_save-button-does-nothing/` with `report.md`, `screenshot.png` and `replay.webm`. These folders live on a separate branch called `bug-reports` that holds only bug files. It never touches `main` or your other branches, and you never need to merge it.

If GitHub can't be reached (you're offline, or GitHub is having trouble), the bug is saved in the browser and filed automatically later. Retries come after 1, 2, 4, 8 and 16 minutes, then every 30 minutes. If the token is wrong or missing, the bug waits in *Recent bugs* on the settings page (right-click the icon → *Settings and recent bugs*). Saving a new token files it, or you can retry or delete it there. A number on the icon shows how many bugs are waiting.

## Privacy

- Steps, console errors and requests stay in the tab's memory and are only sent when you file a bug. They go to GitHub and nowhere else.
- What you type into password fields, card fields and fields that look sensitive (token, secret, PIN, one-time code…) is never recorded. The step just says *Typed into "Password" (value hidden)*.
- The screenshot and replay show whatever is on screen in that tab, so close anything private first. Replay records only the tab you turned it on for (in Firefox, the window you shared).
- The GitHub token is stored in this browser profile only.

## Limits

- Works on `http` and `https` pages, not on the browser's own pages (`chrome://`, `about:`) or its add-on store.
- The repo needs at least one commit before bugs can be filed to it.
- Only the top page is recorded, not iframes inside it.
- The last 15 steps, 20 console messages and 15 failed requests are kept.

## Tests

The test loads the extension into a real Chromium, files bugs on a small test page with planted problems, and checks what reaches a fake GitHub that runs inside the test. Nothing is sent to the real GitHub.

```bash
npm install
npx playwright install chromium
npm test
```

Use `HEADED=1 npm test` to watch it run. Screenshots, the issue text and videos from the last run are saved in `test/.out/`.

The Firefox test builds the Firefox version, installs it in Playwright's Firefox as a temporary add-on and files bugs the same way:

```bash
npx playwright install firefox
npm run test:firefox
```

## Files

```
extension/
  manifest.json        permissions, shortcuts
  background.js        capture, filing, retries, replay on/off
  content/page-hooks.js  catches console errors and failed requests in the page
  content/recorder.js    keeps the short log of steps, errors and requests
  content/overlay.js     the capture screen and the corner messages
  lib/github.js        GitHub API: commit files to the bug-reports branch, open the issue
  lib/report.js        writes the issue text and report.md
  lib/replay.js        keeps the last 30 seconds of video (Chrome)
  lib/window-replay.js keeps the last 30 seconds of a shared window (Firefox)
  lib/webm.js          writes the video file
  offscreen.*          runs the replay recorder (Chrome)
  recorder.*           the replay recorder tab (Firefox)
  options.*            the settings page
scripts/build-firefox.mjs  makes the Firefox version in dist/
test/                  automated tests (Chrome and Firefox), fake GitHub and test page
```

## License

MIT. See [LICENSE](LICENSE).

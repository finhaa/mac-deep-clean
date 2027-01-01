# mac-deep-clean

> CLI that cleans what other Mac cleaners miss — wallpaper cache, Electron app caches, Docker, screen recordings, and more.

Most Mac cleaners cover generic caches, logs, Homebrew, and Xcode. They ignore the biggest "System Data" offenders on modern macOS:

- `com.apple.wallpaper` cache (can reach **40+ GB** on Macs with dynamic wallpapers)
- Electron app caches (Claude, Cursor, VS Code, Slack, Discord, Figma, Linear, Obsidian…)
- Granular `~/Library/Containers` and `~/Library/Group Containers` caches
- Screen recording apps (Cap, Screen Studio, OBS)
- Docker prune (unused images, stopped containers, build cache) and unused anonymous volumes; named volumes are kept
- Leftover local Postgres test databases (`parse_test_x`, `api_x_test`), picked by hand only
- Homebrew service logs (`/opt/homebrew/var/log`) a crash-looping service can grow to many GB
- Android SDK, emulators, AVDs
- Time Machine local snapshots
- APFS snapshots
- iOS Simulators (CoreSimulator) + Xcode DerivedData
- Music creation caches (GarageBand, Logic Pro sound libraries)

## Install

Not published to npm yet — install from source. Requires Node.js **>= 20.12.0**.

```bash
git clone https://github.com/finhaa/mac-deep-clean.git
cd mac-deep-clean
npm install
npm run build
npm link            # exposes the `mac-deep-clean` binary on your PATH
```

Or skip `npm link` and run the built binary directly with `node dist/index.js <command>`.

## Usage

```bash
mac-deep-clean scan               # Scan and show reclaimable space
mac-deep-clean scan --deep        # Also report Electron app state folders (risky)
mac-deep-clean clean              # Interactive cleanup (needs a terminal)
mac-deep-clean clean --dry-run    # Preview only, no deletions; without a terminal it previews what --yes picks
mac-deep-clean clean --risky      # Include risky categories and items (docker, APFS snapshots; Electron state also needs --deep)
mac-deep-clean clean --yes        # Non-interactive; selects only safe items unless you add --risky or --category (see What `clean` picks below); .venv/venv and the pre-commit, Poetry, Deno and Android Studio caches and crash reports always left to the picker
mac-deep-clean clean --category docker
mac-deep-clean clean --caches --yes --json   # Only caches on a fixed list, for a scheduled run (see Caches only below)
mac-deep-clean doctor             # Full diagnostic with recommendations
mac-deep-clean purge              # Walk dev roots, delete node_modules/.venv/target/... (needs a terminal)
mac-deep-clean purge --dry-run    # Preview project artifact deletion; without a terminal it previews what --yes picks
mac-deep-clean purge --yes        # Skip confirmation (leaves .venv/venv and projects in use for the interactive picker)
mac-deep-clean purge --path ~/work ~/oss
                                  # Override the default dev search roots
mac-deep-clean purge --exclude ~/code/client-a
                                  # Skip these dirs and everything inside them
mac-deep-clean duplicates ~/Downloads --min-size 5MB
                                  # Read-only duplicate file report
```

Without a terminal (standard input is a pipe, as in a script, CI or an agent) `clean` and `purge`
cannot ask anything. With `--yes` they run as usual, with `--dry-run` they preview what `--yes` would
pick, and with neither they print one line, exit 1 and delete nothing. Ctrl+C at a prompt prints
`Cancelled.` and exits 130.

## What `clean` picks

- `clean` scans every category except the risky ones (`docker`, `test-databases`) and hides risky items, such as APFS
  snapshots and Electron app state. In the list only the safe items start ticked.
- `--risky` adds the risky categories and items.
- `--category <name>` scans only that category and shows every item of it, risky ones too.
- `--deep` adds Electron app state folders, which are risky: `clean` lists them only with `--risky` or
  `--category electron`, and `--yes` picks them only with `--category electron`.
- With `--yes` only safe items are picked unless you pass `--risky` or name a `--category`. `--yes --risky` adds
  the moderate and risky ones except the irreversible items, and `--yes --category <name>` picks every item of
  that category, irreversible ones too. `.venv` and `venv` folders and the pre-commit, Poetry and Deno caches are never picked
  by `--yes`, not even with `--category project-artifacts` or `--category dev-cache`, and neither are local
  test databases, nor unused anonymous Docker volumes, not even with `--category test-databases` or
  `--category docker`, nor Android Studio's caches and the crash reports in `DiagnosticReports`, not even with
  `--category android` or `--category diagnostic-reports`. Android Studio's caches
  (`~/Library/Caches/Google/AndroidStudio*`) also hold its LocalHistory, which can be the only copy of a
  deleted file, and nothing makes a crash report again. Build artifacts of a [project in use](#project-in-use)
  stay too. Poetry's cache (`~/Library/Caches/pypoetry`) also holds the virtualenvs of its
  projects, and Deno's (`~/Library/Caches/deno`) what programs keep in `localStorage`. The pre-commit caches
  (`~/.cache/pre-commit` and `~/Library/Caches/pre-commit`) also hold pre-commit's `patch*` backups of unstaged
  changes.

Irreversible items cannot be undone. In the interactive list they are not marked and none of them
starts ticked, so one is cleaned only if you tick it. `--yes` picks them only when you name their
category, as in `clean --category time-machine --yes`, which then picks every item of it:

- `time-machine`: local Time Machine snapshots
- `apfs-snapshots`: APFS snapshots
- `ios-backups`: iOS device backups
- `screen-recording`: screen recording app data
- `music-creation`: GarageBand and Logic sound libraries
- `docker`: the `docker system prune`; its unused anonymous volumes are picked by hand only
- `test-databases`: local Postgres test databases, offered only while nobody is connected to them (never picked by `--yes`)
- `ios-simulators`: Xcode Archives (DerivedData and unavailable simulators are not irreversible)
- `android`: Android virtual devices (the SDK and its caches are not)
- `electron`: Electron app state folders, listed only with `--deep`
- `jetbrains`: JetBrains caches, where LocalHistory lives (the logs are not)

### Caches only

`clean --caches` is meant for a script or a schedule. It does not look at the scanners' categories: it
takes only the folders listed in `src/utils/cache-list.ts`, and refuses `--risky`, `--deep` and
`--category`. It needs `--yes` or `--dry-run`.

- A cache is skipped when a process has a file open in it or in its app's data folder, when the app
  itself runs, or when its package manager runs. The check is repeated right before each folder. If the
  running processes can't be read whole, everything is skipped.
- A folder reached through a symlink is skipped.
- Left out on purpose, because they hold more than a cache or because projects link into them: the pnpm
  store, the Bun cache, the Terraform plugin cache, the Yarn caches (Plug'n'Play projects load their
  packages from there), the uv, pre-commit and Deno caches, Poetry's
  virtualenvs, and the `blob_storage`, `logs` and `Service Worker` folders of Electron apps.
- Known gap: between that check and the end of the delete an app or a tool can still start. It may then
  have to download again, or fail once.

`--json` prints one object: `dryRun`, `freed` in bytes, and the lists `removed`, `skipped` and `failed`.
The exit status is 1 when a delete failed, with the report still printed, and 0 when caches were only
skipped.

## What the sizes mean

A size shown as `up to X` is an upper bound: deleting the item may give back less. It is used for the
pnpm store and the Bun cache (their files can be linked or cloned into your projects; a pnpm store
with a `v<N>/links` folder is listed as not cleanable instead), for
`node_modules`, `.venv` and `venv` folders (the same sharing seen from the project side), and for
Homebrew, unavailable simulators and Temp Files (the cleanup removes only part of what was measured), and
for unused anonymous Docker volumes (`docker system df` rounds the sizes it prints).
A total that includes one of these says `up to` too.

What `clean` reports as freed by a cleanup command is measured, not the scanned size. For Homebrew it is
how much the download cache shrank (old formula versions that `brew cleanup` also removes are not
counted), for unavailable simulators how much `~/Library/Developer/CoreSimulator/Devices` shrank, and for
the Docker prune the `Total reclaimed space` docker prints. Docker sizes are read in the decimal units
docker uses (1 GB is 1,000,000,000 bytes). With Docker Desktop that space is freed inside its VM disk,
which the Mac does not always get back (see the Docker VM disk item). A size that was measured shows no
`up to`.

A failed removal is not counted as freed. When a folder removal or a cleanup command
(`docker system prune`, `brew cleanup`, `simctl delete`, the Temp Files `find`) fails partway,
`clean` and `purge` report it as `not fully removed (some files may be gone)` and give no size for it.

The uv cache is covered in its default locations (`~/.cache/uv` and `~/Library/Caches/uv`) when it is
a real folder there. From 10 MB it is listed with its size under "Not cleanable by this tool", and it
is never deleted from those folders, in any mode. Run `uv cache clean` to clear it. A cache moved
elsewhere (`UV_CACHE_DIR`, `XDG_CACHE_HOME`, a symlink) is not looked for, and one moved into another
folder of `~/Library/Caches` can be cleaned along with that folder.

## Running with sudo

A few categories need root permissions — either to measure accurately
(`/Library/Caches/*`, which is root-owned) or to actually delete
(`tmutil` snapshots, `diskutil apfs` snapshots, `/Library/*`).

Snapshot deletion needs no root process: the Time Machine and APFS scanners
run `sudo tmutil ...` and `sudo diskutil ...` for that one command and ask for
your password then. So run those without sudo:

```bash
npm run build
node dist/index.js clean --category time-machine
node dist/index.js clean --category apfs-snapshots
```

Only the root-owned `/Library` entries need the whole tool to run as root:
the `/Library/Caches` entries of `system-cache` that you do not own, and the system parts of
`logs`, `diagnostic-reports`, `launch-agents` and `music-creation`. Everything else never does.
Without sudo, `system-cache` lists only the `/Library/Caches` entries you own and can remove
whole, and the system parts of `logs`, `diagnostic-reports`, `launch-agents` and `music-creation`
are not listed at all, since the run could not delete them. For example:

```bash
sudo node dist/index.js scan --category system-cache
sudo node dist/index.js clean --category system-cache --dry-run
```

Everything a root run does, it does as root: every scanner, every shell
command (`find`, `du`, `plutil`, `docker`) and every deletion, with root's
`PATH`. Keep a root run to a single `--category`, preview it with `--dry-run`
first, and never combine `sudo` with `--yes --risky`. Only Homebrew and Xcode
tooling are handed back to the invoking user (`SUDO_USER`).

Each snapshot is listed on its own, by date (Time Machine) or by name (APFS),
and only the ones you pick are deleted.
Snapshots are irreversible, so `--yes` picks them only by their own `--category` ([What `clean` picks](#what-clean-picks)).
Snapshots have no measurable size, so the list shows 0 B. APFS snapshots are `risky`: they appear only with
`--category apfs-snapshots` or `--risky`, and the OS update and Time Machine
snapshots are never offered there.

**Avoid** `sudo npm run dev` — that runs npm itself as root and will
leave root-owned files in your `node_modules` and `.npm` cache.
`sudo node dist/index.js` invokes the built binary directly, bypassing
npm and tsx entirely, which is what you want.

When running as root, mac-deep-clean automatically detects it and
changes the permission-warning output accordingly: any `/Library`
path that still fails is treated as likely SIP-protected instead of
telling you to "re-run with sudo" (you already are).

## Why my numbers look low (Full Disk Access)

macOS's TCC (Transparency, Consent and Control) blocks unprivileged processes
from reading parts of `~/Library` — even for files owned by your own user.
When `du` can't traverse a dir, it silently reports the partial size, which
means mac-deep-clean will understate the numbers compared to `sudo du`.

If your scan shows a warning like `Some paths were unreadable (macOS TCC)`,
grant Full Disk Access to the terminal running the command:

1. Open **System Settings → Privacy & Security → Full Disk Access**
2. Click **+** and add your terminal app (Terminal.app, iTerm2, Ghostty, etc.)
   — or the Node binary if you run via a launcher
3. Restart the terminal and re-run `mac-deep-clean scan`

After granting access the wallpaper cache, Electron state, and Containers
sizes should match `sudo du` reports.

### When `clean` cannot remove an `.app` bundle (App Management)

macOS App Management stops a process from changing files inside an `.app` bundle
unless it has been allowed to, even when you own them. A cache folder that holds
a cached bundle (for example `~/Library/Caches/dotslash/.../React Native DevTools.app`)
can therefore stay half removed, and `clean` and `purge` end with a warning that names the bundle.
Grant the terminal that runs the command **System Settings → Privacy & Security →
App Management**, restart it and run `clean` again.

### --deep mode (Electron apps)

By default, the Electron scanner only reports _regenerable cache subdirs_
(`Cache`, `CachedData`, `CachedExtensionVSIXs`, `Code Cache`, `GPUCache`,
`Service Worker/CacheStorage`, `blob_storage`, `logs`).
Non-cache data — IndexedDB, Local Storage, `workspaceStorage`, history,
sessions — is excluded because deleting it **loses conversations, workspaces,
and extension state**.

Pass `--deep` to additionally report the big state folders of each app, one
entry per folder (for example `IndexedDB`, `vm_bundles`, `User/workspaceStorage`),
marked `risky`. Because they are risky, `clean` lists them only with `--risky` or
`--category electron`, and `--yes` picks them only with `--category electron`.
On a real Mac that's typically 10+ GB of Claude conversations,
Cursor workspace storage, VS Code extensions, etc. The app folder itself and
settings files (`settings.json`, `keybindings.json`, snippets, MCP config) are
never listed. Review carefully; export anything you care about before cleaning.

## Scanners

| Scanner               | Category             | Risk     |
| --------------------- | -------------------- | -------- |
| Wallpaper Cache       | `wallpaper`          | safe     |
| Electron Apps         | `electron`           | safe     |
| Containers            | `containers`         | moderate |
| Screen Recording      | `screen-recording`   | moderate |
| Docker                | `docker`             | risky    |
| Local Test Databases  | `test-databases`     | risky    |
| Android SDK           | `android`            | moderate |
| iOS Simulators & Xcode | `ios-simulators`    | safe     |
| iOS Device Backups    | `ios-backups`        | moderate |
| Time Machine Local Snapshots | `time-machine` | moderate |
| APFS Snapshots        | `apfs-snapshots`     | moderate |
| Music Creation        | `music-creation`     | moderate |
| Browser Caches        | `browser-cache`      | safe     |
| Developer Caches      | `dev-cache`          | safe     |
| Homebrew              | `homebrew`           | safe     |
| JetBrains IDEs        | `jetbrains`          | moderate |
| Spotify               | `spotify`            | safe     |
| Mail Downloads        | `mail-downloads`     | moderate |
| Diagnostic Reports    | `diagnostic-reports` | moderate |
| Saved Application State | `saved-app-state`  | safe     |
| Temp Files            | `temp-files`         | moderate |
| Trash                 | `trash`              | moderate |
| Orphaned LaunchAgents | `launch-agents`      | moderate |
| Logs                  | `logs`               | safe     |
| Homebrew Service Logs | `service-logs`       | safe     |
| User Caches           | `user-cache`         | safe     |
| System Caches         | `system-cache`       | moderate |
| Project Build Artifacts | `project-artifacts` | moderate |
| Git Leaked Pack Files | `git-tmp-packs` | moderate |

The `project-artifacts` scanner backs the dedicated `purge` command, but is
also a normal category — `scan`/`clean --category project-artifacts` work too.

The `git-tmp-packs` scanner looks for `tmp_pack_*` files (10 MB or more) in
`.git/objects/pack` of repos under the same project roots. Git leaves one behind
when a fetch is interrupted. Only files untouched for 10 minutes are listed, and
the age is checked again right before deleting. It never runs `git`, and it is
moderate risk, so `clean --yes` skips it; pick it in the list or use
`--category git-tmp-packs`.

Plus two extra commands:

- **`purge`** — walks `~/code`, `~/Projects`, `~/dev`, etc. and finds
  `node_modules`, `.venv`, `target`, `Pods`, `.next`, `.terraform`,
  and friends at any depth below each root (it never looks inside a
  match or a `.git` folder). It skips linked git worktrees and anything
  inside a pnpm store (below a `v<N>` folder that holds `files`), whose
  `node_modules` your projects link into. Dedupes by realpath so
  case-insensitive APFS doesn't double-count. If the search runs out of
  time (10 minutes per root), a warning names the root whose results may
  be incomplete.
  <a id="project-in-use"></a>`--yes` leaves a project in use alone, and the picker shows it unticked:
  one whose git index, `HEAD` or reflog changed in the last 7 days, in the
  checkout or in any of its linked worktrees, and one whose folder name
  appears in the working folder or the command line of a running process.
  The name alone is enough, in any case, so a project called `web` stays
  while anything called `web` runs. These count as in use too: artifacts
  with no ordinary `.git` folder right beside them (a project without git,
  a package inside a monorepo, a submodule, git data kept elsewhere), and
  everything when the running processes can't be read whole. Not seen: a
  program that runs as another user, such as root, and only has its working
  folder there, and one started through a symlink with another name.
  The same holds for `clean --yes --category project-artifacts`.
  `--path` refuses your home folder, system folders and installed-software
  folders such as `/Applications` and `~/Library`.
- **`duplicates <path>`** — read-only sha256 duplicate file detector,
  scoped to a path you specify. Two-stage (size collision → hash) to
  keep it fast.

## Safety

- Protected paths (`/System`, `~/Documents`, `~/Desktop`, `~/Downloads`, `~/.ssh`, …) are never touched, nor is any directory that _contains_ one of them.
- Risky items are excluded from cleanup unless you pass `--risky` or name their `--category`, and `--yes` picks an irreversible item only when you name its `--category` ([the full list](#what-clean-picks)).
- `--dry-run` is 100% side-effect-free.
- The uv cache in its default locations is never deleted; run `uv cache clean` to clear it.
- A pnpm store with a `v<N>/links` folder (pnpm's global virtual store, which projects symlink into) is never deleted; run `pnpm store prune` to trim it.
- Docker uses `docker system prune` and `docker volume rm` of the listed anonymous volumes, not manual `rm`.
- Test databases go through `dropdb`, which refuses a database a client is connected to.
- Homebrew service logs are emptied in place, not deleted: the running service holds them open.
- iOS simulators use `xcrun simctl delete`, not manual `rm`.
- Size calculations timeout after 30s to avoid hangs on SIP-protected dirs.
- Time Machine and APFS snapshot deletion runs `sudo tmutil` or `sudo diskutil` for that one command, which asks for your password.

## Credits

Inspired by and borrowing architectural patterns from:

- [clmm-clean-my-mac-cli](https://github.com/0xAstroAlpha/clmm-clean-my-mac-cli) by [@0xAstroAlpha](https://github.com/0xAstroAlpha)
- [mac-cleaner-cli](https://github.com/guhcostan/mac-cleaner-cli) by [@guhcostan](https://github.com/guhcostan)
- [Mole](https://github.com/tw93/Mole) by [@tw93](https://github.com/tw93)

## License

MIT

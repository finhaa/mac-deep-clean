# Changelog

All notable changes to mac-deep-clean are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `clean --caches`, for unattended runs: it takes only caches on a fixed list and skips each one whose app
  or tool runs. What can't be read counts as running. `--json` prints what was removed, what was skipped
  and why.
- `purge --yes` and `clean --yes` leave the build artifacts of a project in use alone, and the `purge`
  picker shows them unticked. In use means changed in the last 7 days, in the checkout or in one of its
  linked worktrees, or named by a running process. What can't be read counts as in use, and so does a
  folder without a `.git` folder right beside it.
- `service-logs` scanner: Homebrew service logs in `/opt/homebrew/var/log` of 10 MB or more,
  emptied in place so a service holding the file open gives the space back. A file with a second hard
  link is left alone, and a log swapped for a symlink after the scan is refused.
- `test-databases` scanner: local Postgres databases named like test runs (`parse_test_x`,
  `api_x_test`), dropped with `dropdb`, picked by hand only and offered only while nobody is connected
  to them. `psql` and `dropdb` always talk to the local server: `PGHOST`, `PGPORT` and the other
  connection variables are cleared and a password is never prompted for.
- `docker` offers unused anonymous volumes one by one, picked by hand only (never by `--yes`, not even
  with `--category docker`); named volumes stay kept.
- Initial 29-scanner suite covering wallpaper cache, Electron app caches,
  containers, screen recording apps, Docker, Android SDK/AVDs,
  iOS simulators + Xcode DerivedData, iOS device backups, Time Machine
  snapshots, APFS snapshots, music creation libraries, browsers, dev
  caches, Homebrew, JetBrains IDEs, Spotify, Mail Downloads, Diagnostic
  Reports, Saved Application State, temp files, Trash, orphaned
  LaunchAgents, logs, Homebrew service logs, local test databases, user caches, system caches, project build
  artifacts, and leaked `tmp_pack_*` git files.
- `purge --exclude <path>` keeps the given dirs (and anything inside them) out of
  the purge, and `purge` never offers the `node_modules` of the running tool.
- `purge` command that walks developer project roots
  (`~/code`, `~/Projects`, `~/dev`, …) and removes build artifact dirs
  (`node_modules`, `.venv`, `target`, `Pods`, `.next`, `.terraform`,
  `.gradle`, `__pycache__`, …). Dedupes by realpath.
- `duplicates <path>` command — read-only sha256 duplicate file detector
  with two-stage (size → hash) matching, `--min-size` and `--top` flags.
- `scan`, `clean`, and `doctor` commands with interactive checkbox selection
  via `@inquirer/prompts`.
- Flags: `--dry-run`, `--risky`, `--yes`, `--category <name>`, `--deep`.
- `--deep` mode for the Electron scanner reports each app's state folders of
  100 MB or more (conversations, workspace storage, extensions) as risky,
  separate from the safe cache subdirs.
- Categorized permission warnings distinguishing paths that need
  Full Disk Access (`~/Library`) from paths that need sudo (`/Library`,
  `/private`) and reporting which specific paths failed.
- Noise filter: permission warnings are suppressed when the partially-read
  size is under 100 MB so small `/Library/Caches/*` noise does not distract
  from real issues.
- Root detection: when already running under sudo, the "needs sudo" bucket
  is re-classified as "other / likely SIP-protected" to avoid nonsensical
  advice.
- CI workflow on `ubuntu-latest` running lint, typecheck, test, and build
  on push and pull request, plus a `macos-latest` test job so the tests that
  only run on macOS (case-folding volume, `/Volumes` symlinks) run in CI too.

### Fixed

- `clean --yes` no longer deletes `~/Library/Caches/pypoetry` and `~/Library/Caches/deno`. The first holds
  the virtualenvs of Poetry's projects, the second the `localStorage` and KV data of Deno programs. Both
  are picked by hand only, like the pre-commit caches.
- `clean --yes` no longer deletes Android Studio's caches, which also hold its LocalHistory, nor the crash
  reports in `~/Library/Logs/DiagnosticReports` and `/Library/Logs/DiagnosticReports`. Nothing makes either
  again, so both are picked by hand only.
- `clean` no longer reports the scanned size as freed for Homebrew, unavailable simulators and the
  Docker prune. It books how much the Homebrew download cache and the CoreSimulator `Devices` folder
  shrank, and the `Total reclaimed space` that `docker system prune` prints. A Homebrew cleanup whose
  cache path `brew --cache` no longer gives is not run. A freed size that was measured (these two and
  Temp Files) no longer says `up to`.
- Docker sizes are read in the decimal units docker prints: `1GB` used to count as 1,073,741,824 bytes,
  about 7% more than docker meant.
- `purge` (and the `project-artifacts` category) no longer offers the `node_modules` folders inside a
  pnpm store (`<store>/v<N>/links/...`), which installed projects link into: deleting one broke them.
- `clean` no longer deletes a pnpm store that has a `v<N>/links` folder (pnpm's global virtual store): it is
  listed as not cleanable, with `pnpm store prune` as the way to trim it.
- `clean` removes a cache folder that holds a folder of yours without the owner write bit
  (a cached `.app` bundle): it gives your own folders inside the target their owner bits back,
  never through a symlink, and removes again instead of stopping half done. If the second
  remove still fails, the owner bits it added stay on those folders.
- When a removal inside an `.app` bundle is refused (macOS App Management blocks it even for the
  owner, so the owner-bit retry cannot help), `clean` now adds a warning that names the bundle and
  points to System Settings → Privacy & Security → App Management for your terminal. Refusals
  outside a bundle and errors other than `EACCES`/`EPERM` get no such hint. `clean` and `purge`
  print the warnings raised while removing, after the removal summary; `clean` used to print
  warnings only before it removed anything, and `purge` never printed them.
- Paths are judged as the kernel resolves them, not as they are spelled. A deletion target that
  is not a symlink is checked under its real path, so `~/.ẞh` (capital sharp s, which the default
  volume reads as `ss`) can no longer delete `~/.ssh`, and the case fold now maps that letter to
  `ss` too. Orphaned LaunchAgents read the volume of a program from its resolved path, so a
  program reached through a symlink to `/Volumes` or spelled `/Volumeſ` (long s) on a disk that
  is not mounted is no longer taken for a missing one.
- A deletion target that disappears while it is being checked now counts as already gone instead
  of being reported as an error, and one swapped for a symlink while it is being checked is
  refused instead of deleting what the link points to: its real path must name the same file
  (device and inode) the check saw.
- A `SUDO_USER` of `.` or `..` is no longer taken as a user name: it no longer adds `/Users` or
  `/` to the protected homes, and the Homebrew and Xcode commands refuse it instead of running
  `sudo -u ..`. The user name check moved out of the module that runs shell commands, so tests
  that mock that module no longer fail to load when `SUDO_USER` is set.
- Control, format and invisible characters in file names (bidi overrides, zero-width characters,
  the soft hyphen, tag characters, variation selectors, line and paragraph separators and the
  byte order mark) now show as `?`. Spaces (U+00A0, U+3000), the braille blank U+2800, look-alike
  letters such as the Cyrillic U+0430 and private-use characters such as U+E000 are kept, so two
  names can still look alike. `purge --path` also
  strips control characters from the reason it refuses a folder and from a path that is not a
  directory.
- `clean --deep` no longer deletes risky Electron app state (conversations,
  workspaces) without `--risky` or `--category electron`. Risk is now gated per item,
  including in `--yes` mode, matching the documented behavior.
- Temp Files cleanup now runs `assertSafeToDelete` before shelling out to
  `find`, and no longer reports space as freed when `find` fails.
- Time Machine cleanup no longer reports success when every snapshot
  deletion fails.
- The protected-path guard now protects whole subtrees for `/System`, `/usr`,
  `~/Documents`, `~/Desktop`, `~/Downloads`, `~/Pictures`, `~/Music`,
  `~/Movies`, `~/.ssh`, `~/.gnupg`, `~/Library/Keychains` and
  `~/Library/Preferences` (also for other users' home folders), matched
  case-insensitively. It used to match only the folder itself, so
  `~/.ssh/id_rsa` was deletable. `purge` no longer offers artifacts inside
  those folders. Cache container folders such as `~/Library/Caches` stay
  exact-match so their children remain cleanable.
- Emptying the Trash no longer ignores files it cannot delete: each failure is
  reported and "freed" is the measured drop in size, not the planned size.
- `purge --path` refuses roots that are protected, contain a protected path, or
  sit inside `/Applications`, `/Library`, `/opt` or `~/Library`, so `--path ~`
  can no longer offer `~/.gradle` or an app bundle's `node_modules`.
- Logs and Diagnostic Reports no longer delete the folders themselves (the
  `rmdir /Library/Logs` and `~/Library/Logs` permission errors) and Logs no
  longer counts or removes the folders that Diagnostic Reports and JetBrains
  report on their own, so no space is counted or deleted twice.
- `doctor` no longer counts the Docker Desktop VM disk (or any item this tool
  cannot clean) in its recommendations and total; it lists those separately.
- Which items `clean --yes` never picks is now a flag on the item (`irreversible`)
  set by the scanner, not a list of five names. JetBrains caches (local history),
  Xcode Archives, Android AVD images, `docker system prune` and the Electron
  `--deep` state items carry it too, so `--yes --risky` skips them unless their own `--category` is given.
- `doctor` measures free space against used plus free, so a nearly full volume no
  longer reads as having plenty of room because of the APFS container size.
- `purge` deletes through the same guarded `safeRemove` as every scanner, and
  `purge --path` is checked both as spelled and after resolving symlinks.
- The protected list now also covers `~/Library/Mobile Documents`, `~/Library/Mail`,
  `~/Library/Messages`, `/etc`, `/private/etc`, `/Applications`, another user's home
  folder itself and the real path of `HOME`.
- A scanner error is stripped of terminal control characters before it reaches the
  spinner, like every other label.
- `~` display shortening strips the resolved home, so a home with a trailing slash no
  longer prints `~proj/one.bin`, and `purge` labels a result outside the home with its
  own path instead of `~/../..`.
- Every path list built from the home folder now covers each spelling of it and its
  real path: `purge --path` refuses `~/Library` reached through a symlinked home, and
  permission warnings classify it as Full Disk Access. Paths are compared in one Unicode
  form, so a decomposed (NFD) spelling of a protected folder is protected too.
- A disk that is gone can leave a symlink in `/Volumes`: Orphaned LaunchAgents now treat
  it as an unmounted volume, not as a missing program, and so does a program reached
  through any other symlink that no longer resolves.
- Temp files check `TMPDIR` after normalising it, so a `/tmp/../x` spelling no longer
  passes for a folder inside `/tmp`.
- Paths under `HOME` print as `~/...` only when they really are inside it, and
  permission warnings are classified by whole folders, not by a shared name prefix.
- `clean` no longer tells you to add flags you already passed when it skips an item.
- The project scan keeps a result only when it lies inside its search root, using the
  same case-insensitive containment check as the protected list.
- Orphaned LaunchAgents read the volume from the program path as the kernel resolves it, so
  `/Volumes/Work/../Gone`, `//Volumes/Gone`, `/volumes/Gone` and
  `/System/Volumes/Data/Volumes/Gone` count as an unmounted volume, not as a missing program.
- `clean --deep` and `scan --deep` now say whether the Electron state folders are hidden, shown
  unticked, skipped or picked for the flags given.
- The protected-path check folds case by Unicode rules, as the default macOS volume does, so a
  long s (`ſ`) names the same folder as `s` and `~/Documentſ` is protected like `~/Documents`.
- The `git-tmp-packs` labels use the same `~` shortening as every other label, so a file outside
  the home shows its full path instead of `~/../..`, and with `HOME=/` a path prints as `~/etc/x`,
  not `~etc/x`.
- `~` shortening cuts the home off by folder names, not by its length, so a path that matches the
  home only after case folding (`/Users/STRASSE/x` under a home of `/Users/straße`) prints as
  `~/x`, not `~/E/x`.
- Under sudo, the home folder of the user who ran sudo (`/Users/$SUDO_USER`) is protected like
  `HOME`: the folder itself, its `Library` containers and the protected folders inside it.
- Test runs refuse the Node file calls that delete, move, create, overwrite, truncate
  or change outside the temp dir: `rm`, `rmdir`, `unlink`, `rename`, `truncate`, `cp`,
  `copyFile`, `writeFile`, `appendFile`, `open` (only with a write, create, truncate or
  append flag), `createWriteStream`, `mkdir`, `mkdtemp`, `mkdtempDisposable`, `symlink`,
  `link` (both paths), `utimes`, `lutimes`, `chmod`, `lchmod`, `chown` and `lchown`,
  in promise, callback and sync form,
  through named imports, `file:` URLs and plain objects Node takes as one, Buffers and
  any other byte array, a symlinked parent, a missing folder under a symlink, a symlink
  target that climbs out with `..`, a trailing slash and a symlink the call follows. A
  `..` after a missing folder is refused when more of the path follows it. A call that changes a file also
  refuses one in the temp dir with more than one hard link, since another link may lie
  outside it, and `cp` also refuses a destination folder that holds a symlink or a file
  with more than one hard link at any depth, or a folder at any depth it cannot read,
  since from Node 22 it copies a folder past the guarded calls. The temp dir itself is
  refused when it is `/` or holds the home folder. Not guarded: `readFile` with a write
  flag, every call on a file descriptor or FileHandle (`fchmod`, `fchown`, `futimes`, `ftruncate`, `write`, `writev`; one opened
  for writing went through the guarded `open`, but `fchmod`, `fchown` and `futimes` also
  work on one opened for reading) and child processes (`rm`, `find -delete`). The checks
  run before the call, so a symlink or hard link made between the check and the call is
  not caught.
- The test that no two scanners offer the same path now runs in a temp home folder,
  fails when a scanner that should find something offers nothing, and pins which
  scanners may flag an item irreversible. `clean --help` says `--deep` with `--yes`
  also needs `--category electron`, and Music Creation items no longer say they are
  all re-downloadable. Mail Downloads, Trash, the Maven repository and CocoaPods repos
  stay `moderate` on purpose.
- `npm run format` now covers the same files as `npm run lint`, including the
  Vitest config and setup files. Tests pin where the tool looks for its own
  `node_modules`, that explicit search roots are listed once and that a dry run of
  `purge` warns about a path that resolves to a protected one.
- Added tests that pin the production defaults every other test overrides, the risk
  tier of every scanner, the exact deletion targets of the browser, wallpaper,
  developer cache, music and Electron scanners, the symlinked `--exclude` and target
  cases of `purge`, and that no two scanners offer the same or a nested path.
- Added tests that pin every size floor of the scanners at the byte: one byte under, at and
  one byte over each 1 MB, 10 MB, 50 MB and 100 MB floor, and an empty folder against one of
  a single byte for the scanners that report anything that holds something.
- Added tests for the folder-based scanners (Android, browsers, containers,
  developer caches, iOS backups, JetBrains, Mail, saved state, screen
  recording, user caches), Homebrew, iOS simulators, Docker, `exec`, `fs`,
  warnings and report partitioning.
- Added tests for the interactive paths of `clean` and `purge` (pre-ticked
  items, confirmation defaulting to no, dry run, declined and empty picks),
  `scan`, `duplicates` and the command line wiring.
- Added tests for the orphaned LaunchAgents, System Caches, Trash and Temp
  Files scans, the project-artifacts worktree and project-file filters, and
  the git tmp_pack protected-path guard.
- An empty folder an unclean eject leaves in `/Volumes` no longer counts as a mounted disk:
  Orphaned LaunchAgents take a volume as mounted only when it sits on another device than
  the folder holding it, so an agent whose program was on that disk is kept.
- Orphaned LaunchAgents no longer judge a program whose path has `..` after the first folder
  that does not exist, since that part could climb out of a volume: the agent is kept.
- Added tests that pin the 10 minute age line of `git-tmp-packs` at the millisecond, for both
  the scan and the clean.
- The README no longer says irreversible items run only when you name their category: the
  interactive list offers them unmarked and unticked, and only `--yes` needs the category. It now
  names every Electron cache folder the scanner removes (`CachedData`, `CachedExtensionVSIXs` and
  `Service Worker/CacheStorage`, not all of `Service Worker`) and each scanner by its own name.
  Tests pin these lists, the purge folders, the Electron apps and the protected paths it names
  against the code, and that no scanner flags a safe item irreversible.
- The README no longer says `--yes` picks only safe items whatever you pass: `--yes --category <name>`
  picks every item of that category, moderate, risky and irreversible ones too. A test pins the
  sentence. Test runs also refuse a `cp` into a folder they cannot read, or one holding such a folder,
  which they used to let through unchecked, run with colour off whatever `FORCE_COLOR` says, and
  undo every environment stub even when the code under test throws.
- Unavailable iOS simulators are offered only when `xcrun --find simctl` succeeds. With only the
  Command Line Tools installed, `xcrun` exists but has no `simctl`, so the item was offered and the
  clean freed 0 B. The scan first asks `xcode-select -p` for a developer folder and, without one,
  never calls `xcrun`, whose stub could raise the tools install dialog.
- A run without sudo no longer offers what it cannot delete: an orphaned LaunchAgent in
  `/Library/LaunchAgents` or `/Library/LaunchDaemons`, the system logs, the system Diagnostic
  Reports and the system music libraries are listed only when the process can write the folder the
  delete happens in. A run under sudo still lists them.
- A run without sudo lists only the `/Library/Caches` entries the user owns. The folder is sticky,
  so a root-owned entry was offered and its delete failed with a permission error. An entry the user
  owns is also skipped when a folder inside it is not writable, or is sticky and holds someone
  else's files, since that delete would stop partway. A run under sudo still lists every entry.
- A removal that fails partway (`ENOTEMPTY`, `EACCES`) is no longer reported as freeing nothing.
  `clean` and `purge` do not count a failed removal as freed and report a partial one as
  `not fully removed (some files may be gone)`, with no size. This covers folder removals and failed
  `docker system prune`, `brew cleanup`, `simctl delete` and Temp Files `find` runs. An entry in a
  folder that may not be looked into is no longer counted as freed.
- Developer Caches finds the pre-commit cache under `~/.cache/pre-commit`. It and
  `~/Library/Caches/pre-commit` also hold pre-commit's `patch*` backups of unstaged changes, so both
  are now moderate and no `--yes` run picks them, not even `--category dev-cache`.
- A uv cache of 10 MB or more that is a real folder in a default location (`~/.cache/uv`,
  `~/Library/Caches/uv`) is listed with its size and the hint to run `uv cache clean`, and is never
  deleted from there, in any mode.
- Sizes that a delete may not return in full read `up to X`: the pnpm store, the Bun cache,
  `node_modules`, virtualenvs, Homebrew, unavailable simulators and Temp Files, and any total that
  includes one of them.
- Without a terminal, `clean --dry-run` and `purge --dry-run` preview what `--yes` would pick instead
  of waiting at a prompt, and a run with neither flag stops with one line and exit code 1. Ctrl+C at a
  prompt prints `Cancelled.` and exits 130, with no stack trace.
- `purge`, `scan` and `clean` find build artifacts (`node_modules`, `.venv`, `target`, ...) and
  leaked `tmp_pack_*` files at any depth below a project root; they stopped five levels down, so
  `purge --path ~/code/_archive` found none of the 186
  `node_modules` folders under it, all of them deeper than that.
  The search never looks inside a match or a `.git` folder, waits up to 10 minutes per root instead
  of 60 seconds, and adds a warning naming the root when it stops early. `purge` prints the
  warnings its search raised right after the search, so they show before it asks or deletes and also
  when it finds nothing. `doctor` now prints the warnings its scanners raised; it printed none before.

### Safety

- `assertSafeToDelete` now also rejects any target that is an ancestor of a
  protected path (e.g. deleting `/private/var` would remove `/private/var/db`).
- `PROTECTED_PATHS` prevents deletion of home, Documents, Desktop, Downloads,
  Pictures, Music, Movies, .ssh, .gnupg, and system directories.
- `assertSafeToDelete` rejects `/` and any near-root path.
- Docker cleanup uses `docker system prune -a -f` and `docker volume rm` of listed anonymous
  volumes (never manual `rm`); named volumes are kept.
- iOS simulator cleanup uses `xcrun simctl delete unavailable`.
- Time Machine and APFS snapshot deletion shell out to the official
  `tmutil` / `diskutil` commands with sudo.
- `du -sk` is called with a 30 s timeout to prevent hangs on
  SIP-protected directories.
- `--dry-run` is strictly side-effect-free.

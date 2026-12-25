# Releasing a new version

Installed copies of Penny check the newest *published* GitHub release once a day and offer the
download. Pushing to `master` notifies no one; publishing a release does.

## 1. Get the version ready

1. Make sure `master` is green: the latest commit has a check mark on GitHub, or run
   `.venv/bin/ruff check . && .venv/bin/pytest`.
2. In `CHANGELOG.md`, rename **Unreleased** to the new version and date, for example
   `## 1.6 (2027-01-15)`, and start a fresh empty **Unreleased** above it.
   "Behind the scenes" lines stay in the changelog but don't go in the release notes.
3. Set `__version__` in `app/__init__.py` to the same version.
4. Commit both as "Penny 1.6" and push.

## 2. Build

```bash
scripts/build_mac_app.sh
```

It makes `dist/Penny-<version>.dmg`, one app for Apple-chip and Intel Macs. The Intel half builds
through Rosetta on an Apple-chip Mac; if it says "Bad CPU type", install Rosetta with
`softwareupdate --install-rosetta --agree-to-license`. Before making the .dmg it checks the app
for anything of yours, and stops if it finds something.

Install the new app over your own and open it once, to see it start.

## 3. Publish

On GitHub, make a release with the tag `v1.6` on `master`, titled "Penny 1.6", with the .dmg
attached (or `gh release create v1.6 dist/Penny-1.6.dmg --draft --target master`, then publish the
draft from the Releases page). The notes follow the same pattern each time:

```markdown
Penny is a personal finance tracker that runs on your own Mac. Your data stays on your Mac.

**New in 1.6**

- (the version's lines from CHANGELOG.md)

**Install:** download `Penny-1.6.dmg` below, open it, and drag Penny onto Applications. It works on
Apple-chip and Intel Macs running macOS 12.3 or later. The first time you open it, macOS may say it
can't check Penny for malware: click **Done**, then go to **System Settings → Privacy & Security**
and click **Open Anyway**. You may need to do this again after an update.

Already using Penny? Quit it, then install this over it. Your data isn't stored in the app, so it stays put.
```

The update check only sees releases of a public repository; on a private one it quietly finds nothing.

**Update now** (`app/mac/updater.py`) installs the release's `.dmg` from inside Penny. It needs the
.dmg attached to the release (GitHub lists its SHA-256 checksum, which Penny checks the download
against) and the version in the app's Info.plist to match the release's tag, which the build takes
from `app/__init__.py`. Installed copies older than 1.6 only have the **Download** button.

# ReelCatch releases

When shipping a code change to `main`, publish a matching GitHub release as part of the same task.

- Use a new version for each release. Keep `extension/manifest.json`, `package.json` and the root package version in `package-lock.json` in sync.
- Run `npm test`, the resolver tests with `python -B -m unittest discover -s test -p test_youtube_helper.py`, and `npm run build`. Build on Windows x64 with PyInstaller available to Python or set `REELCATCH_WINDOWS_HOST` to the Windows x64 resolver built from the same revision.
- Tag the tested commit as `v<version>` and attach the single `dist/reelcatch-<version>.zip` containing Chromium, Firefox and native setup.
- Summarize the changes in the release notes, update the README install link and verify that the public ZIP matches the local package.

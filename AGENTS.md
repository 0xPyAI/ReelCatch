# ReelCatch releases

When shipping a code change to `main`, publish a matching GitHub release as part of the same task.

- Use a new version for each release. Keep `extension/manifest.json`, `package.json` and the root package version in `package-lock.json` in sync.
- Run `npm test`, the helper tests with `python -B -m unittest discover -s test -p test_youtube_helper.py`, and `npm run build`. Build the Windows YouTube helper with `scripts/build-youtube-helper.ps1` using a Python environment with PyInstaller.
- Tag the tested commit as `v<version>` and attach the versioned Chromium ZIP, Firefox XPI and YouTube helper ZIP from `dist/`.
- Summarize the changes in the release notes, update the README install links and verify that all three public downloads match the local packages.

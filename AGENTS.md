# ReelCatch releases

When shipping a code change to `main`, publish a matching GitHub release as part of the same task.

- Use a new version for each release. Keep `extension/manifest.json`, `package.json` and the root package version in `package-lock.json` in sync.
- Run `npm test` and `npm run build`. Tag the tested commit as `v<version>` and attach the versioned Chromium ZIP and Firefox XPI from `dist/` to the release.
- Summarize the changes in the release notes, update the README install links and verify that both public downloads match the local packages.

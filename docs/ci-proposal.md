# CI Proposal: Linux Workflow

Existing CI is `.github/workflows/windows-native.yml` (Windows 2022,
Node 26.8.1, native addon build, Playwright install, full test suite).
There is no Linux CI, so POSIX regressions (path handling, install
script behavior off Windows) are only caught manually.

The workflow below is kept here as a proposal instead of being added
under `.github/workflows/`, because pushing workflow files requires the
`workflow` token scope, which the current push credential may not have.
Add it as `.github/workflows/linux.yml` once that scope is confirmed.
It deliberately excludes the Playwright-dependent tests by not
installing browsers and filtering the known browser-bound files; the
Windows workflow remains the full-suite gate.

```yaml
name: Linux Typecheck and Tests

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

permissions:
  contents: read

jobs:
  linux:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
          cache: npm
      - name: Install (native addon is Windows-only and must skip cleanly)
        run: npm ci
      - name: Typecheck
        run: npm run typecheck
      - name: Build
        run: npm run build
      - name: Tests excluding Playwright-browser-dependent files
        run: |
          node -e "const s=require('./package.json').scripts.test; console.log(s)" \
            | sed 's/tsx --test/npx tsx --test/' > /tmp/test-cmd.sh
          # Browser-bound files fail without Chromium; Windows CI covers them.
          sed -i -E 's#src/(browser|backups)/[^ ]+\.test\.ts##g' /tmp/test-cmd.sh
          bash /tmp/test-cmd.sh
```

Notes:

- Pin action versions by SHA before adopting, matching the existing
  Windows workflow's pinning style.
- If the filtered test list drifts, prefer an explicit `test:ci` script
  in `package.json` over the `sed` approach.
- A future improvement is installing Playwright Chromium on Linux too
  (`npx playwright install --with-deps chromium`) and running the full
  suite on both platforms.

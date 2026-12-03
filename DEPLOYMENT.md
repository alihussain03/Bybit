# Deploy the Bybit scanner with GitHub Pages

GitHub Pages serves the existing `dist/` website over HTTPS. The scanner runs in
each visitor's browser and connects directly to Bybit's public REST and WebSocket
APIs. There is no backend, build step, database, API key or hosting secret to set
up. Your computer can be switched off after publication.

## 1. Commit the scanner and its workflow

This cloned repository contains the scanner at its root:

```text
Bybit/
  .github/workflows/deploy-bybit-pages.yml
  dist/
    index.html
    ...scanner modules and styles
  package.json
  ...test files and documentation
```

Commit the application, tests and
[deployment workflow](.github/workflows/deploy-bybit-pages.yml) together.
The workflow tests the scanner and uploads only `dist/`, so the scanner's
`index.html` is at the root of the published website.

Keep this as the repository's only Pages deployment workflow. A second workflow
that uploads the repository root can replace the tested site with a different
layout and bypass the test job.

If you later move the project into a larger repository's `Bybit/` subdirectory,
place the workflow in that repository's root `.github/workflows/`.
The workflow supports either layout.

## 2. Enable GitHub Pages

1. Open the GitHub repository's **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to **GitHub Actions**.
3. Commit and push the scanner, its `dist/` assets and the root workflow to the
   repository's default branch.
4. Open **Actions → Test and deploy Bybit scanner** and wait for both jobs to
   succeed. If the files were already pushed before enabling Pages, select
   **Run workflow** on the default branch.
5. Open the website link shown by the deployment or in **Settings → Pages**.

For an ordinary GitHub.com project repository, the address is:

```text
https://YOUR-USERNAME.github.io/YOUR-REPOSITORY/
```

Use your actual GitHub repository name if it differs from the local folder name,
and use the deployment's actual link if you have a custom domain. Enable
**Enforce HTTPS** in Pages settings
if it is available and not already enabled.

GitHub Pages must be available for the repository under your GitHub plan. For a
free personal account, a public repository is the straightforward option.

GitHub's official setup guide:
[Deploying your website automatically](https://docs.github.com/en/get-started/start-your-journey/deploying-your-website-automatically).

## Updates and checks

- Every push runs the existing automated Node.js tests. Pull requests also run
  the tests without publishing.
- A successful push to the default branch publishes `dist/`. Manual runs publish
  only when the selected branch is the default branch.
- The workflow detects the default branch, so `main`, `master` and other default
  branch names work without editing the YAML.
- Only `dist/` is uploaded to the public website. Keep it committed: these are
  maintained application files, not disposable build output.
- No `npm install` is needed because the project has no npm dependencies.

Before pushing, you can run:

```sh
npm test
```

For local use, `npm start` still opens `http://127.0.0.1:8080`.

## Access from other devices

Open the published HTTPS address on another computer, tablet or phone. No Node.js
installation is needed on those devices. Watchlists and preferences are saved in
each browser's local storage; they do not automatically sync between devices.
Scanning and stream monitoring run while the page is open.

Publishing makes the website remotely accessible. Live market data still depends
on Bybit being reachable from the visitor's location and network. Bybit documents
regional restrictions, including API HTTP 403 responses. Hosting the page on
GitHub does not change those restrictions. See
[Bybit integration guidance](https://bybit-exchange.github.io/docs/v5/guide).

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Workflow is missing from Actions | Ensure it is in `.github/workflows/` at the Git repository root. Include hidden folders when uploading files. |
| Tests pass but deployment is skipped | Push to the repository's default branch, or select that branch for **Run workflow**. |
| Configure Pages fails or reports a missing site | Select **GitHub Actions** under **Settings → Pages**, and confirm Pages is available for the repository. |
| Pages deployment is denied | Check repository/organization Actions permissions and the `github-pages` environment's allowed deployment branches. |
| Website returns 404 | Wait for a successful deployment and use its exact URL, including the repository path and trailing slash. |
| CSS or modules return 404 | Commit all of `dist/`, preserve filename case, and deploy the whole directory. The app uses relative asset paths. |
| Page loads but scanning fails | Inspect the displayed API error and the browser's network tools for Bybit connectivity, browser CORS errors, regional restrictions or rate limits. |

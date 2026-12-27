# Distribution plan

Work through the steps in order. Items marked "verify" depend on a third party and were not tested.

## Repository metadata

Description:

> Replays captured requests as every account and shows who can read what, in a grid you can check in CI.

Topics: `security`, `security-tools`, `access-control`, `authorization`, `authorized-testing`, `idor`, `bola`, `multi-tenant`, `rbac`, `har`, `burpsuite`, `regression-testing`, `api-testing`, `cli`, `nodejs`, `typescript`

## 1. Make the repository public

npm does not generate provenance for private repositories, and `release.yml` publishes with `--provenance`.

- [ ] Check the history for anything that should not be public
- [ ] Settings > General > Change visibility
- [ ] Enable private vulnerability reporting (SECURITY.md points to it)

## 2. npm

- [ ] `npm view rolegrid` still returns "not found" (it did on 2026-12-27)
- [ ] GitHub: Settings > Environments, create `npm`; add a short-lived npm token as the secret `NPM_TOKEN` for the first release
- [ ] After the first release: npmjs.com > package settings > trusted publisher: owner `UjwalAKrishna`, repository `rolegrid`, workflow `release.yml`, environment `npm`. Then delete the secret and revoke the token

## 3. Release v1.0.0

- [ ] Put the release date in `CHANGELOG.md`
- [ ] Merge `develop` into `main` through a pull request
- [ ] Tag `main` with `v1.0.0` and push the tag; `release.yml` publishes to npm and creates the GitHub Release
- [ ] In an empty directory, run `npx rolegrid --version`

## 4. Cloudflare Pages

- [ ] `npx wrangler pages project create rolegrid --production-branch main`
- [ ] `npx wrangler pages deploy website --project-name rolegrid`
- [ ] Check that the address is `https://rolegrid.pages.dev`. If it is not, replace the URL in `website/`, `package.json`, `scripts/demo/capture.mjs` and re-record the demo
- [ ] Set the repository homepage and upload `assets/og-preview.png` as the social preview

## 5. Before announcing

- [ ] Import one real export each from Chrome, Firefox, Safari and the current Burp Suite. The tests use samples written for them; update the README with what you find
- [ ] Run it against an app of your own with two test customers, and fix what is confusing
- [ ] Have someone else read `src/verdict.ts` and `src/replay.ts`: a wrong pass is the worst bug this tool can have

## 6. Announce

Use `launch-pack.md`. One channel at a time, and stay around to answer. Every post must say that it is for apps you own or are authorised to test.

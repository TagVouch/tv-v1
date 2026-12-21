# TagVouch — GitHub Pages build

Static, installable deployment of [TagVouch](https://github.com/jonesckevin/TagVouch), an offline-first inventory tracking PWA with NFC, barcode, and keyboard-wedge scanning plus physical-presence verification.

- **Live site:** https://tagvouch.4n6post.com/
- **Source project:** https://github.com/jonesckevin/TagVouch
- **License:** GPL-3.0 (see [LICENSE](./LICENSE))

This repository is generated from the `public/` directory of the TagVouch source project. The files under `assets/`, along with `index.html`, `404.html`, `manifest.webmanifest`, `sw.js`, `robots.txt`, and `sitemap.xml`, are rebuilt from `public/`; review changes here before committing. `.github/workflows/deploy-pages.yml` deploys the repository root through GitHub Actions on every push to `main`.

The Pages build stores inventory in the browser (SQLite via sql.js and IndexedDB) or connects to a self-hosted TagVouch Flask + SQLite server configured during onboarding.
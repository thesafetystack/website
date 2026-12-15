# The Safety Stack website

This repository holds the website of The Safety Stack (plain static files at the root) together with the dataset explorer source in `explorer-src/`. [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) exports the latest Hugging Face dataset release, builds `explorer-src/app`, and publishes the combined site to GitHub Pages with the explorer mounted natively at `/explorer/`.

## Files

| File | What it is |
|---|---|
| `index.html` | The front page. |
| `why.html` | The "Why Stack?" page. |
| `team.html` | The Team page. |
| `Main.dc.html`, `Mobile.dc.html` | The interactive scroll walkthrough for wide and narrow windows. Lazy-loaded on demand when the front-page stack illustration is hovered/clicked. |
| `stack.html` | The stack visualisation. |
| `explorer-src/` | The Dataset explorer source (`export/` and `app/`), built in GitHub Actions and mounted at `/explorer/`. See `explorer-src/README.md`. |
| `nav.js` | Shared navigation ribbon, light/dark theme tokens and toggle, and instant client-side page switching across the four pages. Pass `?style=classic` to preview the earlier cream/monospace palette. |
| `summary.json`, `summary.js` | The data of the stack visualisation. Both hold the same content. The page reads `summary.json` when it is served from a web address and `summary.js` when it is opened from disk. |
| `release.js` | The id, date and number of documents of the release the summary files were built from, as `window.__TSS_RELEASE = {id, created_at, documents}` (about 100 bytes). `nav.js` loads it on every page, and each footer shows the release id next to the Hugging Face link. When the file is missing the footers show the value written in `nav.js`. |
| `support.js` | The Design Components runtime used by the interactive pages. |
| `vendor/` | Local copies of React 18.3.1 UMD (`react.production.min.js`, `react-dom.production.min.js`) so pages render with zero third-party runtime requests. |
| `favicon.svg`, `favicon.ico`, `apple-touch-icon.png`, `og-image.png` | Site icons (transparent adaptive SVG + PNG/ICO fallbacks) and 1200×630 Open Graph preview image. |
| `404.html`, `robots.txt`, `sitemap.xml` | Custom error page and crawler metadata. |
| `.nojekyll` | An empty file that tells GitHub Pages to serve the files unchanged. |
| `tools/build_summary.py` | The script that builds `summary.json`, `summary.js` and `release.js` from one dataset release. |
| `tools/SUMMARY-FORMAT.md` | The description of the summary file. |

## How the data updates

The deploy workflow runs on every push to `main` and once a day. Each run finds the newest `release-YYYY-MM-DD` tag of [thesafetystack/the-safety-stack](https://huggingface.co/datasets/thesafetystack/the-safety-stack), builds the explorer data and `summary.json`, `summary.js` and `release.js` from it, and publishes them together. It stops without publishing if they are not all from the same release. No token or commit is needed. To publish a particular release, run the workflow by hand with `release_tag`; the next scheduled run or push returns to the newest one.

The copies of `summary.json`, `summary.js` and `release.js` committed here (release 2026-11-22) are only for viewing the site locally. The published site never uses them. To rebuild them:

```
python tools/build_summary.py <release folder> <output folder>
```

The release folder is one release of the dataset as published, with `release.json`, `data/corpus.parquet` and `taxonomies/`. The script needs Python with `duckdb` and `pyyaml`; the workflow pins DuckDB 1.5.6. Two runs on the same release give the same bytes.

GitHub turns off scheduled workflows in a public repository after 60 days without activity. If that happens, turn the workflow back on in the Actions tab.

The weekly cycle in [the-safety-stack-pipeline](https://github.com/thesafetystack/the-safety-stack-pipeline) can also commit these three files here (`WEBSITE_GITHUB_TOKEN`, D810). The published site does not depend on it.

Four things in the script are kept by hand and do not follow the data: the list of labs with their sources, the lab and model names used to tie a suspicion to a lab, the three layer definitions, and the wording of the key. They are in the settings block at the top of the script.

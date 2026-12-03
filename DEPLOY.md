# Deploying the dataset explorer

The explorer is static: `export/export.py` turns one public release of the dataset into JSON files under
`app/public/data/`, `pnpm build` copies them into `app/dist/` with the compiled app, and `app/dist/` is
served as Cloudflare Workers static assets. There is no edge code (`wrangler.jsonc` has only an `assets`
block) and nothing in this directory holds or needs a credential. Deploying is a manual step by the
owner of the Cloudflare account.

## Sequence

```bash
# from this directory
uv run export/export.py --release release-2026-11-22        # 1. data for the release tag
(cd app && pnpm install && pnpm test && pnpm build)         # 2. tests, production build -> app/dist
uv run export/check_data.py --release-dir export/.cache/release-2026-11-22 \
    --pages export/.cache/expected-pages.json               # 3. built data against the release
(cd app && node scripts/check-pages.mjs --expected ../export/.cache/expected-pages.json \
    --out ../export/.cache/pages-check)                     #    built pages in a headless browser
npx wrangler deploy --name stack-model-explorer             # 4. upload (needs `wrangler login`)
```

For a new weekly release, change the tag in step 1 (and in step 3's `--release-dir`) and run the same
sequence. The export downloads about 90 MB into `export/.cache/<tag>/` and takes about a minute; the
data check takes about a minute and the page check about a minute and a half.

`npx wrangler deploy --dry-run` validates the configuration and reads the assets directory without a
login (run on this build with wrangler 4.168.0: it read the assets directory and exited cleanly).

## Worker name

The address the project website links to, `https://stack-model-explorer.gavento.workers.dev/`, belongs
to a worker named `stack-model-explorer`, while `wrangler.jsonc` still names the worker
`model-roles-explorer`. Step 4 therefore passes `--name stack-model-explorer`; a plain
`npx wrangler deploy` would create or update a different worker that nothing links to. To try a build
first, deploy it under another name (`--name <preview name>`). Changing `name` in `wrangler.jsonc` to
the public one removes the need for the flag; it was left as it was.

## Size against Cloudflare's limits

Limits for Workers static assets, from Cloudflare's documentation (Workers > Platform > Limits, read
2026-11-27): 20,000 files per Worker version on the free plan and 100,000 on the paid plan (Wrangler
4.34.0 or later for the higher number), 25 MiB per file. No limit on the total size is stated.

This build (release 2026-11-22, 43,826 documents):

| | This build | Limit |
|---|---|---|
| Files in `app/dist` | 5,266 | 20,000 (free plan) |
| Total size | 220.9 MB (220,901,732 bytes) | none stated |
| Largest file | `data/docs/3.json`, 2.8 MB (2,791,461 bytes) | 25 MiB |

Where the files come from: 4,096 detail buckets (138.6 MB), 1,024 technique-detail buckets (62.5 MB),
128 author buckets (4.5 MB), 4 `docs/` chunks (11.0 MB), 4 `techs/` chunks (2.7 MB), `core.json`
(1.1 MB), `techniques.json`, `verify.json` and `export-summary.json`, and the app itself (`index.html`,
one script of 0.3 MB, one stylesheet, three icons). The technique view accounts for 1,029 of the files
and 65.3 MB; without it the build is 4,237 files and 155.6 MB. The export fails rather than write a file
above 20 MiB, and picks the number of `docs/` chunks so that each stays under 3 MiB. The numbers of a
run are in `app/public/data/export-summary.json`, and `export/check_data.py` checks them against the
limits.

The release has seven times the documents of the first prototype, which shipped one detail file per
document; detail and author files are now hashed into a fixed number of buckets, so the file count does
not grow with the corpus.

Transfer: the edge compresses JSON in transit (measured on the deployed prototype on 2026-11-27: a 3.78 MB
JSON file arrived as 1.04 MB with `content-encoding: br`). A first visit to the matrix downloads
`core.json` and the `docs/` chunks, 12.1 MB uncompressed; the technique view adds `techniques.json` and
the `techs/` chunks, 2.8 MB; a document page downloads `core.json`, one detail bucket and one
technique-detail bucket.

## Missing files and the single-page fallback

`wrangler.jsonc` sets `not_found_handling: "single-page-application"`, so a request for a path that is
not a file returns `index.html` with status 200. That also holds for a data file that does not exist.
The app's loader (`app/src/api.ts`) recognises an HTML answer where it expected JSON and treats it as
"not found"; a document id that is not in its bucket is "not found" as well. Both show the same
not-found view.

## What a deploy publishes

Everything under `app/dist`: the app, and the data built from the public release (titles, bylines,
quotes and annotations as the release ships them). Nothing else is uploaded.

# The Safety Stack dataset explorer

A static web page for browsing [The Safety Stack](https://thesafetystack.ai/) dataset: which AI models its
documents name and in what role, and which safety techniques they discuss.

It runs at <https://stack-model-explorer.gavento.workers.dev/>, and the project website shows it in a
frame. It is a prototype: a reading aid for the dataset's annotations, not a finished product.

## How it relates to the rest of the project

- Data: the public dataset release on Hugging Face,
  [`thesafetystack/the-safety-stack`](https://huggingface.co/datasets/thesafetystack/the-safety-stack),
  one release tag per build. The explorer depends on nothing else: no database, no API, no credentials.
- Vocabularies: the models catalogue and the organisation vocabulary that the release ships (the same
  files as in the [data repository](https://github.com/thesafetystack/the-safety-stack), CC0).
- The dataset's processing pipeline is in its own repository,
  [`thesafetystack/the-safety-stack-pipeline`](https://github.com/thesafetystack/the-safety-stack-pipeline)
  (MIT); the explorer does not use its code, only the release it produces.
- The [website](https://thesafetystack.ai/) embeds the explorer in a frame (see "Embedded mode").
- No backend: an export script turns one release into JSON files, and a Vite + React + TypeScript
  single-page app (hash router) reads them. The whole thing is a static site (see "Deploying").

The labels shown are a language model's readings of public documents. They record what a document says,
not whether it is true, and have not been individually verified; the dataset card reports how well they
agree with three language-model judges. An empty cell means no evidence was found in this release, not
that the thing is absent.

## Views

| Route | View |
|---|---|
| `#/` | Models: the model catalogue (collapsible tree) against the ten roles, the document types, or organisations. A cell counts documents; clicking it lists them. |
| `#/techniques` | Techniques: groups of safety techniques against model families or makers. A cell counts documents that carry both. The grouping is an editorial draft (see below). |
| `#/docs` | Documents: search and filters (source channel, document type and kind, organisation, model subtree with a minimum strength). |
| `#/doc/:id` | One document: bibliographic header and link to the source, organisations, the relevance verdicts, the role table with the evidence quotes as the release ships them, rejected candidates, variant and off-catalogue models, name-matcher hits. |
| `#/model/:id` | One catalogue node (family, group or model): facts from the catalogue, role distribution, a timeline with release markers, documents. |
| `#/org/:id` | One organisation of the vocabulary and its sub-units: documents by basis (own publication channel, byline affiliation) and the models they touch. `#/org/unattributed` lists documents with no organisation recorded. |
| `#/person/:name` | Documents by byline name. Names are the metadata strings as released: not normalised, not disambiguated. |
| `#/verify` | Spot-check: a seeded random sampler of documents, the rejected-candidate flags, and the release's annotation-quality table. |

Counting rule, everywhere: a document counts for a model when the annotation gives that model, or a
model below it in the catalogue, a role at strength 1 or more (`roles.mentioned >= 1`, as the dataset
card prescribes). Only catalogue rows count. Named derivatives (`variant_models`: fine-tunes, size
variants) are listed on the document page and are an explicit option of the Documents filter, but are
not folded into their base model's counts; the model page says how many further documents name only a
derivative. Candidates the name matcher found and the annotation rejected (every role 0) are never
counted; the document page lists them with their flags.

Organisations come from two things the release carries: the organisations named in a paper's byline
affiliations (`annotations.affiliation_orgs`), and the channel a document was collected from when that
channel is an organisation's own blog or card page (`export/channel_orgs.yaml` is the whole table). The
matrix's organisation columns are computed from the vocabulary's `frontier-lab` and `ai-safety-org` tags.

The technique view counts, per cell, the distinct documents that count for the column (the rule above)
and carry a technique of the row: in any role (the technique has a row, `mentioned >= 1`) or, by a switch,
used in the document's own work (`used >= 2`, the dataset card's recipe, leaving out rows flagged
`quote_unverified`, as the release's format notes advise for own-use claims). A group, family or kind row
counts each document once, however many of its techniques the document carries. A cell is not evidence
that the technique was applied to that model or deployed by its maker: documents usually name several
models and several techniques, and every combination is counted. The taxonomy's nine group nodes
(generic mentions of a field) are not counted.

The rows of that view come from `export/technique-groups-0.2.0-draft.yaml`: a display grouping of the
234 techniques of the techniques taxonomy into 3 kinds, 18 families and 34 groups. It is a DRAFT that no
person has reviewed, it is editorial, and it is not part of the taxonomy. The file pins the taxonomy
version and sha256 it was made for; the export fails if they differ from the release's taxonomy or if a
technique has no group. The view switches between the group and the family level.

The explorer shows only what the release ships: titles, bylines, quotes as released. It fetches no
abstracts or other text from elsewhere, and makes no third-party request at run time.

## Layout

```
LICENSE                   MIT, for the code (see "Licence")
wrangler.jsonc            Cloudflare Workers static-assets configuration (see "Deploying")
.github/workflows/ci.yml  unit tests, build and lint on every push and pull request
export/export.py          release -> app/public/data (uv script; pyarrow, pyyaml)
export/check_data.py      independent check of the built data against the release (uv script; DuckDB)
export/channel_orgs.yaml  own-publication channels -> organisation ids
export/technique-groups-0.2.0-draft.yaml   draft grouping of the techniques (rows of #/techniques)
export/fixture/           a small export (20 release documents) for the tests
app/                      Vite + React 18 + TypeScript (strict) + zod
  package.json            pins pnpm (packageManager) and Node 20 or later (engines)
  pnpm-workspace.yaml     makes app/ its own pnpm workspace root
  src/contracts.ts        schemas of every data file, the in-memory row
  src/api.ts              loaders (chunks, buckets), error kinds
  src/site-tokens.css     everything borrowed from the website's style, in one file
  src/embed.ts            embedded mode: query parameters, allowed parent origins, theme messages
  src/palette.ts          role colours for both colour schemes
  tests/                  vitest
  scripts/check-pages.mjs headless-browser check of the production build
  scripts/screenshot.mjs  screenshots of every view
```

## Data files

`export/export.py` writes, into `app/public/data/` (git-ignored, regenerated per release):

| File | Content |
|---|---|
| `core.json` | release tag and date, counts, taxonomy versions, the model catalogue (trimmed), the organisations referenced, the matrix's organisation columns |
| `docs/<k>.json` | the whole-corpus working set in a few columnar chunks (one compact row per document) |
| `doc/<bucket>.json` | per-document detail, 4,096 buckets keyed by a hash of the document id |
| `authors/<bucket>.json` | byline name -> document ids, 128 buckets keyed by a hash of the name |
| `techniques.json` | the technique grouping, technique names, the model columns of the technique view |
| `techs/<k>.json` | each document's technique rows (index and role strengths), aligned with the `docs/` chunks |
| `tdoc/<bucket>.json` | each document's technique rows with quotes as released, 1,024 buckets |
| `verify.json` | aggregates for the spot-check page |
| `export-summary.json` | counts and sizes of the run |

The export verifies every input file against the sha256 and size recorded in the release's
`release.json`, uses the taxonomy versions `release.json` names, and stops if the row count differs from
the manifest or an id is missing from a taxonomy. It reads no environment variables and needs no
credentials. Output is deterministic.

## Running it locally

Requirements: [uv](https://docs.astral.sh/uv/), Node 20 or later, and pnpm 10.34.9 (the version
`app/package.json` pins; where pnpm is not installed, `npx pnpm@10.34.9 <command>` works in its place).
`app/` is its own pnpm workspace, so it installs the same way inside another pnpm workspace.

```bash
# 1. data for one release (downloads about 90 MB into export/.cache/, takes about a minute)
uv run export/export.py --release release-2026-11-22

# 2. the app
cd app
pnpm install
pnpm dev            # development server
pnpm test           # unit and render tests (vitest, on export/fixture)
pnpm build          # tsc + vite build -> app/dist (includes the data)
```

The unit tests and the build need only `export/fixture/`, not step 1; without step 1 the development
server and the build have no data to show.

`export.py --release-dir DIR` reads an already downloaded release (it does not create `export/.cache/`,
where the checks below write their outputs: create it first); `--taxonomies-dir DIR` takes the
taxonomy files from a clone of the data repository instead (same checksums required); `--fixture`
regenerates `export/fixture/`; `--technique-groups FILE` reads another grouping file.

## Updating to a new release

The dataset has weekly releases. For a new tag (here `release-2026-11-22`), from the repository root:

```bash
uv run export/export.py --release release-2026-11-22                  # data for the release
(cd app && pnpm install --frozen-lockfile && pnpm test && pnpm build)  # tests, production build -> app/dist
uv run export/check_data.py --release-dir export/.cache/release-2026-11-22 \
    --pages export/.cache/expected-pages.json                           # built data against the release
(cd app && node scripts/check-pages.mjs --expected ../export/.cache/expected-pages.json \
    --out ../export/.cache/pages-check)                                 # built pages in a headless browser
```

Both checks write into the git-ignored `export/.cache/` and exit non-zero on any failure. The data check
reads the release a second way (DuckDB over the parquet) without the export's code; the page check
serves `app/dist`, drives it in headless Chromium through Playwright (set `CHROMIUM_PATH` to use a
Chromium binary other than Playwright's own) and compares the rendered numbers with the values the data
check computed. The data check takes under a minute, the page check about four minutes. Then deploy
`app/dist` (see "Deploying").

## Deploying

The build is a static site in `app/dist`: for release 2026-11-22 about 221 MB in about 5,270 files, the
largest about 2.8 MB, almost all of it under `data/`. Asset and data URLs are relative, so any static
host can serve it, at a site root or under a path. The views are hash routes, so the server only ever
sees requests for `/` and for files; a data file that does not exist is shown as "not found" whether the
host answers 404 or falls back to `index.html`.

`wrangler.jsonc` is a working configuration for Cloudflare Workers static assets (no edge code, no
account id; `npx wrangler deploy` with a logged-in Wrangler). The worker's `name` decides its address:
deploying under `the-safety-stack-explorer` does not update the copy at the current address, which runs
under another worker name. Cloudflare's limits for Workers static assets (20,000 files per version on
the free plan, 25 MiB per file, as read in November 2026) leave room; the export refuses to write a file
above 20 MiB. The numbers of a run are in `app/public/data/export-summary.json`.

A deploy publishes everything under `app/dist`: the app, and the data built from the public release
(titles, bylines, quotes and annotations as the release ships them).

## Style

The look follows the project website. Everything borrowed from it (colours for the light and dark
schemes, font stacks, sizes, the header and footer) is in `app/src/site-tokens.css`, whose header names
the website revision it was taken from; re-syncing after a website change is an edit of that file.

## Embedded mode

The page can be shown in an iframe of the project website. With `?embed=1` in the query string (before
the `#`) the explorer's copy of the website header is not rendered; everything else stays. `theme=dark`
or `theme=light` sets the initial colour scheme. In embedded mode the page also accepts
`window.postMessage` messages `{type: "tss-theme", theme: "dark" | "light"}` from
`https://thesafetystack.ai`, from `http://127.0.0.1` with any port (for local testing), and from the
origins named in `VITE_EMBED_PARENT_ORIGINS` at build time, and nothing else; it sends no messages and
does not report its route to the parent. Links that leave the explorer open in a new tab. Nothing in the
build restricts framing.

`VITE_EMBED_PARENT_ORIGINS` is a comma-separated list of exact origins (scheme, host and port if not the
default; no path, no trailing slash, no wildcards), empty by default. Set it in the environment of
`pnpm build`, for example for a staging copy of the website:

```bash
VITE_EMBED_PARENT_ORIGINS=https://staging.example.org pnpm build
```

An entry that is not exactly an origin stops the page with an error naming the entry, rather than being
ignored.

## Licence

The code is under the MIT licence (`LICENSE`). Two parts of the repository are data rather than code and
follow the dataset's terms: `export/fixture/` (a small export of 20 documents of the release) and the
technique grouping file `export/technique-groups-0.2.0-draft.yaml`. The annotations and taxonomies are
released by the project under CC0 1.0; titles, bylines and quoted excerpts are third-party material and
remain their owners' (see the dataset's `LICENSE`).

## Contact

The explorer is made by The Safety Stack contributors. To report an error or ask for a correction in the
data, use the data repository's
[issue forms](https://github.com/thesafetystack/the-safety-stack/issues/new/choose) or write to
info@thesafetystack.ai. Takedown requests: takedown@thesafetystack.ai.

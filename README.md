# Dataset explorer

A static, client-side explorer of [The Safety Stack](https://thesafetystack.ai/) dataset: which AI
models its documents name and in what role, and which safety techniques they discuss. It is a prototype: a
reading aid for the dataset's model annotations, not a finished product.

- Data: the public dataset release on Hugging Face,
  [`thesafetystack/the-safety-stack`](https://huggingface.co/datasets/thesafetystack/the-safety-stack),
  one release tag per build.
- Vocabularies: the models catalogue and the organisation vocabulary that the release ships (the same
  files as in the [data repository](https://github.com/thesafetystack/the-safety-stack)).
- No backend: an export script turns one release into JSON files, and a Vite + React + TypeScript
  single-page app (hash router) reads them. The whole thing deploys as static files (`DEPLOY.md`).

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
export/export.py          release -> app/public/data (uv script; pyarrow, pyyaml)
export/check_data.py      independent check of the built data against the release (uv script; DuckDB)
export/channel_orgs.yaml  own-publication channels -> organisation ids
export/technique-groups-0.2.0-draft.yaml   draft grouping of the techniques (rows of #/techniques)
export/fixture/           a small export (20 release documents) for the tests
app/                      Vite + React 18 + TypeScript (strict) + zod
  src/contracts.ts        schemas of every data file, the in-memory row
  src/api.ts              loaders (chunks, buckets), error kinds
  src/site-tokens.css     everything borrowed from the website's style, in one file
  src/embed.ts            embedded mode: query parameters, allowed parent origins, theme messages
  src/palette.ts          role colours for both colour schemes
  tests/                  vitest
  scripts/check-pages.mjs headless-browser check of the production build
  scripts/screenshot.mjs  screenshots of every view
wrangler.jsonc            static-assets deployment (see DEPLOY.md)
```

`DESIGN.md` and `WAVES.md` describe the first prototype of August 2026, which read an internal
database; they are kept as history and no longer describe the data path.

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

## Running it

Requirements: [uv](https://docs.astral.sh/uv/), Node 20 or later, pnpm.

```bash
# 1. data for one release (downloads about 90 MB into export/.cache/, takes about a minute)
uv run export/export.py --release release-2026-11-22

# 2. the app
cd app
pnpm install
pnpm dev            # development server
pnpm test           # unit and render tests (vitest, on export/fixture)
pnpm build          # tsc + vite build -> app/dist (includes the data)

# 3. checks on the built data and on the built pages (outputs go to the git-ignored export/.cache/)
cd ..
uv run export/check_data.py --release-dir export/.cache/release-2026-11-22 \
    --pages export/.cache/expected-pages.json
(cd app && node scripts/check-pages.mjs --expected ../export/.cache/expected-pages.json \
    --out ../export/.cache/pages-check)
```

`export.py --release-dir DIR` reads an already downloaded release; `--taxonomies-dir DIR` takes the
taxonomy files from a clone of the data repository instead (same checksums required); `--fixture`
regenerates `export/fixture/`; `--technique-groups FILE` reads another grouping file.

To refresh for a new weekly release: run step 1 with the new tag, then `pnpm build`, the two checks, and
deploy (`DEPLOY.md`).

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

## Licence of the content

The annotations and taxonomies are released by the project under CC0 1.0; titles, bylines and quoted
excerpts are third-party material and remain their owners' (see the dataset's `LICENSE`). To report an
error or ask for a correction, use the data repository's
[issue forms](https://github.com/thesafetystack/the-safety-stack/issues/new/choose) or write to
info@thesafetystack.ai.

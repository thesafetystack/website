#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["duckdb>=1.1", "pyyaml"]
# ///
"""Independent check of the explorer's built data against the public dataset release.

The export (`export.py`) reads the release with pyarrow and writes the app's JSON files. This script reads
the same release a second way (DuckDB SQL over `data/corpus.parquet`, PyYAML for the taxonomies), derives
what the built files should say from the release's own documents (FORMAT.md, the dataset card) and the
explorer's data contract, and compares. It does not import the export or reuse its code.

    uv run export/check_data.py --release-dir DIR [--data app/public/data] [--report check.json]
        [--pages expected-pages.json] [--seed 20261122] [--sample 300]

Each check prints one line `PASS|FAIL name: expected vs got`; a failure lists up to 10 offending keys.
Exit code 0 only when every check passes. `--report` writes every check with its numbers and the
reconciled totals as JSON; `--pages` writes expected values (computed from the parquet only) for a
page-level check of the running app. `--sample N` sets how many documents get the full detail check
(0 or a number at least the corpus size checks every document).
"""

from __future__ import annotations

import argparse
import itertools
import json
import random
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

import duckdb
import yaml

# The ten model roles in the release's order (FORMAT.md, `model_roles.payload.models[].roles`). The docs
# chunks pack a row's strengths as sum(strength_i * 10**i) in this order (mentioned = units digit).
ROLES = [
    "mentioned",
    "cited_work",
    "discussed",
    "usage_experience",
    "built_on",
    "instrument",
    "modified",
    "evaluated_behavioral",
    "analyzed_internals",
    "introduced",
]
# Document-level flag kinds (FORMAT.md, "Candidates vs roles" and "Known inconsistencies"): a flag of a
# documented kind starts with `<kind>:`; anything else is malformed and counts as `other`.
FLAG_KINDS = ["subsumed", "bib_only", "matcher_fp", "not_found"]
FLAG_BITS = {"subsumed": 1, "bib_only": 2, "matcher_fp": 4, "not_found": 8, "other": 16}
FLAG_RE = re.compile(r"^(subsumed|bib_only|matcher_fp|not_found):")
# Matrix document-type columns over the providers' `doc_type`.
DOC_TYPE_COLUMNS = {
    "preprint": {"preprint"},
    "paper": {"paper", "conference", "journal"},
    "forum_post": {"forum_post"},
    "lab_blog": {"lab_blog"},
    "card": {"system_card", "model_card"},
}
DETAIL_BUCKETS = 4096
AUTHOR_BUCKETS = 128
FILE_LIMIT = 25 * 1024 * 1024  # Cloudflare Workers static assets: 25 MiB per file
FILES_LIMIT = 20_000  # and 20,000 files per version on the free plan
CHUNK_BUDGET = 3 * 1024 * 1024  # the explorer's own budget per docs chunk


def fnv1a32(key: str) -> int:
    h = 0x811C9DC5
    for b in key.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return h


def bucket(key: str, count: int) -> str:
    width = len(f"{count - 1:x}")
    return f"{fnv1a32(key) % count:0{width}x}"


assert [f"{fnv1a32(s):08x}" for s in ("", "a", "foobar")] == ["811c9dc5", "e40c292c", "bf9cf968"]


def flag_kind(flag: str) -> str:
    m = FLAG_RE.match(flag)
    return m.group(1) if m else "other"


def flag_node(flag: str) -> str | None:
    """The node a documented flag names (`kind:node[:by]`); None for a malformed flag."""
    if flag_kind(flag) == "other":
        return None
    return flag.split(":")[1]


def flag_mask(flags: list[str] | None) -> int:
    mask = 0
    for f in flags or []:
        mask |= FLAG_BITS[flag_kind(f)]
    return mask


def nonzero(strengths: list[int]) -> dict[str, int]:
    return {ROLES[i]: s for i, s in enumerate(strengths) if s}


def unpack(packed: int) -> dict[str, int]:
    """Decode a packed strength number; raises on a digit above 4 or more than ten digits."""
    out, i = {}, 0
    while packed:
        packed, s = divmod(packed, 10)
        if s > 4 or i >= len(ROLES):
            raise ValueError(f"bad packed strengths digit {s} at {i}")
        if s:
            out[ROLES[i]] = s
        i += 1
    return out


def max_merge(rows) -> dict[str, dict[str, int]]:
    """node -> {role: max strength >= 1} over (node, strengths list) rows; nodes left empty are dropped."""
    out: dict[str, dict[str, int]] = {}
    for node, strengths in rows:
        cur = out.setdefault(node, {})
        for role, s in nonzero(strengths).items():
            cur[role] = max(cur.get(role, 0), s)
    return {k: v for k, v in out.items() if v}


class Checks:
    def __init__(self) -> None:
        self.results: list[dict] = []

    def add(self, name: str, ok: bool, expected, got, offenders=None, info: str | None = None) -> bool:
        offenders = list(offenders or [])
        line = f"{'PASS' if ok else 'FAIL'} {name}: {_short(expected)} vs {_short(got)}"
        if info:
            line += f" ({info})"
        print(line, flush=True)
        if not ok and offenders:
            for o in offenders[:10]:
                print(f"    {_short(o, 300)}")
            if len(offenders) > 10:
                print(f"    ... {len(offenders) - 10} more")
        self.results.append(
            {
                "name": name,
                "pass": ok,
                "expected": expected,
                "got": got,
                "info": info,
                "offenders": offenders[:50],
                "offender_count": len(offenders),
            }
        )
        return ok

    def compare(self, name: str, expected: dict, got: dict, what: str = "keys", info=None) -> bool:
        """Compare two mappings key by key; offenders are `key: expected != got`."""
        bad = [
            f"{k}: {_short(expected.get(k, '<missing>'))} != {_short(got.get(k, '<missing>'))}"
            for k in sorted(set(expected) | set(got), key=str)
            if expected.get(k, "<missing>") != got.get(k, "<missing>")
        ]
        return self.add(name, not bad, f"{len(expected)} {what}", f"{len(bad)} differ", bad, info)

    def note(self, name: str, text: str) -> None:
        """An informational line: printed and reported, never a failure."""
        print(f"INFO {name}: {text}", flush=True)
        self.results.append({"name": name, "pass": None, "info": text})

    @property
    def ok(self) -> bool:
        return all(r["pass"] is not False for r in self.results)


def _short(x, n: int = 160) -> str:
    s = x if isinstance(x, str) else json.dumps(x, ensure_ascii=False, sort_keys=True, default=str)
    return s if len(s) <= n else s[: n - 1] + "…"


def load_json(path: Path):
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def version_key(v: str) -> tuple[int, ...]:
    return tuple(int(p) for p in v.split("."))


# ---------------------------------------------------------------- release side (parquet + YAML)


class Release:
    def __init__(self, release_dir: Path) -> None:
        self.dir = release_dir
        self.meta = load_json(release_dir / "release.json")
        self.newest = {
            name: max(entries, key=lambda e: version_key(e["version"]))
            for name, entries in self.meta["taxonomies"].items()
        }
        models = yaml.safe_load((release_dir / self.newest["models"]["path"]).read_text(encoding="utf-8"))
        orgs = yaml.safe_load((release_dir / self.newest["orgs"]["path"]).read_text(encoding="utf-8"))
        self.models_version, self.orgs_version = models["version"], orgs["version"]
        self.nodes = {e["id"]: e for e in models["entries"]}
        self.orgs = {e["id"]: e for e in orgs["entries"]}
        self.node_anc = {n: self._chain(n, self.nodes) for n in self.nodes}
        self.org_anc = {o: self._chain(o, self.orgs) for o in self.orgs}
        children = defaultdict(list)
        for n, e in self.nodes.items():
            if e.get("parent"):
                children[e["parent"]].append(n)
        self.node_children = children
        self.con = duckdb.connect()
        pq = str(release_dir / "data" / "corpus.parquet").replace("'", "''")
        self.con.execute(f"CREATE VIEW d AS SELECT * FROM read_parquet('{pq}')")
        nodes, ancs = zip(*[(n, a) for n, chain in self.node_anc.items() for a in chain])
        self.con.execute(
            "CREATE TABLE anc AS SELECT unnest(?::VARCHAR[]) AS node, unnest(?::VARCHAR[]) AS anc",
            [list(nodes), list(ancs)],
        )

    @staticmethod
    def _chain(i: str, table: dict) -> list[str]:
        out, seen = [], set()
        while i is not None:
            if i in seen or i not in table:
                raise SystemExit(f"taxonomy parent chain broken at {i!r}")
            seen.add(i)
            out.append(i)
            i = table[i].get("parent")
        return out

    def q(self, sql: str, params=None) -> list[tuple]:
        return self.con.execute(sql, params or []).fetchall()

    def rows(self) -> dict[str, dict]:
        """One compact record per document: what the docs chunks, the authors index and the totals need."""
        strengths = "[" + ", ".join(f"m.roles.{r}" for r in ROLES) + "]"
        sql = f"""
        SELECT doc_id, release_id, title, list_transform(authors, lambda a: a.name) AS authors,
               CASE published_precision WHEN 'day' THEN strftime(published_date, '%Y-%m-%d')
                    WHEN 'year_inferred' THEN strftime(published_date, '%Y') END AS d,
               published_precision, doc_type, identity.channels AS channels,
               list_filter(identity.members, lambda m: m.source_id = identity.anchor_source_id) AS anchor,
               annotations.affiliation_orgs.payload.org_ids AS oa,
               annotations.model_roles.metadata.status AS status,
               annotations.model_roles.metadata.annotator AS annotator,
               annotations.model_roles.metadata.provenance AS provenance,
               annotations.model_roles.payload.doc_kind AS dk,
               annotations.model_roles.payload.flags AS flags,
               list_transform(annotations.model_roles.payload.models,
                              lambda m: struct_pack(n := m.node_id, mt := m.matched_node_id, s := {strengths})) AS models,
               list_transform(annotations.model_roles.payload.variant_models,
                              lambda m: struct_pack(n := m.base_node_id, s := {strengths})) AS variants,
               annotations.model_roles.payload.extra_models AS extras,
               annotations.model_name_matches.metadata.status AS mm_status
        FROM d ORDER BY doc_id
        """
        cur = self.con.execute(sql)
        cols = [c[0] for c in cur.description]
        out = {}
        for t in cur.fetchall():
            r = dict(zip(cols, t))
            anchor = r.pop("anchor") or []
            r["ch"] = anchor[0]["channel"] if len(anchor) == 1 else ("<ambiguous anchor>" if anchor else None)
            out[r["doc_id"]] = r
        return out


# ---------------------------------------------------------------- built side (JSON)


class Built:
    def __init__(self, data_dir: Path) -> None:
        self.dir = data_dir
        self.core = load_json(data_dir / "core.json")
        self.verify = load_json(data_dir / "verify.json")
        self.summary = load_json(data_dir / "export-summary.json")
        self.chunk_errors: list[str] = []
        self.rows: dict[str, dict] = {}
        self.row_order: list[str] = []
        self.chunk_meta: list[dict] = []
        self.chunk_keys: list[tuple[int, set, set, set]] = []
        self.chunk_ids: list[list[str]] = []
        k = self.core["shards"]["docs"]
        for i in range(k):
            self._decode_chunk(i, k, load_json(data_dir / "docs" / f"{i}.json"))
        extra = sorted(
            p.name for p in (data_dir / "docs").iterdir() if p.name not in {f"{i}.json" for i in range(k)}
        )
        if extra:
            self.chunk_errors.append(f"docs/: files beyond the {k} chunks core.json names: {extra}")

    def _decode_chunk(self, i: int, k: int, w: dict) -> None:
        err = self.chunk_errors.append
        if (w.get("format"), w.get("chunk"), w.get("chunks")) != ("docs-1", i, k):
            err(
                f"docs/{i}.json header {w.get('format')}/{w.get('chunk')}/{w.get('chunks')}, expected docs-1/{i}/{k}"
            )
        tables, cols, n = w["tables"], w["cols"], w["n"]
        self.chunk_keys.append((i, set(w), set(tables), set(cols)))
        self.chunk_ids.append(list(cols["id"]))
        for name, col in cols.items():
            if len(col) != n:
                err(f"docs/{i}.json column {name} has {len(col)} values, n = {n}")
        for name, tab in tables.items():
            if tab != sorted(tab) or len(set(tab)) != len(tab):
                err(f"docs/{i}.json table {name} not sorted and unique")

        def look(table: str, idx):
            if idx is None:
                return None
            if not (isinstance(idx, int) and 0 <= idx < len(tables[table])):
                err(f"docs/{i}.json index {idx!r} outside table {table}")
                return None
            return tables[table][idx]

        def idx_list(col: str, val) -> list:
            if isinstance(val, list):
                return val
            err(f"docs/{i}.json column {col}: {val!r} where a list of indexes is expected")
            return []

        def pairs(flat) -> dict[str, dict[str, int]]:
            if len(flat) % 2:
                err(f"docs/{i}.json odd-length node/strength list")
            out = {}
            for j in range(0, len(flat) - 1, 2):
                node = look("node", flat[j])
                if node in out:
                    err(f"docs/{i}.json node {node} twice in one row")
                try:
                    out[node] = unpack(flat[j + 1])
                except ValueError as e:
                    err(f"docs/{i}.json {e}")
            return out

        self.chunk_meta.append(
            {"chunk": i, "n": n, "first": cols["id"][0] if n else None, "last": cols["id"][-1] if n else None}
        )
        for j in range(n):
            row = {
                "id": cols["id"][j],
                "t": cols["t"][j],
                "a": cols["a"][j],
                "an": cols["an"][j],
                "d": cols["d"][j],
                "ty": look("ty", cols["ty"][j]),
                "dk": look("dk", cols["dk"][j]),
                "ch": look("ch", cols["ch"][j]),
                "oc": [look("org", x) for x in idx_list("oc", cols["oc"][j])],
                "oa": [look("org", x) for x in cols["oa"][j]],
                "r": pairs(cols["r"][j]),
                "v": pairs(cols["v"][j]) if "v" in cols and cols["v"][j] is not None else {},
                "fl": cols["fl"][j],
            }
            if row["id"] in self.rows:
                err(f"doc {row['id']} in more than one docs row")
            self.rows[row["id"]] = row
            self.row_order.append(row["id"])


# ---------------------------------------------------------------- organisations (explorer contract, section "Organisations")


class OrgModel:
    """A document's organisations and the matrix's organisation columns, derived from the YAML and the
    channel table independently of the export."""

    def __init__(self, rel: Release, channel_table: dict, prow: dict[str, dict]) -> None:
        self.rel = rel
        self.mapped = channel_table.get("mapped") or {}
        self.no_org = set(channel_table.get("no_org") or [])
        # every own-publication organisation of a document: the anchor channel's first (if mapped), then
        # those of the other mapped channels in identity.channels order, deduplicated
        self.channel_orgs = {
            doc: list(
                dict.fromkeys(self.mapped[c] for c in [r["ch"], *(r["channels"] or [])] if c in self.mapped)
            )
            for doc, r in prow.items()
        }
        self.aff_orgs = {doc: list(r["oa"] or []) for doc, r in prow.items()}
        self.doc_orgs = {
            doc: list(dict.fromkeys(self.channel_orgs[doc] + self.aff_orgs[doc])) for doc in prow
        }
        tags = {o: set(e.get("tags") or []) for o, e in rel.orgs.items()}
        frontier = list(
            dict.fromkeys(rel.org_anc[o][-1] for o in sorted(rel.orgs) if "frontier-lab" in tags[o])
        )
        safety = [o for o in sorted(rel.orgs) if "ai-safety-org" in tags[o]]
        roots = set(frontier) | set(safety)
        self.docs_under = {
            c: {doc for doc, orgs in self.doc_orgs.items() if any(c in rel.org_anc[o] for o in orgs)}
            for c in roots
        }

        def aggregate(o: str) -> str:
            t = rel.orgs[rel.org_anc[o][-1]].get("type")
            return {"company": "_companies", "university": "_universities"}.get(t, "_other")

        agg = defaultdict(set)
        none = set()
        for doc, orgs in self.doc_orgs.items():
            if not orgs:
                none.add(doc)
            for o in orgs:
                if not roots & set(rel.org_anc[o]):
                    agg[aggregate(o)].add(doc)
        by_count = lambda cols: sorted(cols, key=lambda c: (-len(self.docs_under[c]), c))
        self.columns = (
            [(c, "frontier-lab") for c in by_count(frontier)]
            + [(c, "ai-safety-org") for c in by_count([s for s in safety if self.docs_under[s]])]
            + [(k, "aggregate") for k in ("_companies", "_universities", "_other")]
            + [("_none", "none")]
        )
        self.column_docs = {
            c: self.docs_under[c] for c, kind in self.columns if kind in ("frontier-lab", "ai-safety-org")
        }
        self.column_docs.update({k: agg[k] for k in ("_companies", "_universities", "_other")})
        self.column_docs["_none"] = none


# ---------------------------------------------------------------- checks 1-5: counts, catalogue, rows


def check_counts_and_ids(
    C: Checks, rel: Release, built: Built, prow: dict, detail_ids: dict[str, str]
) -> None:
    n = {
        "parquet rows": len(prow),
        "release.json rows.out": rel.meta["rows"]["out"],
        "core.release.documents": built.core["release"]["documents"],
        "core.counts.docs": built.core["counts"]["docs"],
        "docs chunk rows": len(built.row_order),
        "detail entries": len(detail_ids),
    }
    C.add("1 document count", len(set(n.values())) == 1, len(prow), n)
    ids = set(prow)
    for label, got in (("docs chunks", set(built.rows)), ("detail buckets", set(detail_ids))):
        diff = sorted(ids ^ got)
        C.add(
            f"1 ids equal: parquet vs {label}",
            not diff,
            len(ids),
            len(got),
            [f"{d}: only in {'parquet' if d in ids else label}" for d in diff],
        )
    misplaced = [
        f"{d} in doc/{b}.json, hashes to {bucket(d, DETAIL_BUCKETS)}"
        for d, b in detail_ids.items()
        if bucket(d, DETAIL_BUCKETS) != b
    ]
    C.add("1 detail entries in their FNV-1a bucket", not misplaced, 0, len(misplaced), misplaced)
    rid = {r["release_id"] for r in prow.values()}
    C.add(
        "1 rows carry release.json release_id",
        rid == {rel.meta["release_id"]},
        rel.meta["release_id"],
        sorted(rid),
    )
    C.add(
        "1 docs chunks decode cleanly", not built.chunk_errors, 0, len(built.chunk_errors), built.chunk_errors
    )
    order_ok = built.row_order == sorted(built.row_order)
    C.add(
        "1 docs chunk rows in doc_id order, contiguous chunks",
        order_ok,
        "sorted",
        "sorted" if order_ok else "unsorted",
        [],
        json.dumps(built.chunk_meta),
    )


def expected_node(e: dict) -> dict:
    mk = e.get("maker")
    makers = mk if isinstance(mk, list) else ([mk] if mk else [])
    lc, params = e.get("lifecycle") or {}, e.get("params") or {}
    return {
        "id": e["id"],
        "kind": e.get("kind"),
        "name": e.get("name"),
        "level": e.get("level"),
        "parent": e.get("parent"),
        "maker": [m["id"] for m in makers],
        "lab": (e.get("lab") or {}).get("id"),
        "gloss": e.get("gloss"),
        "released": lc.get("released"),
        "announced": lc.get("announced"),
        "params_total_m": params.get("total_m"),
    }


def check_catalogue(C: Checks, rel: Release, built: Built, prow: dict, om: OrgModel) -> None:
    core = built.core
    r = core["release"]
    annot = Counter(p["annotator"] for p in prow.values())
    exp_release = {
        "tag": f"release-{rel.meta['release_id']}",
        "id": rel.meta["release_id"],
        "created_at": rel.meta["created_at"],
        "format_version": rel.meta["format_version"],
        "documents": rel.meta["rows"]["out"],
        "taxonomies": {"models": rel.newest["models"]["version"], "orgs": rel.newest["orgs"]["version"]},
        "annotator": annot.most_common(1)[0][0],
    }
    C.compare("2 core.release facts", exp_release, {k: r.get(k) for k in exp_release}, "fields")
    url_ok = rel.meta["hf_repo"] in (r.get("dataset_url") or "") and exp_release["tag"] in (
        r.get("dataset_url") or ""
    )
    C.add(
        "2 core.release.dataset_url names the repository and the tag",
        url_ok,
        f"{rel.meta['hf_repo']} @ {exp_release['tag']}",
        r.get("dataset_url"),
    )
    yaml_v = {"models": rel.models_version, "orgs": rel.orgs_version}
    C.add(
        "2 taxonomy files are the newest listed versions",
        yaml_v == exp_release["taxonomies"],
        exp_release["taxonomies"],
        yaml_v,
    )
    C.add(
        "2 core.roles in the release's role order",
        [x["key"] for x in core["roles"]] == ROLES,
        ROLES,
        [x["key"] for x in core["roles"]],
    )

    exp_vocab = {n: expected_node(e) for n, e in rel.nodes.items()}
    C.compare("2 catalogue nodes match the models YAML", exp_vocab, core["vocab"], "nodes")

    exp_orgs = {
        o: {
            "name": e.get("name"),
            "type": e.get("type"),
            "parent": e.get("parent"),
            "tags": list(e.get("tags") or []),
        }
        for o, e in rel.orgs.items()
    }
    bad = [
        f"{o}: {_short(exp_orgs.get(o, '<not in YAML>'))} != {_short(v)}"
        for o, v in core["orgs"].items()
        if exp_orgs.get(o) != v
    ]
    C.add(
        "2 organisations in core.json match the orgs YAML",
        not bad,
        f"{len(core['orgs'])} orgs",
        f"{len(bad)} differ",
        bad,
    )
    needed = set()
    for orgs in om.doc_orgs.values():
        needed.update(orgs)
    for e in exp_vocab.values():
        needed.update(e["maker"])
        if e["lab"]:
            needed.add(e["lab"])
    needed.update(om.mapped.values())
    needed.update(c for c, kind in om.columns if not c.startswith("_"))
    unknown = sorted(o for o in needed if o not in rel.orgs)
    C.add("2 every referenced organisation id is in the orgs YAML", not unknown, 0, len(unknown), unknown)
    needed = {a for o in needed if o in rel.orgs for a in rel.org_anc[o]}
    missing = sorted(needed - set(core["orgs"]))
    C.add(
        "2 core.orgs holds every referenced organisation and its ancestors",
        not missing,
        len(needed),
        len(core["orgs"]),
        missing,
        f"{len(set(core['orgs']) - needed)} extra",
    )

    exp_cols = [(c, kind) for c, kind in om.columns]
    got_cols = [(c.get("key"), c.get("kind")) for c in core["org_columns"]]
    C.add("2 org_columns: keys, kinds and order", exp_cols == got_cols, exp_cols, got_cols)
    exp_n = {c: len(om.column_docs[c]) for c, _ in om.columns}
    got_n = {c["key"]: c.get("docs") for c in core["org_columns"]}
    C.compare("2 org_columns document counts", exp_n, got_n, "columns")
    bad = [
        f"{c['key']}: org {c.get('org')!r}"
        for c in core["org_columns"]
        if not c["key"].startswith("_") and c.get("org") != c["key"]
    ]
    C.add("2 org_columns org = key for organisation columns", not bad, 0, len(bad), bad)
    exp_ct = {"mapped": om.mapped, "no_org": sorted(om.no_org)}
    got_ct = {
        "mapped": core["channel_orgs"].get("mapped"),
        "no_org": sorted(core["channel_orgs"].get("no_org") or []),
    }
    C.add(
        "2 core.channel_orgs = export/channel_orgs.yaml",
        exp_ct == got_ct,
        len(om.mapped),
        len(got_ct["mapped"] or {}),
    )
    channels = Counter(c for p in prow.values() for c in (p["channels"] or []))
    unknown = sorted(c for c in channels if c not in om.mapped and c not in om.no_org)
    C.add(
        "2 every channel of the release is in the channel table",
        not unknown,
        0,
        len(unknown),
        [f"{c} ({channels[c]} docs)" for c in unknown],
    )


def check_core_counts(C: Checks, built: Built, prow: dict, om: OrgModel, rel: Release) -> dict:
    exp = Counter()
    nodes = set()
    names = set()
    for doc, p in prow.items():
        models = p["models"] or []
        graded = [m for m in models if m["s"][0] >= 1]
        zero = [m for m in models if not any(m["s"])]
        exp["docs"] += 1
        exp["with_models"] += bool(graded)
        exp["model_rows"] += len(graded)
        exp["zero_rows"] += len(zero)
        exp["docs_with_zero_rows"] += bool(zero)
        nodes.update(m["n"] for m in graded)
        exp["with_variants"] += bool(p["variants"])
        exp["variant_rows"] += len(p["variants"] or [])
        exp["extra_rows"] += len(p["extras"] or [])
        exp["with_flags"] += bool(p["flags"])
        exp[
            {"ok": "roles_ok", "empty": "roles_empty", "failed_permanent": "roles_failed"}.get(
                p["status"], f"roles_{p['status']}"
            )
        ] += 1
        exp["with_org"] += bool(om.doc_orgs[doc])
        exp["with_channel_org"] += bool(om.channel_orgs[doc])
        exp["with_affiliation_org"] += bool(om.aff_orgs[doc])
        names.update(p["authors"] or [])
    exp["nodes_with_docs"] = len(nodes)
    exp["authors"] = len(names)
    got = built.core["counts"]
    C.compare("4 core.counts recomputed from the parquet", dict(exp), {k: got.get(k) for k in exp}, "counts")
    no_exp = sorted(set(got) - set(exp))
    C.add("4 core.counts has no count without a recomputation", not no_exp, 0, len(no_exp), no_exp)
    return dict(exp)


def check_doc_roles(C: Checks, built: Built, prow: dict) -> None:
    bad_r, bad_v, dup, inv = [], [], [], []
    for doc, p in prow.items():
        models = p["models"] or []
        graded = [(m["n"], m["s"]) for m in models if m["s"][0] >= 1]
        seen = Counter(n for n, _ in graded)
        dup += [f"{doc} {n}" for n, c in seen.items() if c > 1]
        for kind, rows in (
            ("models", models),
            ("variant_models", p["variants"] or []),
            ("extra_models", p["extras"] or []),
        ):
            for m in rows:
                s = m["s"] if "s" in m else [m["roles"][r] for r in ROLES]
                if any(x > s[0] for x in s[1:]) or any(not 0 <= x <= 4 for x in s):
                    inv.append(f"{doc} {kind} {m.get('n') or m.get('name_as_written')}: {s}")
        exp_triples = {(n, r, s) for n, ss in graded for r, s in nonzero(ss).items()}
        row = built.rows.get(doc)
        if row is None:
            continue
        got_triples = {(n, r, s) for n, rs in row["r"].items() for r, s in rs.items()}
        if exp_triples != got_triples or set(row["r"]) != {n for n, _ in graded}:
            bad_r.append(
                f"{doc}: missing {sorted(exp_triples - got_triples)[:4]} extra {sorted(got_triples - exp_triples)[:4]}"
            )
        exp_v = max_merge((m["n"], m["s"]) for m in p["variants"] or [])
        if exp_v != row["v"]:
            bad_v.append(f"{doc}: {_short(exp_v)} != {_short(row['v'])}")
    C.add("3 release invariant: mentioned >= every role, strengths 0..4", not inv, 0, len(inv), inv)
    C.add(
        "3 no node graded twice in one document",
        not dup,
        0,
        len(dup),
        dup,
        "a duplicate would make the row's node map ambiguous",
    )
    C.add(
        "3 (node, role, strength) per document = models[] with mentioned >= 1",
        not bad_r,
        len(prow),
        f"{len(bad_r)} differ",
        bad_r,
    )
    C.add(
        "3 variant rows max-merged per base = variant_models[]",
        not bad_v,
        len(prow),
        f"{len(bad_v)} differ",
        bad_v,
    )


def check_doc_rows(C: Checks, built: Built, prow: dict, om: OrgModel) -> None:
    bad = defaultdict(list)
    multi = []
    for doc, p in prow.items():
        row = built.rows.get(doc)
        if row is None:
            continue
        authors = p["authors"] or []
        exp = {
            "t": p["title"] if p["title"] is not None else "",
            "an": len(authors),
            "a": authors[:6],
            "d": p["d"],
            "ty": p["doc_type"],
            "dk": p["dk"],
            "ch": p["ch"],
            "oc": om.channel_orgs[doc],
            "oa": om.aff_orgs[doc],
            "fl": flag_mask(p["flags"]),
        }
        for k, v in exp.items():
            if row[k] != v:
                bad[k].append(f"{doc}: {_short(v)} != {_short(row[k])}")
        corgs = om.channel_orgs[doc]
        if set(corgs) - set(row["oc"]):
            multi.append(f"{doc}: channels map to {corgs}, row oc = {row['oc']}")
    fields = ["t", "an", "a", "d", "ty", "dk", "ch", "oc", "oa", "fl"]
    for k in fields:
        C.add(f"5 row field {k} for every document", not bad[k], len(prow), f"{len(bad[k])} differ", bad[k])
    C.add(
        "5 every channel-derived organisation is on the row",
        not multi,
        0,
        len(multi),
        multi,
        "a missing one drops the document from that organisation's column and page",
    )


# ---------------------------------------------------------------- check 4: totals (SQL on the parquet vs the decoded rows)


def totals_sql(rel: Release) -> dict:
    s = "[" + ", ".join(f"m.roles.{r}" for r in ROLES) + "]"
    rel.con.execute(
        f"CREATE TEMP TABLE mr AS SELECT doc_id, m.node_id AS node, {s} AS s "
        "FROM d, unnest(annotations.model_roles.payload.models) AS u(m) WHERE m.roles.mentioned >= 1"
    )
    rel.con.execute(
        f"CREATE TEMP TABLE vr AS SELECT doc_id, m.base_node_id AS node, {s} AS s "
        "FROM d, unnest(annotations.model_roles.payload.variant_models) AS u(m) WHERE m.roles.mentioned >= 1"
    )
    rel.con.execute("CREATE TEMP TABLE mv AS SELECT * FROM mr UNION ALL SELECT * FROM vr")
    q = rel.q
    t: dict = {
        "documents_with_model": q("SELECT count(DISTINCT doc_id) FROM mr")[0][0],
        "model_rows": q("SELECT count(*) FROM mr")[0][0],
        "documents_with_model_or_variant": q("SELECT count(DISTINCT doc_id) FROM mv")[0][0],
    }
    per_role = q(
        "SELECT i, count(DISTINCT doc_id), count(*) FROM mr, range(10) AS r(i) WHERE s[i + 1] >= 1 GROUP BY i"
    )
    t["documents_per_role"] = {ROLES[i]: n for i, n, _ in sorted(per_role)}
    t["rows_per_role"] = {ROLES[i]: n for i, _, n in sorted(per_role)}
    t["documents_per_node"] = dict(q("SELECT node, count(DISTINCT doc_id) FROM mr GROUP BY node"))
    for tab, key in (("mr", "subtree"), ("mv", "subtree_with_variants")):
        t[f"documents_per_node_{key}"] = dict(
            q(
                f"SELECT a.anc, count(DISTINCT x.doc_id) FROM {tab} AS x JOIN anc AS a ON a.node = x.node GROUP BY a.anc"
            )
        )
        t[f"documents_per_node_role_{key}"] = {
            f"{n}|{ROLES[i]}": c
            for n, i, c in q(
                f"SELECT a.anc, r.i, count(DISTINCT x.doc_id) FROM {tab} AS x JOIN anc AS a ON a.node = x.node, "
                "range(10) AS r(i) WHERE x.s[r.i + 1] >= 1 GROUP BY a.anc, r.i"
            )
        }
    return t


def totals_built(rel: Release, built: Built) -> dict:
    t: dict = defaultdict(Counter)
    flat = Counter()
    for row in built.rows.values():
        r, v = row["r"], row["v"]
        flat["documents_with_model"] += bool(r)
        flat["model_rows"] += len(r)
        flat["documents_with_model_or_variant"] += bool(r or v)
        roles_here = {role for rs in r.values() for role in rs}
        for role in roles_here:
            t["documents_per_role"][role] += 1
        for rs in r.values():
            for role in rs:
                t["rows_per_role"][role] += 1
        for n in r:
            t["documents_per_node"][n] += 1
        for key, maps in (("subtree", [r]), ("subtree_with_variants", [r, v])):
            nodes, pairs = set(), set()
            for m in maps:
                for n, rs in m.items():
                    for a in rel.node_anc.get(n, [n]):
                        nodes.add(a)
                        pairs.update(f"{a}|{role}" for role in rs)
            for a in nodes:
                t[f"documents_per_node_{key}"][a] += 1
            for p in pairs:
                t[f"documents_per_node_role_{key}"][p] += 1
    out = dict(flat)
    out.update({k: dict(v) for k, v in t.items()})
    return out


def check_totals(C: Checks, rel: Release, built: Built) -> dict:
    exp, got = totals_sql(rel), totals_built(rel, built)
    for k, v in exp.items():
        if isinstance(v, dict):
            C.compare(f"4 {k}", v, got.get(k, {}), "keys")
        else:
            C.add(f"4 {k}", v == got.get(k), v, got.get(k))
    return exp


# ---------------------------------------------------------------- check 6: detail entries


def expected_detail(p: dict, om: OrgModel) -> dict:
    doc = p["doc_id"]
    items = p["aff_items"] or []

    def surface(org: str) -> str | None:
        for it in items:
            for a in it.get("affiliations") or []:
                if org in (a.get("org_ids") or []):
                    return a.get("surface")
        return None

    orgs = [{"org": o, "basis": "channel"} for o in om.channel_orgs[doc]]
    for o in om.aff_orgs[doc]:
        e = {"org": o, "basis": "affiliation"}
        s = surface(o)
        if s is not None:
            e["surface"] = s
        orgs.append(e)
    anchor = p["anchor"] or []
    meta = {
        "id": doc,
        "title": p["title"],
        "authors": p["authors"] or [],
        "published_date": p["published_date"].isoformat() if p["published_date"] else None,
        "published_precision": p["published_precision"],
        "doc_type": p["doc_type"],
        "doc_class_type": p["doc_class_type"],
        "channels": p["channels"],
        "channel": anchor[0]["channel"] if len(anchor) == 1 else None,
        "url": p["canonical_url"],
        "orgs": orgs,
    }
    screen = {"stack": p["stack"], "shallow_review": p["shallow_review"], "reasoning": p["reasoning"]}
    mr = p["mr"] or {}
    md, pl = mr.get("metadata") or {}, mr.get("payload") or {}

    def strengths(roles: dict) -> dict:
        return {r: roles[r] for r in ROLES if roles[r]}

    models = pl.get("models")
    graded = None
    if models is not None:
        graded = []
        for m in models:
            if m["roles"]["mentioned"] < 1:
                continue
            e = {"node_id": m["node_id"]}
            if m.get("matched_node_id") is not None and m["matched_node_id"] != m["node_id"]:
                e["matched_node_id"] = m["matched_node_id"]
            e["roles"] = strengths(m["roles"])
            e["evidence"] = [{"roles": ev["roles"], "quote": ev["quote"]} for ev in m["evidence"]]
            if m.get("note") is not None:
                e["note"] = m["note"]
            graded.append(e)
    variants = pl.get("variant_models")
    extras = pl.get("extra_models")
    roles = {
        "status": md.get("status"),
        "error_class": md.get("error_class"),
        "annotator": md.get("annotator"),
        "provenance": md.get("provenance"),
        "doc_kind": pl.get("doc_kind"),
        "flags": pl.get("flags"),
        "models": graded,
        "zero": None if models is None else [m["node_id"] for m in models if not any(m["roles"].values())],
        "variant_models": None
        if variants is None
        else [
            {
                "base_node_id": v["base_node_id"],
                "names_as_written": v["names_as_written"],
                "quote": v["quote"],
                "roles": strengths(v["roles"]),
            }
            for v in variants
        ],
        "extra_models": None
        if extras is None
        else [
            {"name_as_written": x["name_as_written"], "quote": x["quote"], "roles": strengths(x["roles"])}
            | ({"node_id": x["node_id"]} if x.get("node_id") is not None else {})
            for x in extras
        ],
    }
    mm = p["mm"]
    matches = None
    if mm is not None:
        mpl = mm.get("payload") or {}
        nodes: dict = {}
        hits = mpl.get("matches")
        for h in hits or []:
            ent = nodes.setdefault(h["node_id"], {"strong": {}, "weak": {}})
            counts = ent[h["match_class"]]
            for s in h["surfaces"]:
                counts[s] = counts.get(s, 0) + 1
        nodes = {n: {c: [[s, k] for s, k in e.items()] for c, e in ent.items()} for n, ent in nodes.items()}
        status = mm["metadata"]["status"]
        if hits is None and status != "failed_permanent":
            nodes = None  # FORMAT.md: only a failed record has NULL lists; anything else must stay visible
        # A failed record (NULL lists) is accepted as `nodes: {}`: the status already says there are no hits.
        matches = {"status": status, "nodes": nodes, "ambiguous": mpl.get("ambiguous")}
    return {"meta": meta, "screen": screen, "roles": roles, "matches": matches}


def first_diff(a, b, path: str = "") -> str | None:
    if isinstance(a, dict) and isinstance(b, dict):
        for k in list(a) + [k for k in b if k not in a]:
            if k not in a or k not in b:
                return f"{path}.{k}: {'missing' if k not in b else 'unexpected'} {_short(a.get(k, b.get(k)), 80)}"
            d = first_diff(a[k], b[k], f"{path}.{k}")
            if d:
                return d
        return None
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return f"{path}: {len(a)} items != {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            d = first_diff(x, y, f"{path}[{i}]")
            if d:
                return d
        return None
    if a != b or type(a) is not type(b):
        return f"{path}: {_short(a, 100)} != {_short(b, 100)}"
    return None


DETAIL_SQL = """
SELECT doc_id, title, list_transform(authors, lambda a: a.name) AS authors, published_date, published_precision,
       doc_type, canonical_url, identity.channels AS channels,
       list_filter(identity.members, lambda m: m.source_id = identity.anchor_source_id) AS anchor,
       annotations.doc_class.payload.doc_type AS doc_class_type,
       annotations.affiliation.payload.items AS aff_items,
       annotations.stack_relevance.payload.verdict AS stack,
       annotations.shallow_review_relevance.payload.verdict AS shallow_review,
       annotations.screen.payload.reasoning AS reasoning,
       annotations.model_roles AS mr, annotations.model_name_matches AS mm
FROM d WHERE list_contains(?, doc_id)
"""

# The documented wire keys of a detail entry (check 9 walks every entry against them).
DETAIL_KEYS = {
    "": {"meta", "screen", "roles", "matches"},
    "meta": {
        "id",
        "title",
        "authors",
        "published_date",
        "published_precision",
        "doc_type",
        "doc_class_type",
        "channels",
        "channel",
        "url",
        "orgs",
    },
    "meta.orgs[]": {"org", "basis", "surface"},
    "screen": {"stack", "shallow_review", "reasoning"},
    "roles": {
        "status",
        "error_class",
        "annotator",
        "provenance",
        "doc_kind",
        "flags",
        "models",
        "zero",
        "variant_models",
        "extra_models",
    },
    "roles.models[]": {"node_id", "matched_node_id", "roles", "evidence", "note"},
    "roles.models[].evidence[]": {"roles", "quote"},
    "roles.variant_models[]": {"base_node_id", "names_as_written", "quote", "roles"},
    "roles.extra_models[]": {"name_as_written", "quote", "roles", "node_id"},
    "matches": {"status", "nodes", "ambiguous"},
    "matches.nodes.*": {"strong", "weak"},
}


def detail_key_problems(doc: str, e: dict) -> list[str]:
    out = []

    def want(path: str, obj) -> None:
        if not isinstance(obj, dict):
            out.append(f"{doc} {path or '<entry>'}: not an object")
            return
        extra = set(obj) - DETAIL_KEYS[path]
        if extra:
            out.append(f"{doc} {path or '<entry>'}: undocumented keys {sorted(extra)}")

    want("", e)
    want("meta", e.get("meta"))
    for o in (e.get("meta") or {}).get("orgs") or []:
        want("meta.orgs[]", o)
    want("screen", e.get("screen"))
    r = e.get("roles") or {}
    want("roles", r)
    for m in r.get("models") or []:
        want("roles.models[]", m)
        for ev in m.get("evidence") or []:
            want("roles.models[].evidence[]", ev)
    for name in ("models", "variant_models", "extra_models"):
        for m in r.get(name) or []:
            if name != "models":
                want(f"roles.{name}[]", m)
            bad = set(m.get("roles") or {}) - set(ROLES)
            if bad:
                out.append(f"{doc} roles.{name}[].roles: unknown roles {sorted(bad)}")
    if e.get("matches") is not None:
        want("matches", e["matches"])
        for n in (e["matches"].get("nodes") or {}).values():
            want("matches.nodes.*", n)
    return out


def check_details(
    C: Checks, rel: Release, built: Built, sample: set[str], om: OrgModel
) -> tuple[dict, list[str]]:
    """One pass over every detail bucket: ids and placement for all entries, the documented keys for all
    entries, and a field-by-field comparison for the sampled documents."""
    detail_ids: dict[str, str] = {}
    key_problems: list[str] = []
    diffs: list[str] = []
    width = len(f"{DETAIL_BUCKETS - 1:x}")
    names = [f"{i:0{width}x}" for i in range(DETAIL_BUCKETS)]
    present = {p.stem for p in (built.dir / "doc").glob("*.json")}
    missing = sorted(set(names) - present)
    extra = sorted(present - set(names))
    C.add(
        "1 detail bucket files are exactly 000..fff",
        not missing and not extra,
        DETAIL_BUCKETS,
        len(present),
        [f"missing {b}" for b in missing] + [f"extra {b}" for b in extra],
    )
    compared = 0
    step = 256
    for start in range(0, DETAIL_BUCKETS, step):
        group = {}
        for b in names[start : start + step]:
            if b not in present:
                continue
            for doc, e in load_json(built.dir / "doc" / f"{b}.json").items():
                if doc in detail_ids:
                    diffs.append(f"{doc}: in doc/{detail_ids[doc]}.json and doc/{b}.json")
                detail_ids[doc] = b
                key_problems += detail_key_problems(doc, e)
                if doc in sample:
                    group[doc] = e
        if not group:
            continue
        cur = rel.con.execute(DETAIL_SQL, [sorted(group)])
        cols = [c[0] for c in cur.description]
        for t in cur.fetchall():
            p = dict(zip(cols, t))
            d = first_diff(expected_detail(p, om), group[p["doc_id"]])
            compared += 1
            if d:
                diffs.append(f"{p['doc_id']} {d}")
    C.add(
        "6 detail entries equal the parquet row (sampled documents)",
        not diffs,
        len(sample),
        f"{compared} compared, {len(diffs)} differ",
        diffs,
    )
    return detail_ids, key_problems


# ---------------------------------------------------------------- check 7: authors index


def check_authors(C: Checks, built: Built, prow: dict) -> None:
    exp: dict[str, set] = defaultdict(set)
    for doc, p in prow.items():
        for name in p["authors"] or []:
            exp[name].add(doc)
    width = len(f"{AUTHOR_BUCKETS - 1:x}")
    names = [f"{i:0{width}x}" for i in range(AUTHOR_BUCKETS)]
    present = {p.stem for p in (built.dir / "authors").glob("*.json")}
    C.add(
        "7 author bucket files are exactly 00..7f",
        present == set(names),
        AUTHOR_BUCKETS,
        len(present),
        sorted(present ^ set(names)),
    )
    seen: dict[str, str] = {}
    bad = []
    for b in names:
        if b not in present:
            continue
        for name, ids in load_json(built.dir / "authors" / f"{b}.json").items():
            if bucket(name, AUTHOR_BUCKETS) != b:
                bad.append(f"{name!r} in authors/{b}.json, hashes to {bucket(name, AUTHOR_BUCKETS)}")
            if name in seen:
                bad.append(f"{name!r} in two buckets")
            seen[name] = b
            want = sorted(exp.get(name, ()))
            if ids != want:
                bad.append(f"{name!r}: {_short(want, 80)} != {_short(ids, 80)}")
    missing = sorted(set(exp) - set(seen))
    bad += [f"{name!r}: not indexed ({len(exp[name])} docs)" for name in missing]
    pairs = sum(len(v) for v in exp.values())
    C.add(
        "7 authors index: every (name, doc) pair in its bucket, nothing else, ids sorted",
        not bad,
        f"{len(exp)} names, {pairs} pairs",
        f"{len(seen)} names, {len(bad)} problems",
        bad,
    )


# ---------------------------------------------------------------- check 8: verify.json


def zero_rows_by_node(prow: dict):
    """Per all-zero candidate row: (doc, node, flags naming the node by FORMAT's rule, documented kinds)."""
    for doc, p in prow.items():
        flags = p["flags"] or []
        split = [(f, f.split(":")) for f in flags]
        for m in p["models"] or []:
            if any(m["s"]):
                continue
            naming = [f for f, parts in split if len(parts) > 1 and parts[1] == m["n"]]
            kinds = {flag_kind(f) for f in naming} - {"other"}
            yield doc, m["n"], naming, kinds


def check_verify(C: Checks, rel: Release, built: Built, prow: dict) -> None:
    v = built.verify
    flags = [f for p in prow.values() for f in p["flags"] or []]
    zero = list(zero_rows_by_node(prow))
    status = Counter(p["status"] for p in prow.values())
    exp_totals = {
        "docs": len(prow),
        "roles_ok": status["ok"],
        "roles_empty": status["empty"],
        "roles_failed": status["failed_permanent"],
        "model_rows": sum(1 for p in prow.values() for m in p["models"] or [] if m["s"][0] >= 1),
        "zero_rows": len(zero),
        "docs_with_zero_rows": len({z[0] for z in zero}),
        "docs_with_flags": sum(1 for p in prow.values() if p["flags"]),
        "flags": len(flags),
        # FORMAT.md, Known inconsistencies: "an all-zero candidate row ... carries no flag or several";
        # a flag names a node in its second `:` field.
        "zero_rows_unflagged": sum(1 for z in zero if not z[2]),
        "zero_rows_multi_flagged": sum(1 for z in zero if len(z[2]) > 1),
        "docs_with_irregular_zero_rows": len({z[0] for z in zero if len(z[2]) != 1}),
        "variant_rows": sum(len(p["variants"] or []) for p in prow.values()),
        "extra_rows": sum(len(p["extras"] or []) for p in prow.values()),
    }
    odd = [z for z in zero if len(z[2]) != 1]
    got = f"{len(odd)} rows in {exp_totals['docs_with_irregular_zero_rows']} documents"
    detail = (
        f"{exp_totals['zero_rows_unflagged']} with none, {exp_totals['zero_rows_multi_flagged']} with several"
    )
    name = "8 all-zero rows with no flag or several reproduce FORMAT.md (Known inconsistencies)"
    if rel.meta["release_id"] == "2026-11-22":  # the numbers FORMAT.md states for this release
        C.add(name, got == "384 rows in 213 documents", "384 rows in 213 documents", got, [], detail)
    else:
        C.note(name, f"recomputed {got}: {detail}; compare with that release's FORMAT.md")
    C.compare("8 verify.totals", exp_totals, {k: v["totals"].get(k) for k in exp_totals}, "totals")
    extra = sorted(set(v["totals"]) - set(exp_totals))
    C.add("8 verify.totals has no total without a recomputation", not extra, 0, len(extra), extra)
    kinds = Counter(flag_kind(f) for f in flags)
    C.compare(
        "8 verify.flag_kinds (FORMAT.md prefixes `kind:`)",
        {k: kinds[k] for k in FLAG_KINDS + ["other"]},
        v["flag_kinds"],
        "kinds",
    )
    rows, zrows, by = Counter(), Counter(), defaultdict(Counter)
    for p in prow.values():
        for m in p["models"] or []:
            rows[m["n"]] += 1
    for _, n, _, ks in zero:
        zrows[n] += 1
        for k in ks or {"none"}:
            by[n][k] += 1
    ranked = sorted(zrows, key=lambda n: (-zrows[n], n))
    cut = zrows[ranked[59]] if len(ranked) >= 60 else 0
    exp_rej = {
        n: {"rows": rows[n], "zero_rows": zrows[n], "by_flag": {k: by[n][k] for k in FLAG_KINDS + ["none"]}}
        for n in zrows
    }
    got_rej = {e["node"]: {k: e[k] for k in ("rows", "zero_rows", "by_flag")} for e in v["rejected_nodes"]}
    C.compare("8 verify.rejected_nodes entries", {n: exp_rej.get(n) for n in got_rej}, got_rej, "nodes")
    must = {n for n in ranked[:60] if zrows[n] > cut}
    may = {n for n in zrows if zrows[n] == cut}
    order = [e["node"] for e in v["rejected_nodes"]]
    sel_ok = len(order) == min(60, len(ranked)) and must <= set(order) <= must | may
    sort_ok = all(zrows[a] >= zrows[b] for a, b in itertools.pairwise(order))
    C.add(
        "8 verify.rejected_nodes are the 60 nodes with most all-zero rows, in order",
        sel_ok and sort_ok,
        ranked[:5],
        order[:5],
    )
    C.compare(
        "8 verify.annotators",
        dict(Counter(p["annotator"] for p in prow.values())),
        v["annotators"],
        "annotators",
    )
    C.compare(
        "8 verify.provenance",
        dict(Counter(p["provenance"] for p in prow.values())),
        v["provenance"],
        "values",
    )
    table = rel.meta["quality"]["judge_eval"]["table"]
    C.add(
        "8 verify.quality = release.json quality.judge_eval.table",
        v["quality"] == table,
        f"{len(table)} rows",
        f"{len(v['quality'])} rows",
    )


# ---------------------------------------------------------------- check 9: nothing beyond the wire format


CORE_KEYS = {
    "": {"release", "counts", "shards", "roles", "vocab", "orgs", "org_columns", "channel_orgs"},
    "release": {
        "tag",
        "id",
        "created_at",
        "format_version",
        "documents",
        "dataset_url",
        "taxonomies",
        "annotator",
    },
    "release.taxonomies": {"models", "orgs"},
    "shards": {"docs", "detail", "authors"},
    "roles[]": {"key", "code", "cluster", "rank"},
    "vocab.*": {
        "id",
        "kind",
        "name",
        "level",
        "parent",
        "maker",
        "lab",
        "gloss",
        "released",
        "announced",
        "params_total_m",
    },
    "orgs.*": {"name", "type", "parent", "tags"},
    "org_columns[]": {"key", "label", "kind", "org", "types", "docs", "rule"},
    "channel_orgs": {"mapped", "no_org"},
}
VERIFY_KEYS = {
    "": {"totals", "flag_kinds", "rejected_nodes", "annotators", "provenance", "quality"},
    "rejected_nodes[]": {"node", "rows", "zero_rows", "by_flag"},
    "quality[]": {"judgement", "reference", "n", "precision", "recall", "f1"},
}
CHUNK_KEYS = (
    {"format", "chunk", "chunks", "n", "tables", "cols"},
    {"ch", "dk", "ty", "node", "org"},
    {"id", "t", "a", "an", "d", "ty", "dk", "ch", "oc", "oa", "r", "v", "fl"},
)


def internal_ids(meta: dict) -> list[str]:
    """Build ids, stage digests and internal table ids of release.json, which no built file may carry."""
    out: list[str] = []

    def strings(x) -> None:
        if isinstance(x, str):
            out.append(x)
        elif isinstance(x, dict):
            for v in x.values():
                strings(v)
        elif isinstance(x, list):
            for v in x:
                strings(v)

    strings({k: v for k, v in meta.get("build", {}).items() if k != "status"})
    je = meta.get("quality", {}).get("judge_eval", {})
    strings([je.get("build"), je.get("scored_build"), je.get("store_tables")])
    tvs = meta.get("quality", {}).get("triage_vs_screen", {})
    strings([tvs.get(k) for k in ("build", "documents", "triage_evidence", "triage_question_digest")])
    for st in meta.get("stages", {}).values():
        strings([st.get("selection_digest"), (st.get("target") or {}).get("config")])
        strings([a.get("config") for a in st.get("accepted") or []])
    strings((meta.get("overrides") or {}).get("head"))
    return sorted({s for s in out if len(s) >= 8})


def check_nothing_extra(C: Checks, rel: Release, built: Built, detail_problems: list[str]) -> None:
    bad = []

    def want(path: str, obj, spec: dict, where: str) -> None:
        if not isinstance(obj, dict) or set(obj) - spec[path]:
            bad.append(
                f"{where} {path or '<top>'}: undocumented keys {sorted(set(obj) - spec[path]) if isinstance(obj, dict) else type(obj).__name__}"
            )

    core = built.core
    for path in ("", "release", "release.taxonomies", "shards", "channel_orgs"):
        obj = core
        for part in [p for p in path.split(".") if p]:
            obj = obj.get(part, {})
        want(path, obj, CORE_KEYS, "core.json")
    for x in core["roles"]:
        want("roles[]", x, CORE_KEYS, "core.json")
    for x in core["vocab"].values():
        want("vocab.*", x, CORE_KEYS, "core.json")
    for x in core["orgs"].values():
        want("orgs.*", x, CORE_KEYS, "core.json")
    for x in core["org_columns"]:
        want("org_columns[]", x, CORE_KEYS, "core.json")
    want("", built.verify, VERIFY_KEYS, "verify.json")
    for x in built.verify["rejected_nodes"]:
        want("rejected_nodes[]", x, VERIFY_KEYS, "verify.json")
    for x in built.verify["quality"]:
        want("quality[]", x, VERIFY_KEYS, "verify.json")
    for i, top, tables, cols in built.chunk_keys:
        for name, got, spec in (
            ("top", top, CHUNK_KEYS[0]),
            ("tables", tables, CHUNK_KEYS[1]),
            ("cols", cols, CHUNK_KEYS[2]),
        ):
            if got - spec:
                bad.append(f"docs/{i}.json {name}: undocumented keys {sorted(got - spec)}")
    bad += detail_problems
    C.add("9 every built file holds only documented keys", not bad, 0, len(bad), bad)

    needles = internal_ids(rel.meta)
    hits = []
    for path in sorted(p for p in built.dir.rglob("*") if p.is_file()):
        data = path.read_bytes()
        hits += [f"{path.relative_to(built.dir)}: {n}" for n in needles if n.encode() in data]
    C.add(
        "9 no release.json build id, stage digest or internal table id in any built file",
        not hits,
        f"0 of {len(needles)} ids",
        len(hits),
        hits,
    )


# ---------------------------------------------------------------- check 10: deployment numbers


def check_deployment(C: Checks, built: Built) -> dict:
    files = sorted(p for p in built.dir.rglob("*") if p.is_file())
    size = {str(p.relative_to(built.dir)): p.stat().st_size for p in files}
    largest = max(size.items(), key=lambda kv: kv[1])
    chunks = {k: v for k, v in size.items() if k.startswith("docs/")}
    details = {k: v for k, v in size.items() if k.startswith("doc/")}
    dep = {
        "files": len(size),
        "bytes": sum(size.values()),
        "largest": {"path": largest[0], "bytes": largest[1]},
        "largest_docs_chunk": dict(zip(("path", "bytes"), max(chunks.items(), key=lambda kv: kv[1]))),
        "docs_chunks_bytes": sum(chunks.values()),
        "largest_detail_bucket": dict(zip(("path", "bytes"), max(details.items(), key=lambda kv: kv[1]))),
        "dotfiles": sorted(k for k in size if Path(k).name.startswith(".")),
    }
    C.add("10 no dotfiles in the data directory", not dep["dotfiles"], [], dep["dotfiles"])
    C.add(
        "10 file count within the static assets limit",
        dep["files"] <= FILES_LIMIT,
        f"<= {FILES_LIMIT}",
        dep["files"],
    )
    over = [f"{k}: {v}" for k, v in size.items() if v > FILE_LIMIT]
    C.add("10 every file within 25 MiB", not over, f"<= {FILE_LIMIT}", largest, over)
    over = [f"{k}: {v}" for k, v in chunks.items() if v > CHUNK_BUDGET]
    C.add("10 every docs chunk within 3 MiB", not over, f"<= {CHUNK_BUDGET}", dep["largest_docs_chunk"], over)
    s = built.summary
    mine = {
        "files": dep["files"] - 1 - len(dep["dotfiles"]),
        "bytes": dep["bytes"] - size["export-summary.json"] - sum(size[k] for k in dep["dotfiles"]),
        "largest": dep["largest"],
        "largest_docs_chunk": dep["largest_docs_chunk"],
        "largest_detail_bucket": dep["largest_detail_bucket"],
        "docs_chunks_bytes": dep["docs_chunks_bytes"],
    }
    C.compare(
        "10 export-summary.json matches the files on disk (without itself and dotfiles)",
        mine,
        {k: s.get(k) for k in mine},
        "numbers",
    )
    return dep


# ---------------------------------------------------------------- deliverable 2: expected values for the page check


def doc_type_column(doc_type: str | None) -> str:
    for col, types in DOC_TYPE_COLUMNS.items():
        if doc_type in types:
            return col
    return "other"


def pick_documents(rel: Release, prow: dict, rnd: random.Random) -> list[str]:
    graded = {d for d, p in prow.items() if any(m["s"][0] >= 1 for m in p["models"] or [])}
    special = [
        sorted(d for d in graded if prow[d]["provenance"] == "override"),
        sorted(d for d in graded if prow[d]["variants"]),
        sorted(d for d in graded if prow[d]["extras"]),
        sorted(d for d, p in prow.items() if p["models"] and d not in graded),
    ]
    picked: list[str] = []
    for cands in special:
        cands = [d for d in cands if d not in picked]
        if cands:
            picked.append(rnd.choice(cands))
    rest = sorted(graded - set(picked))
    picked += rnd.sample(rest, 12 - len(picked))
    return picked


def edge_documents(rel: Release, prow: dict, om: OrgModel, rnd: random.Random) -> set[str]:
    """Documents that exercise the unusual branches of a detail entry (at most 10 per kind)."""
    kinds = {
        "several channel organisations": [d for d in prow if len(om.channel_orgs[d]) > 1],
        "channel organisation": [d for d in prow if om.channel_orgs[d]],
        "no title": [d for d, p in prow.items() if p["title"] is None],
        "model_roles not ok": [d for d, p in prow.items() if p["status"] not in ("ok", "empty")],
        "not pipeline": [d for d, p in prow.items() if p["provenance"] != "pipeline"],
        "year only": [d for d, p in prow.items() if p["published_precision"] == "year_inferred"],
        "undated": [d for d, p in prow.items() if p["published_precision"] == "unknown"],
        "malformed flag": [
            d for d, p in prow.items() if any(flag_kind(f) == "other" for f in p["flags"] or [])
        ],
        "no authors": [d for d, p in prow.items() if not p["authors"]],
        "refined node": [d for d, p in prow.items() if any(m["mt"] != m["n"] for m in p["models"] or [])],
        "matcher not ok": [d for d, p in prow.items() if p["mm_status"] != "ok"],
        "variant with zero roles": [
            d for d, p in prow.items() if any(not any(v["s"]) for v in p["variants"] or [])
        ],
        "extra with node": [d for d, p in prow.items() if any(x.get("node_id") for x in p["extras"] or [])],
    }
    out = set()
    for cands in kinds.values():
        cands = sorted(cands)
        out.update(rnd.sample(cands, min(10, len(cands))))
    return out


def build_pages(
    rel: Release, prow: dict, om: OrgModel, totals: dict, rnd: random.Random, doc_ids: list[str]
) -> dict:
    sub0 = totals["documents_per_node_subtree"]
    role0 = totals["documents_per_node_role_subtree"]
    # Counting rule of every aggregate: catalogue rows only (models[] at mentioned >= 1, subtree by the
    # YAML parent chain); variant_models are not counted. `vtouched` is kept for the derivative line only.
    touched: dict[str, set] = {}
    vtouched: dict[str, set] = {}
    for d, p in prow.items():
        g = {a for m in p["models"] or [] if m["s"][0] >= 1 for a in rel.node_anc[m["n"]]}
        v = {a for m in p["variants"] or [] if any(m["s"]) for a in rel.node_anc[m["n"]]}
        if g:
            touched[d] = g
        if v:
            vtouched[d] = v

    def docs_for(node: str, among=None) -> int:
        return sum(1 for d, g in touched.items() if node in g and (among is None or d in among))

    def further_derivatives(node: str) -> int:
        return sum(1 for d, v in vtouched.items() if node in v and node not in touched.get(d, ()))

    with_docs = sorted(n for n in rel.nodes if sub0.get(n))
    roots = [n for n in with_docs if not rel.nodes[n].get("parent")]
    leaves = [n for n in with_docs if not rel.node_children.get(n)]
    mids = [n for n in with_docs if n not in roots and n not in leaves]
    matrix_roles = []
    for group, label in ((roots, "root"), (mids, "mid"), (leaves, "leaf")):
        for n in rnd.sample(group, min(10, len(group))):
            role = rnd.choice(ROLES)
            matrix_roles.append(
                {
                    "node_id": n,
                    "level": label,
                    "role": role,
                    "documents": role0.get(f"{n}|{role}", 0),
                    "row_total": sub0.get(n, 0),
                }
            )
    by_type = defaultdict(set)
    for d, p in prow.items():
        by_type[doc_type_column(p["doc_type"])].add(d)
    type_cols = list(DOC_TYPE_COLUMNS) + ["other"]

    def pairs(cols: list[str], members: dict[str, set]) -> list[dict]:
        """12 (node, column) cells: 9 drawn until the cell is non-empty, 3 drawn freely (empty cells count too)."""
        out: list[dict] = []
        tries = 0
        while len(out) < 12 and tries < 5000:
            tries += 1
            n, col = rnd.choice(with_docs), rnd.choice(cols)
            if any(c["node_id"] == n and c["column"] == col for c in out):
                continue
            k = docs_for(n, members[col])
            if len(out) < 9 and not k:
                continue
            out.append({"node_id": n, "column": col, "documents": k})
        return out

    matrix_doc_types = pairs(type_cols, by_type)
    col_keys = [c for c, _ in om.columns]
    matrix_orgs = pairs(col_keys, om.column_docs)
    columns = [
        {
            "key": c,
            "kind": kind,
            "label": rel.orgs[c]["name"]
            if c in rel.orgs
            else {
                "_companies": "Other companies",
                "_universities": "Universities",
                "_other": "Other organisations",
                "_none": "No organisation recorded",
            }[c],
            "documents": len(om.column_docs[c]),
        }
        for c, kind in om.columns
    ]

    cur = rel.con.execute(DETAIL_SQL, [doc_ids])
    cols = [c[0] for c in cur.description]
    details = {t[0]: expected_detail(dict(zip(cols, t)), om) for t in cur.fetchall()}
    documents = []
    for d in doc_ids:
        r = details[d]["roles"]
        documents.append(
            {
                "doc_id": d,
                "title": prow[d]["title"],
                "authors": len(prow[d]["authors"] or []),
                "provenance": r["provenance"],
                "annotator": r["annotator"],
                "rows": [
                    {
                        "node_id": m["node_id"],
                        "roles": m["roles"],
                        "quotes": [e["quote"] for e in m["evidence"]],
                    }
                    for m in r["models"] or []
                ],
                "zero": r["zero"],
                "variant_bases": list(dict.fromkeys(v["base_node_id"] for v in r["variant_models"] or [])),
                "extra_models": [x["name_as_written"] for x in r["extra_models"] or []],
            }
        )

    def is_leaf(n: str) -> bool:
        return not rel.node_children.get(n)

    mid_cands = [
        n
        for n in mids
        if rel.nodes[n].get("parent") and sub0.get(n, 0) >= 20 and n not in ("gpt", "claude", "llama")
    ]
    leaf_cands = [n for n in leaves if sub0.get(n, 0) >= 20]
    model_ids = ["gpt", "claude", "llama", rnd.choice(mid_cands)] + rnd.sample(leaf_cands, 2)
    model_ids += [n for n in ("llama-3.1-8b", "qwen2.5-7b") if n in rel.nodes and n not in model_ids]
    models = [
        {
            "node_id": n,
            "level": "leaf" if is_leaf(n) else ("root" if not rel.nodes[n].get("parent") else "mid"),
            "documents": sub0.get(n, 0),
            "documents_direct": totals["documents_per_node"].get(n, 0),
            "per_role": {role: role0.get(f"{n}|{role}", 0) for role in ROLES},
            "further_derivative_docs": further_derivatives(n),
        }
        for n in model_ids
    ]

    def org_counts(o: str) -> dict:
        own, sub = defaultdict(set), defaultdict(set)
        for d in prow:
            for basis, orgs in (("channel", om.channel_orgs[d]), ("affiliation", om.aff_orgs[d])):
                for x in orgs:
                    if x == o:
                        own[basis].add(d)
                    if o in rel.org_anc[x]:
                        sub[basis].add(d)
        docs = sub["channel"] | sub["affiliation"]
        per_node = Counter(
            n for d in docs for n in {m["n"] for m in prow[d]["models"] or [] if m["s"][0] >= 1}
        )
        ranked = sorted(per_node, key=lambda n: (-per_node[n], rel.nodes[n]["name"], n))
        return {
            "org": o,
            "name": rel.orgs[o]["name"],
            "models_listed": len(per_node),
            "top_models": [
                {"node_id": n, "name": rel.nodes[n]["name"], "documents": per_node[n]} for n in ranked[:10]
            ],
            "documents_own": len(own["channel"] | own["affiliation"]),
            "documents_with_sub_units": len(sub["channel"] | sub["affiliation"]),
            "by_basis_own": {b: len(own[b]) for b in ("channel", "affiliation")},
            "by_basis_with_sub_units": {b: len(sub[b]) for b in ("channel", "affiliation")},
        }

    with_org_docs = {o for orgs in om.doc_orgs.values() for o in orgs}
    unis = sorted(o for o in with_org_docs if rel.orgs[o].get("type") == "university")
    safety = sorted(o for o in with_org_docs if "ai-safety-org" in (rel.orgs[o].get("tags") or []))
    orgs = [org_counts(o) for o in ("openai", "deepmind", rnd.choice(unis), rnd.choice(safety))]
    return {
        "release": rel.meta["release_id"],
        "counting_rule": "a document counts for a node when models[] gives the node or a node below it a role at "
        "strength >= 1 (mentioned >= 1); variant_models (named derivatives) are not counted",
        "totals": {
            "release_id": rel.meta["release_id"],
            "release_tag": f"release-{rel.meta['release_id']}",
            "documents": len(prow),
            "documents_with_model": totals["documents_with_model"],
            "docs_with_model": totals["documents_with_model"],
            "taxonomies": {"models": rel.models_version, "orgs": rel.orgs_version},
        },
        "org_columns": columns,
        "matrix_roles": matrix_roles,
        "matrix_doc_types": matrix_doc_types,
        "matrix_orgs": matrix_orgs,
        "documents": documents,
        "models": models,
        "orgs": orgs,
    }


# ---------------------------------------------------------------- techniques view (checks T1-T7)

# The twelve technique roles in the release's order (FORMAT.md, `safety_techniques.payload.techniques[].roles`).
TECH_ROLES = [
    "mentioned",
    "cited_work",
    "discussed",
    "used",
    "evaluated",
    "modified",
    "introduced",
    "analyzed",
    "attested_use",
    "suspected_use",
    "considered",
    "critiqued",
]
USED = TECH_ROLES.index("used")
TDOC_BUCKETS = 1024
LEVELS = ["kind", "family", "group", "technique"]
# "Any role": the row exists (mentioned >= 1, flagged rows counted); "used in own work": used >= 2 and the row is
# not flagged quote_unverified.
RULES = {"any": lambda s, u: s[0] >= 1, "used": lambda s, u: s[USED] >= 2 and not u}


class UniqueKeyLoader(yaml.SafeLoader):
    """PyYAML keeps the last of two equal mapping keys; a technique assigned twice must not hide that way."""


def _unique_mapping(loader: yaml.SafeLoader, node: yaml.MappingNode, deep: bool = False) -> dict:
    seen = set()
    for k, _ in node.value:
        key = loader.construct_object(k, deep=deep)
        if key in seen:
            raise yaml.constructor.ConstructorError(None, None, f"duplicate key {key!r}", k.start_mark)
        seen.add(key)
    return loader.construct_mapping(node, deep=True)


UniqueKeyLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _unique_mapping)


def unpack12(packed: int) -> tuple[int, ...]:
    out = [0] * len(TECH_ROLES)
    i = 0
    while packed:
        packed, s = divmod(packed, 10)
        if s > 4 or i >= len(TECH_ROLES):
            raise ValueError(f"bad packed technique strengths digit {s} at {i}")
        out[i] = s
        i += 1
    return tuple(out)


class Tech:
    """The techniques taxonomy (newest in release.json), the display grouping file and the parquet's rows."""

    def __init__(self, rel: Release, groups_path: Path) -> None:
        import hashlib

        entry = rel.newest["techniques"]
        raw = (rel.dir / entry["path"]).read_bytes()
        self.listed = entry
        self.sha256 = hashlib.sha256(raw).hexdigest()
        tax = yaml.safe_load(raw)
        self.tax_version = tax["version"]
        self.entries = tax["entries"]
        self.tech = {e["id"]: e for e in self.entries if e.get("node") == "technique"}
        self.gnodes = {e["id"]: e for e in self.entries if e.get("node") == "group"}
        self.groups_path = groups_path
        self.gfile = yaml.load(groups_path.read_bytes(), Loader=UniqueKeyLoader)  # a SafeLoader subclass
        self.families = {f["id"]: f for f in self.gfile.get("families") or []}
        self.groups = {g["id"]: g for g in self.gfile.get("groups") or []}
        self.assign = dict(self.gfile.get("assignments") or {})

    def levels_of(self, t: str) -> dict[str, str]:
        g = self.assign[t]
        f = self.groups[g]["family"]
        return {"technique": t, "group": g, "family": f, "kind": self.families[f]["kind"]}

    def display_order(self) -> list[str]:
        out = []
        for kind in self.gfile["kinds"]:
            for f in (f for f in self.gfile["families"] if f["kind"] == kind):
                for g in (g for g in self.gfile["groups"] if g["family"] == f["id"]):
                    out += [
                        e["id"]
                        for e in self.entries
                        if e.get("node") == "technique" and self.assign.get(e["id"]) == g["id"]
                    ]
        return out

    def rows(self, rel: Release) -> dict[str, dict]:
        s = "[" + ", ".join(f"t.roles.{r}" for r in TECH_ROLES) + "]"
        sql = f"""
        SELECT doc_id, annotations.safety_techniques.metadata.status AS status,
               annotations.safety_techniques.payload.taxonomy_version AS tv,
               list_transform(annotations.safety_techniques.payload.techniques,
                   lambda t: struct_pack(slug := t.slug, s := {s}, u := list_contains(t.flags, 'quote_unverified'))) AS rows,
               len(annotations.safety_techniques.payload.extra_techniques) AS n_extra
        FROM d ORDER BY doc_id
        """
        cur = rel.con.execute(sql)
        cols = [c[0] for c in cur.description]
        return {t[0]: dict(zip(cols, t)) for t in cur.fetchall()}


def check_groups_file(C: Checks, rel: Release, tech: Tech) -> None:
    g = tech.gfile
    meta_for = (g.get("meta") or {}).get("for") or {}
    want = {"taxonomy": "techniques", "version": tech.listed["version"], "sha256": tech.listed["sha256"]}
    C.compare(
        "T1 groups file meta.for = newest techniques taxonomy in release.json", want, meta_for, "fields"
    )
    C.add(
        "T1 techniques taxonomy file hashes to its release.json sha256",
        tech.sha256 == tech.listed["sha256"],
        tech.listed["sha256"],
        tech.sha256,
    )
    bad = []
    kinds = g.get("kinds") or []
    for fam in g.get("families") or []:
        if fam.get("kind") not in kinds:
            bad.append(f"family {fam.get('id')}: kind {fam.get('kind')!r} not one of {kinds}")
    for gid, grp in tech.groups.items():
        fam = tech.families.get(grp.get("family"))
        if fam is None:
            bad.append(f"group {gid}: unknown family {grp.get('family')!r}")
        elif grp.get("kind") != fam.get("kind"):
            bad.append(f"group {gid}: kind {grp.get('kind')} != family kind {fam.get('kind')}")
    members = defaultdict(list)
    for t, gid in tech.assign.items():
        if t in tech.gnodes:
            bad.append(f"{t}: a group node is assigned")
        elif t not in tech.tech:
            bad.append(f"{t}: not a technique of the taxonomy")
        if gid not in tech.groups:
            bad.append(f"{t}: unknown group {gid!r}")
            continue
        members[gid].append(t)
        if t in tech.tech and tech.tech[t].get("kind") != tech.groups[gid].get("kind"):
            bad.append(
                f"{t}: kind {tech.tech[t].get('kind')} in group {gid} of kind {tech.groups[gid].get('kind')}"
            )
    bad += [f"{t}: no group" for t in tech.tech if t not in tech.assign]
    for gid, grp in tech.groups.items():
        if not members[gid]:
            bad.append(f"group {gid}: empty")
        if grp.get("techniques") not in (None, len(members[gid])):
            bad.append(f"group {gid}: says {grp.get('techniques')} techniques, has {len(members[gid])}")
    for name, items in (("family", g.get("families") or []), ("group", g.get("groups") or [])):
        ids = Counter(x.get("id") for x in items)
        bad += [f"{name} id {i} twice" for i, n in ids.items() if n > 1]
    C.add(
        "T1 groups file: a strict partition, kinds consistent, nothing unknown or empty (duplicate keys rejected on load)",
        not bad,
        0,
        len(bad),
        bad,
    )
    sizes = {
        "kinds": len(kinds),
        "families": len(tech.families),
        "groups": len(tech.groups),
        "techniques": len(tech.assign),
    }
    if (g.get("version"), tech.listed["version"]) == ("0.2.0-draft", "1.1.0"):
        C.compare(
            "T1 groups file sizes (3 kinds, 18 families, 34 groups, 234 techniques for this version)",
            {"kinds": 3, "families": 18, "groups": 34, "techniques": 234},
            sizes,
            "sizes",
        )
    else:
        C.note("T1 groups file sizes", json.dumps(sizes))


def check_techniques_json(C: Checks, rel: Release, tech: Tech, tj: dict, built: Built) -> None:
    g = tech.gfile
    meta = g.get("meta") or {}
    exp_top = {
        "format": "techniques-1",
        "release": f"release-{rel.meta['release_id']}",
        "taxonomy": {
            "name": "techniques",
            "version": tech.tax_version,
            "sha256": tech.sha256,
            "techniques": len(tech.tech),
            "group_nodes": len(tech.gnodes),
        },
        "grouping": {
            "file": tech.groups_path.name,
            "schema": g.get("schema"),
            "version": g.get("version"),
            "status": meta.get("status"),
            "updated": meta.get("updated"),
            "description": meta.get("description"),
            "method": meta.get("method"),
            "for": {
                "version": (meta.get("for") or {}).get("version"),
                "sha256": (meta.get("for") or {}).get("sha256"),
            },
        },
        "kinds": g.get("kinds"),
        "families": [
            {k: f.get(k) for k in ("id", "kind", "short", "name", "definition")}
            for f in g.get("families") or []
        ],
        "groups": [
            {k: x.get(k) for k in ("id", "family", "kind", "short", "name", "definition")}
            for x in g.get("groups") or []
        ],
        "techniques": [
            {"id": t, "name": tech.tech[t]["name"], "kind": tech.tech[t].get("kind"), "group": tech.assign[t]}
            for t in tech.display_order()
        ],
        "group_nodes": [
            {"id": e["id"], "name": e.get("name"), "definition": e.get("definition")}
            for e in tech.entries
            if e.get("node") == "group"
        ],
        "roles": TECH_ROLES,
        "shards": {"techs": built.core["shards"]["docs"], "tdoc": TDOC_BUCKETS},
    }
    for k, v in exp_top.items():
        d = first_diff(v, tj.get(k), k)
        C.add(f"T2 techniques.json {k}", d is None, _short(v, 60), "equal" if d is None else d)


def decode_techs(built: Built, tj: dict) -> tuple[dict, list[str]]:
    errs: list[str] = []
    rows: dict[str, list] = {}
    techs = [t["id"] for t in tj["techniques"]]
    k = built.core["shards"]["docs"]
    present = sorted(p.name for p in (built.dir / "techs").glob("*.json"))
    if present != sorted(f"{i}.json" for i in range(k)):
        errs.append(f"techs/ files {present}, expected 0..{k - 1}")
    for i in range(k):
        w = load_json(built.dir / "techs" / f"{i}.json")
        if (w.get("format"), w.get("chunk"), w.get("chunks"), w.get("techniques")) != (
            "techs-1",
            i,
            k,
            len(techs),
        ):
            errs.append(
                f"techs/{i}.json header {w.get('format')}/{w.get('chunk')}/{w.get('chunks')}/{w.get('techniques')}"
            )
        if w.get("ids") != built.chunk_ids[i]:
            errs.append(f"techs/{i}.json ids are not docs/{i}.json's ids in order")
        if not (w.get("n") == len(w.get("ids") or []) == len(w.get("t") or [])):
            errs.append(
                f"techs/{i}.json n {w.get('n')} vs {len(w.get('ids') or [])} ids, {len(w.get('t') or [])} rows"
            )
        for doc, flat in zip(w.get("ids") or [], w.get("t") or []):
            out = []
            if len(flat) % 3:
                errs.append(f"techs/{i}.json {doc}: row list length {len(flat)} not a multiple of 3")
            for j in range(0, len(flat) - 2, 3):
                ti, packed, u = flat[j : j + 3]
                if not (isinstance(ti, int) and 0 <= ti < len(techs)) or u not in (0, 1):
                    errs.append(f"techs/{i}.json {doc}: bad triple {flat[j : j + 3]}")
                    continue
                try:
                    out.append((techs[ti], unpack12(packed), bool(u)))
                except ValueError as e:
                    errs.append(f"techs/{i}.json {doc}: {e}")
            rows[doc] = out
    return rows, errs


def check_techs(
    C: Checks, rel: Release, tech: Tech, tj: dict, built: Built, trow: dict, decoded: dict, errs: list[str]
) -> None:
    C.add("T3 techs chunks decode and align with docs chunks (K, order, ids)", not errs, 0, len(errs), errs)
    unknown, inv, bad = [], [], []
    for doc, p in trow.items():
        for r in p["rows"] or []:
            if r["slug"] not in tech.tech and r["slug"] not in tech.gnodes:
                unknown.append(f"{doc}: {r['slug']}")
            if (
                r["s"][0] < 1
                or any(x > r["s"][0] for x in r["s"][1:])
                or any(not 0 <= x <= 4 for x in r["s"])
            ):
                inv.append(f"{doc} {r['slug']}: {r['s']}")
        exp = sorted(
            (r["slug"], tuple(r["s"]), bool(r["u"])) for r in p["rows"] or [] if r["slug"] in tech.tech
        )
        got = sorted(decoded.get(doc, []))
        if exp != got:
            bad.append(
                f"{doc}: missing {[x for x in exp if x not in got][:3]} extra {[x for x in got if x not in exp][:3]}"
            )
    C.add(
        "T3 every technique slug is a technique or a group node of the taxonomy",
        not unknown,
        0,
        len(unknown),
        unknown,
    )
    C.add(
        "T3 release invariant: 1 <= mentioned >= every technique role, strengths 0..4",
        not inv,
        0,
        len(inv),
        inv,
    )
    C.add(
        "T3 per document (technique, 12 strengths, quote_unverified) = techniques[] rows of a technique",
        not bad,
        len(trow),
        f"{len(bad)} differ",
        bad,
    )
    allrows = [(d, r) for d, p in trow.items() for r in p["rows"] or []]
    trows = [(d, r) for d, r in allrows if r["slug"] in tech.tech]
    exp = {
        "docs": len(trow),
        "status": dict(Counter(p["status"] for p in trow.values())),
        "docs_with_any_row": len({d for d, _ in allrows}),
        "docs_with_technique": len({d for d, r in trows if RULES["any"](r["s"], r["u"])}),
        "docs_with_used": len({d for d, r in trows if RULES["used"](r["s"], r["u"])}),
        "rows_all": len(allrows),
        "technique_rows": len(trows),
        "group_node_rows": len(allrows) - len(trows),
        "quote_unverified_rows": sum(1 for _, r in trows if r["u"]),
        "quote_unverified_rows_all": sum(1 for _, r in allrows if r["u"]),
        "taxonomy_versions": dict(Counter(str(p["tv"]) for p in trow.values())),
    }
    C.compare(
        "T3 techniques.json counts recomputed from the parquet",
        exp,
        {k: tj["counts"].get(k) for k in exp},
        "counts",
    )
    extra = sorted(set(tj["counts"]) - set(exp))
    C.add("T3 techniques.json counts has no count without a recomputation", not extra, 0, len(extra), extra)
    got = Counter()
    for doc, rs in decoded.items():
        got["technique_rows"] += len(rs)
        got["quote_unverified_rows"] += sum(1 for r in rs if r[2])
        got["docs_with_technique"] += bool(rs)
        got["docs_with_used"] += any(RULES["used"](r[1], r[2]) for r in rs)
    C.compare(
        "T3 the same counts folded from the decoded techs chunks",
        {k: exp[k] for k in got},
        dict(got),
        "counts",
    )
    if rel.meta["release_id"] == "2026-11-22":
        # FORMAT.md, "Unverified quotes": "In this release 3,889 of 159,494 technique rows (2.4 %) carry it".
        stated = {"rows": 159494, "quote_unverified": 3889}
        mine = {"rows": exp["rows_all"], "quote_unverified": exp["quote_unverified_rows_all"]}
        C.compare(
            "T3 FORMAT.md's technique row numbers = all techniques[] rows, group-node rows included",
            stated,
            mine,
            "numbers",
        )
    used_all = [(d, r) for d, r in allrows if r["s"][USED] >= 2]
    used_t = [(d, r) for d, r in used_all if r["slug"] in tech.tech]
    used_rule = [(d, r) for d, r in used_t if not r["u"]]
    C.note(
        "T3 rows with used >= 2",
        f"all rows {len(used_all)} in {len({d for d, _ in used_all})} documents; technique rows "
        f"{len(used_t)} in {len({d for d, _ in used_t})} documents; of those not flagged quote_unverified "
        f"(the view's used rule) {len(used_rule)} in {len({d for d, _ in used_rule})} documents",
    )
    n_extra = sum(p["n_extra"] or 0 for p in trow.values())
    C.note(
        "T3 extra_techniques[] (off-taxonomy techniques)",
        f"{n_extra} rows in {sum(1 for p in trow.values() if p['n_extra'])} documents; not in the built files",
    )
    summ = (built.summary.get("techniques") or {}).get("counts")
    C.add(
        "T3 export-summary.json techniques.counts = techniques.json counts",
        summ == tj["counts"],
        "equal",
        "equal" if summ == tj["counts"] else _short(summ),
    )


TDOC_KEYS = {
    "": {
        "status",
        "error_class",
        "annotator",
        "provenance",
        "doc_kind",
        "taxonomy_version",
        "flags",
        "techniques",
    },
    "techniques[]": {"slug", "node", "roles", "quotes", "flags", "note"},
    "quotes[]": {"text", "anchored"},
}
TDETAIL_SQL = "SELECT doc_id, annotations.safety_techniques AS st FROM d WHERE list_contains(?, doc_id)"


def expected_tdoc(st: dict | None, tech: Tech) -> dict | None:
    if st is None:
        return None
    md, pl = st.get("metadata") or {}, st.get("payload") or {}
    rows = pl.get("techniques")
    return {
        "status": md.get("status"),
        "error_class": md.get("error_class"),
        "annotator": md.get("annotator"),
        "provenance": md.get("provenance"),
        "doc_kind": pl.get("doc_kind"),
        "taxonomy_version": pl.get("taxonomy_version"),
        "flags": pl.get("flags"),
        "techniques": None
        if rows is None
        else [
            {
                "slug": t["slug"],
                "node": "technique" if t["slug"] in tech.tech else "group",
                "roles": {r: t["roles"][r] for r in TECH_ROLES if t["roles"][r]},
                "quotes": [{"text": q["text"], "anchored": q["anchored"]} for q in t["quotes"]],
                "flags": t["flags"],
            }
            | ({"note": t["note"]} if t.get("note") is not None else {})
            for t in rows
        ],
    }


def tech_edge_documents(tech: Tech, trow: dict, rnd: random.Random) -> set[str]:
    """Documents for the unusual branches of a tdoc entry (at most 10 per kind)."""
    kinds = {
        "group-node row": [
            d for d, p in trow.items() if any(r["slug"] in tech.gnodes for r in p["rows"] or [])
        ],
        "quote_unverified": [d for d, p in trow.items() if any(r["u"] for r in p["rows"] or [])],
        "not ok": [d for d, p in trow.items() if p["status"] != "ok"],
        "taxonomy 1.1.0": [d for d, p in trow.items() if p["tv"] == "1.1.0"],
        "extra techniques": [d for d, p in trow.items() if p["n_extra"]],
    }
    out = set()
    for cands in kinds.values():
        out.update(rnd.sample(sorted(cands), min(10, len(cands))))
    return out


def check_tdoc(
    C: Checks, rel: Release, tech: Tech, built: Built, trow: dict, sample: set[str]
) -> dict[str, dict]:
    width = len(f"{TDOC_BUCKETS - 1:x}")
    names = [f"{i:0{width}x}" for i in range(TDOC_BUCKETS)]
    present = {p.stem for p in (built.dir / "tdoc").glob("*.json")}
    C.add(
        "T4 tdoc bucket files are exactly 000..3ff",
        present == set(names),
        TDOC_BUCKETS,
        len(present),
        sorted(present ^ set(names)),
    )
    ids: dict[str, str] = {}
    misplaced, keys, diffs = [], [], []
    kept: dict[str, dict] = {}
    compared = 0
    for start in range(0, TDOC_BUCKETS, 128):
        group = {}
        for b in names[start : start + 128]:
            if b not in present:
                continue
            for doc, e in load_json(built.dir / "tdoc" / f"{b}.json").items():
                ids[doc] = b
                if bucket(doc, TDOC_BUCKETS) != b:
                    misplaced.append(f"{doc} in tdoc/{b}.json, hashes to {bucket(doc, TDOC_BUCKETS)}")
                if not isinstance(e, dict) or set(e) - TDOC_KEYS[""]:
                    keys.append(f"{doc}: undocumented keys {sorted(set(e) - TDOC_KEYS[''])}")
                for t in (e or {}).get("techniques") or []:
                    if set(t) - TDOC_KEYS["techniques[]"]:
                        keys.append(
                            f"{doc} techniques[]: undocumented keys {sorted(set(t) - TDOC_KEYS['techniques[]'])}"
                        )
                    if set(t.get("roles") or {}) - set(TECH_ROLES):
                        keys.append(f"{doc} techniques[].roles: unknown roles")
                    for q in t.get("quotes") or []:
                        if set(q) - TDOC_KEYS["quotes[]"]:
                            keys.append(
                                f"{doc} quotes[]: undocumented keys {sorted(set(q) - TDOC_KEYS['quotes[]'])}"
                            )
                if doc in sample:
                    group[doc] = e
        if group:
            for doc, st in rel.q(TDETAIL_SQL, [sorted(group)]):
                d = first_diff(expected_tdoc(st, tech), group[doc])
                compared += 1
                if d:
                    diffs.append(f"{doc} {d}")
                kept[doc] = group[doc]
    diff = sorted(set(trow) ^ set(ids))
    C.add(
        "T4 tdoc ids = parquet ids",
        not diff,
        len(trow),
        len(ids),
        [f"{d}: only in {'parquet' if d in trow else 'tdoc'}" for d in diff],
    )
    C.add("T4 tdoc entries in their FNV-1a bucket", not misplaced, 0, len(misplaced), misplaced)
    C.add("T4 tdoc entries hold only documented keys", not keys, 0, len(keys), keys)
    C.add(
        "T4 tdoc entries equal the parquet row (sampled documents)",
        not diffs,
        len(sample),
        f"{compared} compared, {len(diffs)} differ",
        diffs,
    )
    return kept


def model_columns(
    rel: Release, doc_nodes: dict[str, set], node_name, node_parent, node_makers, org_name
) -> tuple[dict, dict]:
    """The two column sets (12 roots, 10 makers, each plus `_other`) and each document's columns.

    `doc_nodes`: document -> nodes it counts for (models[] at mentioned >= 1 plus variant bases). The tables
    are passed in so that the same fold runs on the release (YAML) and on the built core.json."""

    def chain(n):
        while n is not None:
            yield n
            n = node_parent(n)

    def root(n):
        return list(chain(n))[-1]

    def makers(n):
        for a in chain(n):
            if node_makers(a):
                return list(node_makers(a))
        return []

    roots = {d: {root(n) for n in ns} for d, ns in doc_nodes.items() if ns}
    mk = {d: [makers(n) for n in ns] for d, ns in doc_nodes.items() if ns}
    rc = Counter(r for rs in roots.values() for r in rs)
    mc = Counter(m for ms in mk.values() for m in {x for lst in ms for x in lst})
    top_r = sorted(rc, key=lambda r: (-rc[r], r))[:12]
    top_m = sorted(mc, key=lambda m: (-mc[m], m))[:10]
    fam_cols = {d: {r if r in top_r else "_other" for r in rs} for d, rs in roots.items()}
    mak_cols = {
        d: {m if m in top_m else "_other" for lst in ms for m in (lst or ["_other"])} for d, ms in mk.items()
    }
    sets = {
        "families": [{"key": r, "label": node_name(r), "docs": rc[r]} for r in top_r]
        + [
            {
                "key": "_other",
                "label": "Other models",
                "docs": sum(1 for c in fam_cols.values() if "_other" in c),
            }
        ],
        "makers": [{"key": m, "label": org_name(m), "docs": mc[m]} for m in top_m]
        + [
            {
                "key": "_other",
                "label": "Other makers",
                "docs": sum(1 for c in mak_cols.values() if "_other" in c),
            }
        ],
    }
    return sets, {"families": fam_cols, "makers": mak_cols}


def tech_cells(doc_cols: dict[str, set], doc_rows: dict[str, dict[str, set]]) -> dict:
    """Cells, row totals and column totals: distinct documents, every level from one per-document stamp."""
    cells, rows, cols = Counter(), Counter(), Counter()
    for d, cs in doc_cols.items():
        for c in cs:
            cols[c] += 1
    for d, lv in doc_rows.items():
        cs = doc_cols.get(d, ())
        for level, ids in lv.items():
            for r in ids:
                rows[f"{level}|{r}"] += 1
                for c in cs:
                    cells[f"{level}|{r}|{c}"] += 1
    return {"cells": dict(cells), "rows": dict(rows), "cols": dict(cols)}


def check_tech_matrix(
    C: Checks, rel: Release, tech: Tech, tj: dict, built: Built, prow: dict, trow: dict, decoded: dict
) -> dict:
    # release side: nodes from the parquet, roots and makers from the models YAML, members from the groups file
    # catalogue rows only: variant_models are not counted for the columns
    rel_nodes = {d: {m["n"] for m in p["models"] or [] if m["s"][0] >= 1} for d, p in prow.items()}
    exp_sets, exp_cols = model_columns(
        rel,
        rel_nodes,
        lambda n: rel.nodes[n]["name"],
        lambda n: rel.nodes[n].get("parent"),
        lambda n: expected_node(rel.nodes[n])["maker"],
        lambda o: rel.orgs[o]["name"],
    )
    for name in ("families", "makers"):
        C.add(
            f"T5 model_columns.{name} recomputed from the parquet",
            exp_sets[name] == tj["model_columns"][name],
            _short(exp_sets[name], 120),
            "equal"
            if exp_sets[name] == tj["model_columns"][name]
            else _short(tj["model_columns"][name], 300),
        )
    # built side: nodes from the decoded docs rows, roots and makers from core.json's catalogue
    vocab = built.core["vocab"]
    b_nodes = {d: set(r["r"]) for d, r in built.rows.items()}
    got_sets, got_cols = model_columns(
        rel,
        b_nodes,
        lambda n: vocab[n]["name"],
        lambda n: vocab[n]["parent"],
        lambda n: vocab[n]["maker"],
        lambda o: built.core["orgs"][o]["name"],
    )
    C.add(
        "T5 the same columns folded from docs chunks + core.json",
        got_sets == exp_sets,
        "equal",
        "equal" if got_sets == exp_sets else "differ",
    )

    def rel_rows(rule):
        out = {}
        for d, p in trow.items():
            ts = {
                r["slug"] for r in p["rows"] or [] if r["slug"] in tech.tech and RULES[rule](r["s"], r["u"])
            }
            if ts:
                lv = [tech.levels_of(t) for t in ts]
                out[d] = {level: {x[level] for x in lv} for level in LEVELS}
        return out

    group_of = {t["id"]: t["group"] for t in tj["techniques"]}
    fam_of = {g["id"]: g["family"] for g in tj["groups"]}
    kind_of = {f["id"]: f["kind"] for f in tj["families"]}

    def built_rows(rule):
        out = {}
        for d, rs in decoded.items():
            ts = {t for t, s, u in rs if RULES[rule](s, u)}
            if ts:
                gs = {group_of[t] for t in ts}
                fs = {fam_of[g] for g in gs}
                out[d] = {"technique": ts, "group": gs, "family": fs, "kind": {kind_of[f] for f in fs}}
        return out

    result = {}
    for rule in RULES:
        rr, br = rel_rows(rule), built_rows(rule)
        for colset in ("families", "makers"):
            exp = tech_cells(exp_cols[colset], rr)
            got = tech_cells(got_cols[colset], br)
            result[f"{rule}|{colset}"] = exp
            for part in ("cells", "rows", "cols"):
                C.compare(
                    f"T6 {rule} x {colset}: {part} (parquet vs built-file fold)", exp[part], got[part], part
                )
        # roll-up on the release side: a group/family/kind row counts the union of its techniques' documents
        tech_docs = defaultdict(set)
        for d, lv in rr.items():
            for t in lv["technique"]:
                tech_docs[t].add(d)
        rows = result[f"{rule}|families"]["rows"]
        bad, illus = [], []
        for level in ("group", "family", "kind"):
            members = defaultdict(set)
            for t in tech.assign:
                members[tech.levels_of(t)[level]].add(t)
            for rid, ts in members.items():
                union = set().union(*(tech_docs[t] for t in ts))
                plain = sum(len(tech_docs[t]) for t in ts)
                if rows.get(f"{level}|{rid}", 0) != len(union):
                    bad.append(f"{level} {rid}: {rows.get(f'{level}|{rid}', 0)} != union {len(union)}")
                if level == "group":
                    illus.append((plain - len(union), rid, len(union), plain))
        C.add(
            f"T6 {rule}: group, family and kind totals = size of the union of their techniques' documents",
            not bad,
            "union",
            f"{len(bad)} differ",
            bad,
        )
        top = sorted(illus, reverse=True)[:3]
        C.note(
            f"T6 {rule}: a plain sum would overcount",
            "; ".join(f"{g}: {u} documents, sum of its techniques {s}" for _, g, u, s in top),
        )
    return result, exp_sets


TECHJSON_KEYS = {
    "": {
        "format",
        "release",
        "taxonomy",
        "grouping",
        "kinds",
        "families",
        "groups",
        "techniques",
        "group_nodes",
        "roles",
        "model_columns",
        "counts",
        "shards",
    },
    "model_columns": {"rule", "families", "makers"},
    "column": {"key", "label", "docs"},
}
TECHS_KEYS = {"format", "chunk", "chunks", "n", "techniques", "ids", "t"}


def check_tech_extra(C: Checks, built: Built, tj: dict) -> None:
    bad = []
    if set(tj) - TECHJSON_KEYS[""]:
        bad.append(f"techniques.json: undocumented keys {sorted(set(tj) - TECHJSON_KEYS[''])}")
    if set(tj["model_columns"]) - TECHJSON_KEYS["model_columns"]:
        bad.append(
            f"techniques.json model_columns: undocumented keys {sorted(set(tj['model_columns']) - TECHJSON_KEYS['model_columns'])}"
        )
    for name in ("families", "makers"):
        for c in tj["model_columns"][name]:
            if set(c) - TECHJSON_KEYS["column"]:
                bad.append(
                    f"techniques.json model_columns.{name}: undocumented keys {sorted(set(c) - TECHJSON_KEYS['column'])}"
                )
    for p in sorted((built.dir / "techs").glob("*.json")):
        w = load_json(p)
        if set(w) - TECHS_KEYS:
            bad.append(f"techs/{p.name}: undocumented keys {sorted(set(w) - TECHS_KEYS)}")
    C.add(
        "T7 techniques.json and techs chunks hold only documented keys (tdoc: T4)", not bad, 0, len(bad), bad
    )


def check_tech_deployment(C: Checks, built: Built, deployment: dict) -> dict:
    size = {str(p.relative_to(built.dir)): p.stat().st_size for p in built.dir.rglob("*") if p.is_file()}
    techs = {k: v for k, v in size.items() if k.startswith("techs/")}
    tdoc = {k: v for k, v in size.items() if k.startswith("tdoc/")}
    largest_tdoc = max(tdoc.items(), key=lambda kv: kv[1])
    mine = {
        "files": len(techs) + len(tdoc) + 1,
        "bytes": sum(techs.values()) + sum(tdoc.values()) + size["techniques.json"],
        "techs_chunks_bytes": sum(techs.values()),
        "techniques_json_bytes": size["techniques.json"],
        "largest_tdoc_bucket": {"path": largest_tdoc[0], "bytes": largest_tdoc[1]},
    }
    s = built.summary.get("techniques") or {}
    C.compare(
        "T7 export-summary.json techniques block matches the files on disk",
        mine,
        {k: s.get(k) for k in mine},
        "numbers",
    )
    over = [f"{k}: {v}" for k, v in techs.items() if v > CHUNK_BUDGET]
    C.add("T7 every techs chunk within 3 MiB", not over, f"<= {CHUNK_BUDGET}", max(techs.values()), over)
    deployment["techniques"] = mine | {
        "largest_techs_chunk": dict(zip(("path", "bytes"), max(techs.items(), key=lambda kv: kv[1])))
    }
    return deployment


def build_tech_pages(
    rel: Release, tech: Tech, prow: dict, trow: dict, matrix: dict, cols: dict, rnd: random.Random
) -> dict:
    tj_like_levels = {
        "kind": list(tech.gfile["kinds"]),
        "family": list(tech.families),
        "group": list(tech.groups),
        "technique": tech.display_order(),
    }
    any_rows = matrix["any|families"]["rows"]

    def cell(rule, colset, level, row, col):
        m = matrix[f"{rule}|{colset}"]
        out = {
            "rule": rule,
            "columns": colset,
            "level": level,
            "row": row,
            "col": col,
            "documents": m["cells"].get(f"{level}|{row}|{col}", 0),
            "row_total": m["rows"].get(f"{level}|{row}", 0),
            "col_total": m["cols"].get(col, 0),
        }
        if level == "technique":
            lv = tech.levels_of(row)
            out |= {"group": lv["group"], "family": lv["family"]}
        elif level == "group":
            out |= {"family": tech.groups[row]["family"]}
        return out

    fam_keys = [c["key"] for c in cols["families"]]
    mak_keys = [c["key"] for c in cols["makers"]]
    cells = [cell("any", "families", "group", g, rnd.choice(fam_keys)) for g in tj_like_levels["group"]]
    cells += [
        cell("any", "families", "family", f, rnd.choice(fam_keys))
        for f in rnd.sample(tj_like_levels["family"], 12)
    ]
    cells += [
        cell("any", "families", "kind", k, c)
        for k, c in rnd.sample([(k, c) for k in tj_like_levels["kind"] for c in fam_keys], 6)
    ]
    techs = [t for t in tj_like_levels["technique"] if any_rows.get(f"technique|{t}")]
    empty = [
        (t, c)
        for t in techs
        for c in fam_keys
        if not matrix["any|families"]["cells"].get(f"technique|{t}|{c}")
    ]
    tcells = rnd.sample(empty, 5) + [(t, rnd.choice(fam_keys)) for t in rnd.sample(techs, 15)]
    cells += [cell("any", "families", "technique", t, c) for t, c in tcells]
    for rule, colset, keys in (("used", "families", fam_keys), ("any", "makers", mak_keys)):
        for _ in range(12):
            level = rnd.choice(["kind", "family", "group", "technique"])
            cells.append(cell(rule, colset, level, rnd.choice(tj_like_levels[level]), rnd.choice(keys)))

    def has_model(d):
        p = prow[d]
        return any(m["s"][0] >= 1 for m in p["models"] or []) or any(
            m["s"][0] >= 1 for m in p["variants"] or []
        )

    with_tech = sorted(d for d, p in trow.items() if any(r["slug"] in tech.tech for r in p["rows"] or []))
    special = {
        "group-node row": [d for d in with_tech if any(r["slug"] in tech.gnodes for r in trow[d]["rows"])],
        "quote_unverified row": [d for d in with_tech if any(r["u"] for r in trow[d]["rows"])],
        "no model": [d for d in with_tech if not has_model(d)],
    }
    picked: dict[str, list[str]] = {}
    for why, cands in special.items():
        d = rnd.choice([c for c in cands if c not in picked] or cands)
        picked.setdefault(d, []).append(why)
    for d in rnd.sample([d for d in with_tech if d not in picked], 10 - len(picked)):
        picked[d] = ["random"]
    docs = []
    for doc, st in rel.q(TDETAIL_SQL, [sorted(picked)]):
        e = expected_tdoc(st, tech)
        docs.append(
            {
                "doc_id": doc,
                "title": prow[doc]["title"],
                "has_model": has_model(doc),
                "kinds": picked[doc],
                "rows": [
                    {
                        "slug": r["slug"],
                        "node": r["node"],
                        "group": tech.assign.get(r["slug"]),
                        "roles": r["roles"],
                        "quotes": r["quotes"],
                        "flags": r["flags"],
                    }
                    for r in e["techniques"] or []
                ],
            }
        )
    docs.sort(key=lambda x: x["doc_id"])
    meta = tech.gfile.get("meta") or {}
    return {
        "tech_totals": {
            "documents": len(trow),
            "documents_with_technique_any": len(
                {
                    d
                    for d, p in trow.items()
                    if any(r["slug"] in tech.tech and RULES["any"](r["s"], r["u"]) for r in p["rows"] or [])
                }
            ),
            "documents_with_technique_used": len(
                {
                    d
                    for d, p in trow.items()
                    if any(r["slug"] in tech.tech and RULES["used"](r["s"], r["u"]) for r in p["rows"] or [])
                }
            ),
            "grouping_version": tech.gfile.get("version"),
            "grouping_status": meta.get("status"),
            "taxonomy_version": tech.tax_version,
            "technique_rows": sum(
                1 for p in trow.values() for r in p["rows"] or [] if r["slug"] in tech.tech
            ),
            "group_node_rows": sum(
                1 for p in trow.values() for r in p["rows"] or [] if r["slug"] in tech.gnodes
            ),
        },
        "tech_columns": {
            k: [{"key": c["key"], "label": c["label"], "documents": c["docs"]} for c in v]
            for k, v in cols.items()
        },
        "tech_cells": cells,
        "tech_documents": docs,
    }


# ---------------------------------------------------------------- main


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument(
        "--release-dir",
        type=Path,
        required=True,
        help="a downloaded release (release.json, data/, taxonomies/)",
    )
    ap.add_argument(
        "--data", type=Path, default=Path(__file__).resolve().parent.parent / "app" / "public" / "data"
    )
    ap.add_argument("--report", type=Path, help="write every check and the reconciled totals as JSON")
    ap.add_argument("--pages", type=Path, help="write expected values for the page-level check as JSON")
    ap.add_argument("--seed", type=int, default=20261122)
    ap.add_argument("--sample", type=int, default=300, help="documents with a full detail check (0 = all)")
    ap.add_argument(
        "--technique-groups",
        type=Path,
        default=Path(__file__).resolve().parent / "technique-groups-0.2.0-draft.yaml",
        help="the display grouping of the techniques taxonomy",
    )
    args = ap.parse_args()

    C = Checks()
    rel = Release(args.release_dir)
    built = Built(args.data)
    prow = rel.rows()
    channel_table = yaml.safe_load(
        (Path(__file__).resolve().parent / "channel_orgs.yaml").read_text(encoding="utf-8")
    )
    om = OrgModel(rel, channel_table, prow)

    check_catalogue(C, rel, built, prow, om)
    check_doc_roles(C, built, prow)
    counts = check_core_counts(C, built, prow, om, rel)
    totals = check_totals(C, rel, built)
    check_doc_rows(C, built, prow, om)

    rnd = random.Random(args.seed)
    page_docs = pick_documents(rel, prow, rnd)
    if args.sample <= 0 or args.sample >= len(prow):
        sample = set(prow)
    else:
        sample = (
            set(rnd.sample(sorted(prow), args.sample)) | set(page_docs) | edge_documents(rel, prow, om, rnd)
        )
    detail_ids, detail_problems = check_details(C, rel, built, sample, om)
    check_counts_and_ids(C, rel, built, prow, detail_ids)
    check_authors(C, built, prow)
    check_verify(C, rel, built, prow)
    check_nothing_extra(C, rel, built, detail_problems)
    deployment = check_deployment(C, built)

    tech = Tech(rel, args.technique_groups)
    trow = tech.rows(rel)
    tj = load_json(args.data / "techniques.json")
    check_groups_file(C, rel, tech)
    check_techniques_json(C, rel, tech, tj, built)
    decoded, techs_errors = decode_techs(built, tj)
    check_techs(C, rel, tech, tj, built, trow, decoded, techs_errors)
    tsample = (
        set(trow)
        if args.sample <= 0 or args.sample >= len(trow)
        else sample | tech_edge_documents(tech, trow, rnd)
    )
    check_tdoc(C, rel, tech, built, trow, tsample)
    matrix, tech_cols = check_tech_matrix(C, rel, tech, tj, built, prow, trow, decoded)
    check_tech_extra(C, built, tj)
    deployment = check_tech_deployment(C, built, deployment)

    failed = [r["name"] for r in C.results if r["pass"] is False]
    passed = sum(1 for r in C.results if r["pass"])
    print(f"{'OK' if not failed else 'FAILED'}: {passed} passed, {len(failed)} failed")
    if args.report:
        report = {
            "release": rel.meta["release_id"],
            "data": str(args.data),
            "seed": args.seed,
            "detail_sample": len(sample),
            "ok": not failed,
            "checks": C.results,
            "counts": counts,
            "totals": totals,
            "deployment": deployment,
            "tech_sample": len(tsample),
            "tech_matrix": matrix,
        }
        args.report.write_text(
            json.dumps(report, ensure_ascii=False, indent=1, sort_keys=True, default=str) + "\n",
            encoding="utf-8",
        )
    if args.pages:
        pages = build_pages(rel, prow, om, totals, random.Random(args.seed + 1), page_docs)
        pages |= build_tech_pages(rel, tech, prow, trow, matrix, tech_cols, random.Random(args.seed + 2))
        args.pages.parent.mkdir(parents=True, exist_ok=True)
        args.pages.write_text(json.dumps(pages, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())

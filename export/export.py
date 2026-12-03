#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["pyarrow", "pyyaml", "typer"]
# ///
"""Static export for the dataset explorer: one public dataset release in, the app's JSON files out.

Input is a release of The Safety Stack dataset on Hugging Face (`release.json`, `data/corpus.parquet` and
the newest `models` and `orgs` taxonomies the release lists), either downloaded here (`--release TAG`, into
`export/.cache/<tag>/`) or read from a directory that already holds it (`--release-dir DIR`). Every file is
checked against the sha256 and size `release.json` records before anything is read. The taxonomies can
instead come from a clone of the data repository (`--taxonomies-dir DIR`), with the same checksums required.

Output (default `app/public/data/`, `--fixture` writes the committed fixture to `export/fixture/`):

    core.json              release facts, counts, shard counts, role axis, model catalogue (trimmed),
                           the organisations referenced, matrix organisation columns, channel table
    docs/<k>.json          the whole-corpus working set in K columnar chunks (decoded by app/src/api.ts)
    doc/<bucket>.json      per-document detail, {doc_id: detail}, 4,096 buckets keyed by doc_id
    authors/<bucket>.json  inverted index {author name: [doc_id, ...]}, 128 buckets keyed by the name
    verify.json            aggregates for the spot-check page
    techniques.json        the technique grouping (export/technique-groups-*.yaml, a draft), the
                           techniques with their group, the two model column sets of #/techniques
    techs/<k>.json         technique rows per document, aligned row by row with docs/<k>.json
    tdoc/<bucket>.json     per-document technique rows as released, 1,024 buckets keyed by doc_id
    export-summary.json    counts and sizes of this run (a build record; the app does not load it)

Buckets: FNV-1a 32-bit over the UTF-8 bytes of the key, modulo the bucket count, as lowercase hex padded
to the width of `count - 1` (app/src/shard.ts is the same function). Output is deterministic: sorted keys,
no timestamps other than the release's own, anything whose order matters is a list.

Nothing here reads environment variables, an env file, a database or object storage; the only network
access is the plain HTTPS download of a release.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
import shutil
import sys
import urllib.request
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pyarrow.parquet as pq
import typer
import yaml

HERE = Path(__file__).resolve().parent
DEMO_DIR = HERE.parent
DEFAULT_OUT = DEMO_DIR / "app" / "public" / "data"
FIXTURE_DIR = HERE / "fixture"
CACHE_DIR = HERE / ".cache"
CHANNEL_TABLE = HERE / "channel_orgs.yaml"
TECHNIQUE_GROUPS = HERE / "technique-groups-0.2.0-draft.yaml"

HF_RESOLVE = "https://huggingface.co/datasets/{repo}/resolve/{tag}/{path}"
HF_TREE = "https://huggingface.co/datasets/{repo}/tree/{tag}"
# The repository a `--release TAG` download reads from; a release's own `hf_repo` must agree with it.
HF_REPO = "thesafetystack/the-safety-stack"
USER_AGENT = "the-safety-stack-explorer-export/1"

CORPUS_PATH = "data/corpus.parquet"
DETAIL_BUCKETS = 4096
AUTHOR_BUCKETS = 128
DOCS_CHUNK_LIMIT = 3 * 1024 * 1024  # bytes per docs/<k>.json; K is the smallest count that meets it
DOCS_TOTAL_BUDGET = 15 * 1024 * 1024  # all chunks together; exceeding it is reported, not fatal
FILE_LIMIT = 20 * 1024 * 1024  # no output file may be larger (the static host allows 25 MiB)
AUTHORS_IN_ROW = 6  # the compact row keeps the first N byline names; the detail keeps all
REJECTED_NODES = 60  # verify.json lists this many nodes with the most all-zero candidate rows
FIXTURE_DETAIL_BYTES = 40_000  # a fixture document's detail should stay under this, where possible

# --- role axis -------------------------------------------------------------------------------------
# Kept in lockstep with app/src/palette.ts: core.json carries these and app/tests/contracts.test.ts
# checks that palette.ts agrees with the committed fixture. ROLE_NAMES is the release's own field order
# of the `roles` struct, and it is also the digit order of the packed strengths in docs/<k>.json.

ROLE_NAMES: tuple[str, ...] = (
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
)

ROLE_CODE: dict[str, str] = {
    "mentioned": "mn",
    "cited_work": "cw",
    "discussed": "ds",
    "usage_experience": "ux",
    "built_on": "bo",
    "instrument": "it",
    "modified": "md",
    "evaluated_behavioral": "ev",
    "analyzed_internals": "ai",
    "introduced": "in",
}

ROLE_CLUSTER: dict[str, str] = {
    "mentioned": "reference",
    "cited_work": "reference",
    "discussed": "reference",
    "usage_experience": "use",
    "built_on": "use",
    "instrument": "use",
    "modified": "use",
    "evaluated_behavioral": "study",
    "analyzed_internals": "study",
    "introduced": "origin",
}

# Strongest first; the index is the rank.
ROLE_PRECEDENCE: tuple[str, ...] = (
    "introduced",
    "analyzed_internals",
    "evaluated_behavioral",
    "modified",
    "built_on",
    "instrument",
    "usage_experience",
    "discussed",
    "cited_work",
    "mentioned",
)

# Document-level flags of model_roles are strings `kind:node[:by]`. The row's `fl` is a bit mask of
# the kinds present; anything that does not start with a documented kind counts as `other`.
FLAG_KINDS: tuple[str, ...] = ("subsumed", "bib_only", "matcher_fp", "not_found")
FLAG_BITS: dict[str, int] = {"subsumed": 1, "bib_only": 2, "matcher_fp": 4, "not_found": 8, "other": 16}

# Matrix aggregate columns, by the type of an organisation's top-level organisation.
AGGREGATE_COLUMNS: tuple[tuple[str, str, tuple[str, ...] | None], ...] = (
    ("_companies", "Other companies", ("company",)),
    ("_universities", "Universities", ("university",)),
    ("_other", "Other organisations", None),  # every remaining type
)
NO_ORG_COLUMN = "_none"

CORPUS_COLUMNS = [
    "release_id",
    "doc_id",
    "title",
    "authors",
    "published_date",
    "published_precision",
    "doc_type",
    "canonical_url",
    "identity",
    "annotations.screen",
    "annotations.doc_class",
    "annotations.stack_relevance",
    "annotations.shallow_review_relevance",
    "annotations.affiliation",
    "annotations.affiliation_orgs",
    "annotations.model_roles",
    "annotations.model_name_matches",
    "annotations.safety_techniques",  # read for the #/techniques files only
]


class ExportError(Exception):
    """A condition the export refuses to continue past. Printed without a traceback, exit code 1."""


def warn(message: str) -> None:
    print(f"export: warning: {message}", file=sys.stderr)


# --- buckets ---------------------------------------------------------------------------------------


def fnv1a32(key: str) -> int:
    h = 0x811C9DC5
    for byte in key.encode("utf-8"):
        h ^= byte
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def bucket_of(key: str, count: int) -> str:
    width = len(f"{count - 1:x}")
    return f"{fnv1a32(key) % count:0{width}x}"


def check_bucket_vectors() -> None:
    # The same three vectors are in app/tests/shard.test.ts; a drift on either side breaks lookups.
    for key, expected in (("", 0x811C9DC5), ("a", 0xE40C292C), ("foobar", 0xBF9CF968)):
        if fnv1a32(key) != expected:
            raise ExportError(f"fnv1a32({key!r}) = {fnv1a32(key):08x}, expected {expected:08x}")


def check_flag_rules() -> None:
    # The same cases are in app/tests/contracts.test.ts (`flagKind`, `flagNode`).
    cases = (
        ("subsumed:llama:llama-3.2-11b-vision", "subsumed", "llama"),
        ("bib_only:bert", "bib_only", "bert"),
        ("subsumed", "other", None),
        ("mentioned:gpt", "other", "gpt"),
        ("other:gpt", "other", "gpt"),
        ("not_found:", "not_found", None),
    )
    for flag, kind, node in cases:
        if (flag_kind(flag), flag_node(flag)) != (kind, node):
            raise ExportError(
                f"flag rule: {flag!r} gives {(flag_kind(flag), flag_node(flag))}, expected {(kind, node)}"
            )


# --- release files ---------------------------------------------------------------------------------


@dataclass
class Inputs:
    release: dict[str, Any]
    tag: str
    corpus: Path
    models: Path
    orgs: Path
    models_version: str
    orgs_version: str
    techniques: Path
    techniques_version: str
    techniques_sha256: str


def version_key(version: str) -> tuple[int, ...]:
    try:
        return tuple(int(part) for part in version.split("."))
    except ValueError as e:
        raise ExportError(f"taxonomy version {version!r} is not dotted numbers") from e


def newest_taxonomy(release: dict[str, Any], vocab: str) -> dict[str, Any]:
    listed = (release.get("taxonomies") or {}).get(vocab) or []
    if not listed:
        raise ExportError(f"release.json lists no {vocab!r} taxonomy")
    return max(listed, key=lambda e: version_key(str(e["version"])))


def file_entry(release: dict[str, Any], path: str) -> dict[str, Any]:
    for entry in release.get("files") or []:
        if entry.get("path") == path:
            return entry
    raise ExportError(f"release.json has no files[] entry for {path}")


def digest(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    size = 0
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


def verify_file(path: Path, sha256: str, size: int, label: str) -> None:
    if not path.is_file():
        raise ExportError(f"{label}: file missing ({path.name})")
    got_sha, got_size = digest(path)
    if got_size != size:
        raise ExportError(f"{label}: size {got_size} bytes, release.json says {size}")
    if got_sha != sha256:
        raise ExportError(f"{label}: sha256 {got_sha}, release.json says {sha256}")


def expected_of(release: dict[str, Any], path: str, sha256: str | None = None) -> tuple[str, int]:
    entry = file_entry(release, path)
    if sha256 is not None and sha256 != entry["sha256"]:
        raise ExportError(f"release.json disagrees with itself on the sha256 of {path}")
    return str(entry["sha256"]), int(entry["bytes"])


def http_get(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    print(f"export: downloading {url}", file=sys.stderr)
    try:
        with urllib.request.urlopen(request, timeout=60) as response, part.open("wb") as out:
            shutil.copyfileobj(response, out, length=1 << 20)
    except OSError as e:
        part.unlink(missing_ok=True)
        raise ExportError(f"download failed: {url} ({e})") from e
    part.replace(dest)


def fetch_verified(repo: str, tag: str, cache: Path, path: str, sha256: str, size: int) -> Path:
    """A release file in the cache, downloaded unless an earlier download already verifies."""
    dest = cache / path
    if dest.is_file():
        try:
            verify_file(dest, sha256, size, path)
            return dest
        except ExportError as e:
            warn(f"cached copy rejected, downloading again: {e}")
    http_get(HF_RESOLVE.format(repo=repo, tag=tag, path=path), dest)
    verify_file(dest, sha256, size, path)
    return dest


def resolve_inputs(tag: str | None, release_dir: Path | None, taxonomies_dir: Path | None) -> Inputs:
    if (tag is None) == (release_dir is None):
        raise ExportError("give exactly one of --release TAG or --release-dir DIR")

    if tag is not None:
        if not re.fullmatch(r"[A-Za-z0-9._-]+", tag):
            raise ExportError(f"not a release tag: {tag!r}")
        cache = CACHE_DIR / tag
        release_json = cache / "release.json"
        if not release_json.is_file():
            http_get(HF_RESOLVE.format(repo=HF_REPO, tag=tag, path="release.json"), release_json)
        base = cache
    else:
        assert release_dir is not None
        base = release_dir
        release_json = release_dir / "release.json"
        if not release_json.is_file():
            raise ExportError(f"no release.json in {release_dir}")

    release = json.loads(release_json.read_text(encoding="utf-8"))
    release_tag = f"release-{release['release_id']}"
    if tag is not None and tag != release_tag:
        raise ExportError(f"release.json is release {release['release_id']}, not {tag}")
    repo = str(release.get("hf_repo") or "")
    if repo != HF_REPO:
        raise ExportError(f"release.json names repository {repo!r}, expected {HF_REPO!r}")

    models_t = newest_taxonomy(release, "models")
    orgs_t = newest_taxonomy(release, "orgs")
    techniques_t = newest_taxonomy(release, "techniques")
    wanted = [
        (CORPUS_PATH, *expected_of(release, CORPUS_PATH)),
        (models_t["path"], *expected_of(release, models_t["path"], models_t["sha256"])),
        (orgs_t["path"], *expected_of(release, orgs_t["path"], orgs_t["sha256"])),
        (techniques_t["path"], *expected_of(release, techniques_t["path"], techniques_t["sha256"])),
    ]

    paths: dict[str, Path] = {}
    for path, sha256, size in wanted:
        if tag is not None:
            paths[path] = fetch_verified(repo, tag, base, path, sha256, size)
        elif taxonomies_dir is None or path == CORPUS_PATH:
            local = base / path
            verify_file(local, sha256, size, path)
            paths[path] = local
    if taxonomies_dir is not None:
        # The data repository keeps each vocabulary in its own directory.
        for entry, vocab in ((models_t, "models"), (orgs_t, "orgs"), (techniques_t, "techniques")):
            local = taxonomies_dir / "taxonomies" / vocab / f"{vocab}-{entry['version']}.yaml"
            sha256, size = expected_of(release, entry["path"])
            verify_file(local, sha256, size, f"--taxonomies-dir {vocab}-{entry['version']}.yaml")
            paths[entry["path"]] = local

    return Inputs(
        release=release,
        tag=release_tag,
        corpus=paths[CORPUS_PATH],
        models=paths[models_t["path"]],
        orgs=paths[orgs_t["path"]],
        models_version=str(models_t["version"]),
        orgs_version=str(orgs_t["version"]),
        techniques=paths[techniques_t["path"]],
        techniques_version=str(techniques_t["version"]),
        techniques_sha256=str(techniques_t["sha256"]),
    )


# --- taxonomies ------------------------------------------------------------------------------------

YamlLoader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


def load_yaml(path: Path) -> dict[str, Any]:
    return yaml.load(path.read_text(encoding="utf-8"), Loader=YamlLoader)


def date_string(value: Any) -> str | None:
    """Catalogue dates are strings 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD', kept verbatim: the granularity is
    information. A date the YAML parser turned into a date object is written back the same way."""
    if value is None:
        return None
    if isinstance(value, dt.date):
        return value.isoformat()[:10]
    return str(value)


def ref_ids(value: Any) -> list[str]:
    """`maker` / `lab`: one `{id, name}` reference, a list of them, or absent."""
    if value is None:
        return []
    items = value if isinstance(value, list) else [value]
    return [str(item["id"]) for item in items]


def load_models(path: Path, version: str) -> dict[str, dict[str, Any]]:
    raw = load_yaml(path)
    if str(raw.get("version")) != version:
        raise ExportError(f"{path.name} says version {raw.get('version')}, release.json says {version}")
    nodes: dict[str, dict[str, Any]] = {}
    for entry in raw.get("entries") or []:
        node_id = str(entry["id"])
        if node_id in nodes:
            raise ExportError(f"models taxonomy lists {node_id} twice")
        lifecycle = entry.get("lifecycle") or {}
        params = entry.get("params") or {}
        labs = ref_ids(entry.get("lab"))
        if len(labs) > 1:
            raise ExportError(f"models taxonomy: {node_id} has {len(labs)} labs, the app expects one")
        nodes[node_id] = {
            "id": node_id,
            "kind": str(entry["kind"]),
            "name": str(entry["name"]),
            "level": entry.get("level"),
            "parent": entry.get("parent"),
            "maker": ref_ids(entry.get("maker")),
            "lab": labs[0] if labs else None,
            "gloss": entry.get("gloss"),
            "released": date_string(lifecycle.get("released")),
            "announced": date_string(lifecycle.get("announced")),
            "params_total_m": params.get("total_m"),
        }
    for node in nodes.values():
        if node["parent"] is not None and node["parent"] not in nodes:
            raise ExportError(f"models taxonomy: parent {node['parent']} of {node['id']} is not an entry")
    return nodes


def load_orgs(path: Path, version: str) -> dict[str, dict[str, Any]]:
    raw = load_yaml(path)
    if str(raw.get("version")) != version:
        raise ExportError(f"{path.name} says version {raw.get('version')}, release.json says {version}")
    orgs: dict[str, dict[str, Any]] = {}
    for entry in raw.get("entries") or []:
        org_id = str(entry["id"])
        if org_id in orgs:
            raise ExportError(f"organisation vocabulary lists {org_id} twice")
        orgs[org_id] = {
            "name": str(entry["name"]),
            "type": str(entry["type"]),
            "parent": entry.get("parent"),
            "tags": [str(t) for t in entry.get("tags") or []],
        }
    for org_id, org in orgs.items():
        if org["parent"] is not None and org["parent"] not in orgs:
            raise ExportError(f"organisation vocabulary: parent {org['parent']} of {org_id} is not an entry")
    return orgs


def load_channel_table(orgs: dict[str, dict[str, Any]]) -> tuple[dict[str, str], list[str]]:
    raw = load_yaml(CHANNEL_TABLE)
    mapped = {str(k): str(v) for k, v in (raw.get("mapped") or {}).items()}
    no_org = [str(c) for c in raw.get("no_org") or []]
    both = sorted(set(mapped) & set(no_org))
    if both:
        raise ExportError(f"channel_orgs.yaml lists {both} both as mapped and as no_org")
    missing = sorted({org for org in mapped.values() if org not in orgs})
    if missing:
        raise ExportError(
            f"channel_orgs.yaml maps channels to organisations not in the vocabulary: {missing}"
        )
    return mapped, no_org


def ancestors(orgs: dict[str, dict[str, Any]], org_id: str) -> list[str]:
    """The organisation and its parent chain, nearest first."""
    chain: list[str] = []
    cur: str | None = org_id
    while cur is not None and cur not in chain:
        chain.append(cur)
        cur = orgs[cur]["parent"]
    return chain


# --- corpus ----------------------------------------------------------------------------------------


@dataclass
class Missing:
    nodes: Counter[str]
    orgs: Counter[str]


def nonzero(roles: dict[str, int]) -> dict[str, int]:
    return {role: s for role, s in roles.items() if s > 0}


def checked_roles(roles: Any, where: str) -> dict[str, int]:
    """The 10-strength struct, in ROLE_NAMES order, each an integer 0..4."""
    if not isinstance(roles, dict) or set(roles) != set(ROLE_NAMES):
        raise ExportError(f"{where}: roles struct has fields {sorted(roles or {})}")
    out: dict[str, int] = {}
    for role in ROLE_NAMES:
        s = roles[role]
        if not isinstance(s, int) or not 0 <= s <= 4:
            raise ExportError(f"{where}: {role} strength {s!r} is not 0..4")
        out[role] = s
    return out


def pack(roles: dict[str, int]) -> int:
    """Ten strengths as one integer: the strength of ROLE_NAMES[i] is decimal digit i (units first)."""
    return sum(roles.get(role, 0) * 10**i for i, role in enumerate(ROLE_NAMES))


def flag_kind(flag: str) -> str:
    """A documented kind is a prefix INCLUDING its colon (`subsumed:...`), as the release's FORMAT.md
    counts them; a bare `subsumed`, a role name or any other word is `other`."""
    kind, sep, _ = flag.partition(":")
    return kind if sep and kind in FLAG_KINDS else "other"


def flag_node(flag: str) -> str | None:
    """The node a flag names: its second `:`-separated field, whatever the prefix (FORMAT.md's rule for
    counting all-zero rows with no flag or several)."""
    parts = flag.split(":")
    return parts[1] if len(parts) >= 2 and parts[1] else None


def first_surfaces(affiliation: dict[str, Any] | None) -> dict[str, str]:
    """org id -> the first affiliation string (as written) whose org_ids name it."""
    out: dict[str, str] = {}
    items = ((affiliation or {}).get("payload") or {}).get("items") or []
    for item in items:
        for aff in item.get("affiliations") or []:
            for org in aff.get("org_ids") or []:
                out.setdefault(org, aff["surface"])
    return out


def build_matches(record: dict[str, Any] | None) -> dict[str, Any] | None:
    """Name-matcher hits per node as distinct surfaces with occurrence counts, first-seen order. Lists of
    [surface, count] pairs rather than objects, so the order survives any JSON reader."""
    if record is None:
        return None
    payload = record.get("payload") or {}
    nodes: dict[str, dict[str, Counter[str]]] = {}
    for match in payload.get("matches") or []:
        cls = match["match_class"]
        if cls not in ("strong", "weak"):
            raise ExportError(f"model_name_matches: unknown match_class {cls!r}")
        per = nodes.setdefault(match["node_id"], {"strong": Counter(), "weak": Counter()})
        per[cls].update(match["surfaces"])
    ambiguous = payload.get("ambiguous")
    return {
        "status": record["metadata"]["status"],
        "nodes": {
            node: {cls: [[s, n] for s, n in counts.items()] for cls, counts in per.items()}
            for node, per in nodes.items()
        },
        "ambiguous": None
        if ambiguous is None
        else [
            {"text": a["text"], "candidates": a["candidates"], "match_class": a["match_class"]}
            for a in ambiguous
        ],
    }


def build_doc(
    row: dict[str, Any],
    channel_org: dict[str, str],
    missing: Missing,
    nodes: dict[str, dict[str, Any]],
    orgs: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """One document: the compact row fields, the detail, and the numbers the aggregates need."""
    doc_id = row["doc_id"]
    ann = row["annotations"]
    identity = row["identity"]

    anchor = [m for m in identity["members"] if m["source_id"] == identity["anchor_source_id"]]
    if len(anchor) != 1:
        raise ExportError(f"{doc_id}: {len(anchor)} members match the anchor source id")
    channel = anchor[0]["channel"]
    channels = list(identity["channels"])

    # Own-publication organisations: the anchor channel's first if it is mapped, then those of the other
    # mapped channels in `identity.channels` order, deduplicated. A document collected from two labs'
    # blogs counts for both.
    oc = list(dict.fromkeys(channel_org[c] for c in [channel, *channels] if c in channel_org))

    ao = ann.get("affiliation_orgs")
    ao_payload = (ao or {}).get("payload") or {}
    oa = list(ao_payload.get("org_ids") or [])
    for org in oa:
        if org not in orgs:
            missing.orgs[org] += 1
    surfaces = first_surfaces(ann.get("affiliation"))
    for org in surfaces:
        if org not in orgs:
            missing.orgs[org] += 1

    precision = row["published_precision"]
    date: dt.date | None = row["published_date"]
    if precision == "day" and date is not None:
        d = date.isoformat()
    elif precision == "year_inferred" and date is not None:
        d = f"{date.year:04d}"
    elif precision == "unknown" and date is None:
        d = None
    else:
        raise ExportError(f"{doc_id}: published_precision {precision!r} with date {date!r}")

    authors = [a["name"] for a in row["authors"] or []]

    # --- model roles ---
    mr = ann["model_roles"]
    meta = mr["metadata"]
    payload = mr.get("payload") or {}
    flags = payload.get("flags")
    fl = 0
    for flag in flags or []:
        fl |= FLAG_BITS[flag_kind(flag)]

    def need_node(node_id: str | None) -> None:
        if node_id is not None and node_id not in nodes:
            missing.nodes[node_id] += 1

    r: dict[str, dict[str, int]] = {}
    models_out: list[dict[str, Any]] | None = None
    zero: list[str] | None = None
    if payload.get("models") is not None:
        models_out, zero = [], []
        for i, m in enumerate(payload["models"]):
            node_id = m["node_id"]
            need_node(node_id)
            need_node(m.get("matched_node_id"))
            roles = checked_roles(m["roles"], f"{doc_id} models[{i}]")
            if roles["mentioned"] == 0:
                if any(roles.values()):
                    raise ExportError(f"{doc_id} models[{i}] ({node_id}): a role above 0 with mentioned = 0")
                zero.append(node_id)
                continue
            out: dict[str, Any] = {"node_id": node_id, "roles": nonzero(roles)}
            if m.get("matched_node_id") is not None and m["matched_node_id"] != node_id:
                out["matched_node_id"] = m["matched_node_id"]
            out["evidence"] = [{"roles": list(e["roles"]), "quote": e["quote"]} for e in m["evidence"] or []]
            if m.get("note") is not None:
                out["note"] = m["note"]
            models_out.append(out)
            acc = r.setdefault(node_id, {})
            for role, s in roles.items():
                if s > acc.get(role, 0):
                    acc[role] = s

    v: dict[str, dict[str, int]] = {}
    variants_out: list[dict[str, Any]] | None = None
    if payload.get("variant_models") is not None:
        variants_out = []
        for i, vm in enumerate(payload["variant_models"]):
            base = vm["base_node_id"]
            need_node(base)
            roles = checked_roles(vm["roles"], f"{doc_id} variant_models[{i}]")
            variants_out.append(
                {
                    "base_node_id": base,
                    "names_as_written": list(vm["names_as_written"]),
                    "quote": vm["quote"],
                    "roles": nonzero(roles),
                }
            )
            acc = v.setdefault(base, {})
            for role, s in roles.items():
                if s > acc.get(role, 0):
                    acc[role] = s
    v = {base: nonzero(roles) for base, roles in v.items() if any(roles.values())}

    extras_out: list[dict[str, Any]] | None = None
    if payload.get("extra_models") is not None:
        extras_out = []
        for i, em in enumerate(payload["extra_models"]):
            need_node(em.get("node_id"))
            out = {
                "name_as_written": em["name_as_written"],
                "quote": em["quote"],
                "roles": nonzero(checked_roles(em["roles"], f"{doc_id} extra_models[{i}]")),
            }
            if em.get("node_id") is not None:
                out["node_id"] = em["node_id"]
            extras_out.append(out)

    matches = build_matches(ann.get("model_name_matches"))
    if matches is not None:
        for node_id in matches["nodes"]:
            need_node(node_id)
        for a in matches["ambiguous"] or []:
            for node_id in a["candidates"]:
                need_node(node_id)

    detail_orgs: list[dict[str, Any]] = []
    for org in oc:
        detail_orgs.append({"org": org, "basis": "channel"})
    for org in oa:
        entry = {"org": org, "basis": "affiliation"}
        if org in surfaces:
            entry["surface"] = surfaces[org]
        detail_orgs.append(entry)

    def verdict(kind: str) -> str | None:
        record = ann.get(kind)
        return ((record or {}).get("payload") or {}).get("verdict")

    detail = {
        "meta": {
            "id": doc_id,
            "title": row["title"],
            "authors": authors,
            "published_date": date.isoformat() if date is not None else None,
            "published_precision": precision,
            "doc_type": row["doc_type"],
            "doc_class_type": ((ann.get("doc_class") or {}).get("payload") or {}).get("doc_type"),
            "channels": channels,
            "channel": channel,
            "url": row["canonical_url"],
            "orgs": detail_orgs,
        },
        "screen": {
            "stack": verdict("stack_relevance"),
            "shallow_review": verdict("shallow_review_relevance"),
            "reasoning": ((ann.get("screen") or {}).get("payload") or {}).get("reasoning"),
        },
        "roles": {
            "status": meta["status"],
            "error_class": meta["error_class"],
            "annotator": meta["annotator"],
            "provenance": meta["provenance"],
            "doc_kind": payload.get("doc_kind"),
            "flags": None if flags is None else list(flags),
            "models": models_out,
            "zero": zero,
            "variant_models": variants_out,
            "extra_models": extras_out,
        },
        "matches": matches,
    }

    return {
        "id": doc_id,
        "row": {
            "id": doc_id,
            "t": row["title"] or "",
            "a": authors[:AUTHORS_IN_ROW],
            "an": len(authors),
            "d": d,
            "ty": row["doc_type"],
            "dk": payload.get("doc_kind"),
            "ch": channel,
            "oc": oc,
            "oa": oa,
            "fl": fl,
        },
        # node -> {role: strength}, nonzero only; packed into the chunk's `r` / `v` columns
        "r_full": r,
        "v_full": v,
        "detail": detail,
        "authors": authors,
        "channels": channels,
        "flags": list(flags or []),
        "status": meta["status"],
        "annotator": meta["annotator"],
        "provenance": meta["provenance"],
        "vocab_version": ao_payload.get("vocab_version"),
        "release_id": row["release_id"],
        # the raw safety_techniques record, read by the techniques section below
        "techniques_record": ann.get("safety_techniques"),
    }


def read_corpus(
    inputs: Inputs,
    nodes: dict[str, dict[str, Any]],
    orgs: dict[str, dict[str, Any]],
    channel_org: dict[str, str],
) -> list[dict[str, Any]]:
    expected = int(inputs.release["rows"]["out"])
    pf = pq.ParquetFile(inputs.corpus)
    if pf.metadata.num_rows != expected:
        raise ExportError(
            f"corpus.parquet has {pf.metadata.num_rows} rows, release.json rows.out is {expected}"
        )

    missing = Missing(Counter(), Counter())
    docs: list[dict[str, Any]] = []
    for batch in pf.iter_batches(batch_size=2048, columns=CORPUS_COLUMNS):
        for row in batch.to_pylist():
            docs.append(build_doc(row, channel_org, missing, nodes, orgs))
    if len(docs) != expected:
        raise ExportError(f"read {len(docs)} rows from corpus.parquet, release.json rows.out is {expected}")

    ids = [d["id"] for d in docs]
    if len(set(ids)) != len(ids):
        raise ExportError("corpus.parquet repeats a doc_id")
    wrong_release = {d["release_id"] for d in docs} - {inputs.release["release_id"]}
    if wrong_release:
        raise ExportError(
            f"corpus rows carry release_id {sorted(wrong_release)}, release.json is {inputs.release['release_id']}"
        )
    versions = {d["vocab_version"] for d in docs} - {None}
    if versions - {inputs.orgs_version}:
        raise ExportError(
            f"affiliation_orgs uses organisation vocabulary {sorted(versions)}, not {inputs.orgs_version}"
        )
    if missing.nodes:
        raise ExportError(
            f"{len(missing.nodes)} node ids in the data are not in the models taxonomy: {fmt_missing(missing.nodes)}"
        )
    if missing.orgs:
        raise ExportError(
            f"{len(missing.orgs)} organisation ids in the data are not in the vocabulary: {fmt_missing(missing.orgs)}"
        )

    docs.sort(key=lambda d: d["id"])
    return docs


def fmt_missing(counter: Counter[str]) -> str:
    shown = ", ".join(f"{k} ({n})" for k, n in sorted(counter.items())[:10])
    return shown + (" ..." if len(counter) > 10 else "")


# --- aggregates --------------------------------------------------------------------------------------


def doc_orgs(row: dict[str, Any]) -> list[str]:
    """`oc` first, then `oa`, deduplicated (app/src/rollup.ts `docOrgs`)."""
    out: list[str] = []
    for org in row["oc"] + row["oa"]:
        if org not in out:
            out.append(org)
    return out


def column_specs(orgs: dict[str, dict[str, Any]]) -> tuple[list[str], list[str]]:
    """Column roots from the vocabulary's tags: frontier labs at their top-level organisation, then the
    tagged AI-safety organisations themselves."""
    frontier: list[str] = []
    for org_id in sorted(orgs):
        if "frontier-lab" in orgs[org_id]["tags"]:
            top = ancestors(orgs, org_id)[-1]
            if top not in frontier:
                frontier.append(top)
    safety = [o for o in sorted(orgs) if "ai-safety-org" in orgs[o]["tags"] and o not in frontier]
    return frontier, safety


def column_rule(orgs: dict[str, dict[str, Any]], root: str, tag: str) -> str:
    name = orgs[root]["name"]
    tagged = [o for o in sorted(orgs) if tag in orgs[o]["tags"] and root in ancestors(orgs, o)]
    if tag == "frontier-lab":
        inner = [orgs[o]["name"] for o in tagged if o != root]
        rule = f"Documents with {name} or one of its units among their organisations"
        return rule + (f"; includes {', '.join(inner)}." if inner else ".")
    return f"Documents with {name} or one of its units among their organisations."


def org_columns(docs: list[dict[str, Any]], orgs: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    frontier, safety = column_specs(orgs)
    roots = frontier + safety
    counts: Counter[str] = Counter()
    memo: dict[str, str] = {}

    def column_of(org: str) -> str:
        if org not in memo:
            chain = ancestors(orgs, org)
            hit = next((c for c in chain if c in roots), None)
            if hit is None:
                top_type = orgs[chain[-1]]["type"]
                hit = next(key for key, _, types in AGGREGATE_COLUMNS if types is None or top_type in types)
            memo[org] = hit
        return memo[org]

    for d in docs:
        keys = {column_of(o) for o in doc_orgs(d["row"])} or {NO_ORG_COLUMN}
        counts.update(keys)

    def by_count(keys: list[str]) -> list[str]:
        return sorted(keys, key=lambda k: (-counts[k], orgs[k]["name"], k))

    remaining_types = sorted(
        {o["type"] for o in orgs.values()} - {t for _, _, ts in AGGREGATE_COLUMNS for t in ts or ()}
    )
    columns: list[dict[str, Any]] = []
    for root in by_count(frontier):
        columns.append(
            {
                "key": root,
                "label": orgs[root]["name"],
                "kind": "frontier-lab",
                "org": root,
                "types": None,
                "docs": counts[root],
                "rule": column_rule(orgs, root, "frontier-lab"),
            }
        )
    for root in by_count([s for s in safety if counts[s] > 0]):
        columns.append(
            {
                "key": root,
                "label": orgs[root]["name"],
                "kind": "ai-safety-org",
                "org": root,
                "types": None,
                "docs": counts[root],
                "rule": column_rule(orgs, root, "ai-safety-org"),
            }
        )
    for key, label, types in AGGREGATE_COLUMNS:
        type_list = list(types) if types is not None else remaining_types
        columns.append(
            {
                "key": key,
                "label": label,
                "kind": "aggregate",
                "org": None,
                "types": type_list,
                "docs": counts[key],
                "rule": (
                    "Documents with an organisation outside the columns before, whose top-level organisation "
                    f"is of type {', '.join(type_list)}."
                ),
            }
        )
    columns.append(
        {
            "key": NO_ORG_COLUMN,
            "label": "No organisation recorded",
            "kind": "none",
            "org": None,
            "types": None,
            "docs": counts[NO_ORG_COLUMN],
            "rule": "Documents with no organisation from an own-publication channel or a byline affiliation.",
        }
    )
    return columns


def most_common(counter: Counter[str]) -> str | None:
    if not counter:
        return None
    return min(counter.items(), key=lambda kv: (-kv[1], kv[0]))[0]


def counts_of(docs: list[dict[str, Any]], authors: dict[str, list[str]]) -> dict[str, int]:
    status = Counter(d["status"] for d in docs)
    unknown = set(status) - {"ok", "empty", "failed_permanent"}
    if unknown:
        raise ExportError(f"model_roles status values the export does not know: {sorted(unknown)}")
    return {
        "docs": len(docs),
        "with_models": sum(1 for d in docs if d["r_full"]),
        "model_rows": sum(len(d["detail"]["roles"]["models"] or []) for d in docs),
        "zero_rows": sum(len(d["detail"]["roles"]["zero"] or []) for d in docs),
        "docs_with_zero_rows": sum(1 for d in docs if d["detail"]["roles"]["zero"]),
        "nodes_with_docs": len({n for d in docs for n in d["r_full"]}),
        "with_org": sum(1 for d in docs if doc_orgs(d["row"])),
        "with_channel_org": sum(1 for d in docs if d["row"]["oc"]),
        "with_affiliation_org": sum(1 for d in docs if d["row"]["oa"]),
        "with_variants": sum(1 for d in docs if d["detail"]["roles"]["variant_models"]),
        "variant_rows": sum(len(d["detail"]["roles"]["variant_models"] or []) for d in docs),
        "extra_rows": sum(len(d["detail"]["roles"]["extra_models"] or []) for d in docs),
        "with_flags": sum(1 for d in docs if d["flags"]),
        "roles_ok": status["ok"],
        "roles_empty": status["empty"],
        "roles_failed": status["failed_permanent"],
        "authors": len(authors),
    }


def build_verify(
    docs: list[dict[str, Any]], release: dict[str, Any], counts: dict[str, int]
) -> dict[str, Any]:
    flag_kinds: Counter[str] = Counter({k: 0 for k in FLAG_BITS})
    candidate_rows: Counter[str] = Counter()
    zero_rows: Counter[str] = Counter()
    by_flag: dict[str, Counter[str]] = {}
    unflagged = 0
    multi_flagged = 0
    irregular_docs = 0
    for d in docs:
        # node -> the flags naming it (any prefix), and the documented kinds among them
        naming: Counter[str] = Counter()
        kinds_of: dict[str, set[str]] = {}
        for flag in d["flags"]:
            kind = flag_kind(flag)
            flag_kinds[kind] += 1
            node = flag_node(flag)
            if node is not None:
                naming[node] += 1
                if kind != "other":
                    kinds_of.setdefault(node, set()).add(kind)
        roles = d["detail"]["roles"]
        for m in roles["models"] or []:
            candidate_rows[m["node_id"]] += 1
        irregular = False
        for node in roles["zero"] or []:
            candidate_rows[node] += 1
            zero_rows[node] += 1
            # by documented kind; `none` when no flag of a documented kind names the row
            per = by_flag.setdefault(node, Counter())
            for kind in kinds_of.get(node, set()):
                per[kind] += 1
            if not kinds_of.get(node):
                per["none"] += 1
            # FORMAT.md, Known inconsistencies: an all-zero row should carry exactly one flag (any prefix).
            if naming[node] == 0:
                unflagged += 1
                irregular = True
            elif naming[node] > 1:
                multi_flagged += 1
                irregular = True
        irregular_docs += irregular

    top = sorted(zero_rows, key=lambda n: (-zero_rows[n], n))[:REJECTED_NODES]
    rejected = [
        {
            "node": node,
            "rows": candidate_rows[node],
            "zero_rows": zero_rows[node],
            "by_flag": {k: by_flag[node][k] for k in (*FLAG_KINDS, "none")},
        }
        for node in top
    ]

    quality = []
    for row in release["quality"]["judge_eval"]["table"]:
        entry = {k: row[k] for k in ("judgement", "reference", "n", "precision", "recall", "f1")}
        if not all(isinstance(v, str) for v in entry.values()):
            raise ExportError("release.json quality.judge_eval.table holds a non-string value")
        quality.append(entry)

    return {
        "totals": {
            "docs": counts["docs"],
            "roles_ok": counts["roles_ok"],
            "roles_empty": counts["roles_empty"],
            "roles_failed": counts["roles_failed"],
            "model_rows": counts["model_rows"],
            "zero_rows": counts["zero_rows"],
            "docs_with_zero_rows": counts["docs_with_zero_rows"],
            "docs_with_flags": counts["with_flags"],
            "flags": sum(flag_kinds.values()),
            "zero_rows_unflagged": unflagged,
            "zero_rows_multi_flagged": multi_flagged,
            "docs_with_irregular_zero_rows": irregular_docs,
            "variant_rows": counts["variant_rows"],
            "extra_rows": counts["extra_rows"],
        },
        "flag_kinds": dict(flag_kinds),
        "rejected_nodes": rejected,
        "annotators": dict(Counter(str(d["annotator"]) for d in docs)),
        "provenance": dict(Counter(d["provenance"] for d in docs)),
        "quality": quality,
    }


# --- techniques (the #/techniques view) ----------------------------------------------------------------
# A separate set of files for one view: technique groups against models. Rows are an editorial grouping
# of the release's techniques taxonomy (export/technique-groups-*.yaml, a DRAFT that is not part of the
# taxonomy): kinds > families > groups > techniques, a strict partition, checked here against the
# release's newest techniques taxonomy before the corpus is read. Nothing below changes a file the rest
# of the export writes; removing this section, its call sites and the files it writes removes the view's
# data and nothing else.

# The release's own field order of the technique `roles` struct; the digit order of the packed
# strengths in techs/<k>.json (app/src/techContracts.ts TECH_ROLES is the same list).
TECH_ROLE_NAMES: tuple[str, ...] = (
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
)
TECH_DETAIL_BUCKETS = 1024
TECH_FAMILY_COLUMNS = 12  # catalogue roots with the most documents, then "Other models"
TECH_MAKER_COLUMNS = 10  # makers with the most documents, then "Other makers"
TECH_USED_MIN = 2  # the dataset card's own-use recipe: roles.used >= 2
OTHER_COLUMN = "_other"


@dataclass
class TechTaxonomy:
    version: str
    # id -> {name, kind}, in file order
    techniques: dict[str, dict[str, Any]]
    # id -> {name, definition, children}, in file order
    group_nodes: dict[str, dict[str, Any]]


@dataclass
class TechData:
    taxonomy: TechTaxonomy
    grouping: dict[str, Any]
    nodes: dict[str, dict[str, Any]]
    orgs: dict[str, dict[str, Any]]


def load_technique_taxonomy(path: Path, version: str) -> TechTaxonomy:
    raw = load_yaml(path)
    if str(raw.get("version")) != version:
        raise ExportError(f"{path.name} says version {raw.get('version')}, release.json says {version}")
    techniques: dict[str, dict[str, Any]] = {}
    group_nodes: dict[str, dict[str, Any]] = {}
    for entry in raw.get("entries") or []:
        entry_id = str(entry["id"])
        if entry_id in techniques or entry_id in group_nodes:
            raise ExportError(f"techniques taxonomy lists {entry_id} twice")
        node = entry.get("node")
        if node == "technique":
            techniques[entry_id] = {"name": str(entry["name"]), "kind": str(entry["kind"])}
        elif node == "group":
            group_nodes[entry_id] = {
                "name": str(entry["name"]),
                "definition": entry.get("definition"),
                "children": [str(c) for c in entry.get("children") or []],
            }
        else:
            raise ExportError(
                f"techniques taxonomy: {entry_id} has node {node!r}, expected technique or group"
            )
    if not techniques:
        raise ExportError(f"{path.name} has no technique entries")
    return TechTaxonomy(version=version, techniques=techniques, group_nodes=group_nodes)


class _UniqueKeyLoader(yaml.SafeLoader):
    """A YAML loader that refuses a mapping key given twice. PyYAML keeps the last one silently, which
    would turn a technique listed under two groups into a technique quietly moved to the second."""


def _unique_mapping(loader: yaml.SafeLoader, node: yaml.MappingNode, deep: bool = False) -> dict[Any, Any]:
    seen: dict[Any, int] = {}
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in seen:
            raise ExportError(
                f"key {key!r} appears twice (lines {seen[key]} and {key_node.start_mark.line + 1})"
            )
        seen[key] = key_node.start_mark.line + 1
    return loader.construct_mapping(node, deep=deep)


_UniqueKeyLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _unique_mapping)


def load_technique_groups(path: Path, tax: TechTaxonomy, inputs: Inputs) -> dict[str, Any]:
    """The grouping file, checked: it must be for exactly this release's techniques taxonomy (version and
    sha256), place every technique in exactly one group, and agree with the taxonomy on every kind."""
    if not path.is_file():
        raise ExportError(f"technique grouping file missing: {path.name}")
    try:
        raw = yaml.load(path.read_text(encoding="utf-8"), Loader=_UniqueKeyLoader)
    except ExportError as e:
        raise ExportError(f"{path.name}: {e}") from None
    name = path.name

    def fail(message: str) -> ExportError:
        return ExportError(f"{name}: {message}")

    if raw.get("schema") != "technique-groups-1":
        raise fail(f"schema {raw.get('schema')!r}, expected 'technique-groups-1'")
    meta = raw.get("meta") or {}
    target = meta.get("for") or {}
    if target.get("taxonomy") != "techniques":
        raise fail(f"meta.for.taxonomy is {target.get('taxonomy')!r}, expected 'techniques'")
    if str(target.get("version")) != inputs.techniques_version:
        raise fail(
            f"meta.for.version is {target.get('version')}, the release's techniques taxonomy is "
            f"{inputs.techniques_version}"
        )
    if str(target.get("sha256")) != inputs.techniques_sha256:
        raise fail(
            f"meta.for.sha256 is {target.get('sha256')}, the release's techniques-{inputs.techniques_version}.yaml "
            f"is {inputs.techniques_sha256}"
        )

    kinds = [str(k) for k in raw.get("kinds") or []]
    if not kinds or len(set(kinds)) != len(kinds):
        raise fail(f"kinds must be a non-empty list without repeats, got {kinds}")
    families: dict[str, dict[str, Any]] = {}
    for f in raw.get("families") or []:
        fid = str(f["id"])
        if fid in families:
            raise fail(f"family {fid} is listed twice")
        if f.get("kind") not in kinds:
            raise fail(f"family {fid} has kind {f.get('kind')!r}, not one of {kinds}")
        families[fid] = {k: str(f[k]) for k in ("id", "kind", "short", "name", "definition")}
    groups: dict[str, dict[str, Any]] = {}
    for g in raw.get("groups") or []:
        gid = str(g["id"])
        if gid in groups:
            raise fail(f"group {gid} is listed twice")
        family = families.get(str(g.get("family")))
        if family is None:
            raise fail(f"group {gid} names an unknown family {g.get('family')!r}")
        if g.get("kind") != family["kind"]:
            raise fail(
                f"group {gid} has kind {g.get('kind')!r}, its family {family['id']} is {family['kind']!r}"
            )
        groups[gid] = {
            **{k: str(g[k]) for k in ("id", "family", "kind", "short", "name", "definition")},
            "stated_count": g.get("techniques"),
        }

    assignments = raw.get("assignments") or {}
    if not isinstance(assignments, dict):
        raise fail("assignments must be a mapping technique id -> group id")
    problems: list[str] = []
    members: dict[str, list[str]] = {gid: [] for gid in groups}
    for tid, gid in assignments.items():
        tid, gid = str(tid), str(gid)
        if tid in tax.group_nodes:
            problems.append(f"{tid} is a group node of the taxonomy, not a technique")
        elif tid not in tax.techniques:
            problems.append(f"{tid} is not a technique of the taxonomy")
        elif gid not in groups:
            problems.append(f"{tid} is assigned to an unknown group {gid}")
        elif tax.techniques[tid]["kind"] != groups[gid]["kind"]:
            problems.append(
                f"{tid} has kind {tax.techniques[tid]['kind']}, its group {gid} has kind {groups[gid]['kind']}"
            )
        else:
            members[gid].append(tid)
    unassigned = [t for t in tax.techniques if t not in assignments]
    if unassigned:
        problems.append(
            f"{len(unassigned)} techniques of the taxonomy have no group: {', '.join(unassigned[:10])}"
        )
    for gid, ids in members.items():
        if not ids:
            problems.append(f"group {gid} has no technique")
        elif groups[gid]["stated_count"] is not None and groups[gid]["stated_count"] != len(ids):
            problems.append(
                f"group {gid} says {groups[gid]['stated_count']} techniques, {len(ids)} are assigned to it"
            )
    for fid in families:
        if not any(g["family"] == fid for g in groups.values()):
            problems.append(f"family {fid} has no group")
    if problems:
        shown = "; ".join(problems[:10]) + (f"; ... ({len(problems)} problems)" if len(problems) > 10 else "")
        raise fail(shown)

    # Display order: kinds, then families, then groups as the file lists them, techniques in taxonomy order.
    order = [
        t
        for kind in kinds
        for fid, fam in families.items()
        if fam["kind"] == kind
        for gid, g in groups.items()
        if g["family"] == fid
        for t in tax.techniques
        if t in members[gid]
    ]
    return {
        "file": name,
        "schema": raw["schema"],
        "version": str(raw.get("version")),
        "status": meta.get("status"),
        "updated": None if meta.get("updated") is None else str(meta["updated"]),
        "description": meta.get("description"),
        "method": meta.get("method"),
        "for": {"version": str(target["version"]), "sha256": str(target["sha256"])},
        "kinds": kinds,
        "families": [families[f] for k in kinds for f in families if families[f]["kind"] == k],
        "groups": [
            {k: v for k, v in g.items() if k != "stated_count"}
            for k in kinds
            for fid in families
            if families[fid]["kind"] == k
            for g in groups.values()
            if g["family"] == fid
        ],
        "assignments": {t: str(assignments[t]) for t in tax.techniques},
        "order": order,
    }


def checked_tech_roles(roles: Any, where: str) -> dict[str, int]:
    """The 12-strength struct of a technique row, in TECH_ROLE_NAMES order, each an integer 0..4."""
    if not isinstance(roles, dict) or set(roles) != set(TECH_ROLE_NAMES):
        raise ExportError(f"{where}: technique roles struct has fields {sorted(roles or {})}")
    out: dict[str, int] = {}
    for role in TECH_ROLE_NAMES:
        s = roles[role]
        if not isinstance(s, int) or not 0 <= s <= 4:
            raise ExportError(f"{where}: {role} strength {s!r} is not 0..4")
        out[role] = s
    if out["mentioned"] < 1:
        raise ExportError(f"{where}: a technique row with mentioned = {out['mentioned']}")
    return out


def pack_tech(roles: dict[str, int]) -> int:
    """Twelve strengths as one integer: the strength of TECH_ROLE_NAMES[i] is decimal digit i."""
    return sum(roles.get(role, 0) * 10**i for i, role in enumerate(TECH_ROLE_NAMES))


def read_technique_rows(docs: list[dict[str, Any]], tax: TechTaxonomy, inputs: Inputs) -> None:
    """Parse each document's safety_techniques record into `d["tech"]` (rows, [] when none) and
    `d["tech_detail"]` (what tdoc/<bucket>.json ships), failing on any slug the taxonomy lacks."""
    known_versions = {
        str(e["version"]) for e in (inputs.release.get("taxonomies") or {}).get("techniques") or []
    }
    unknown: Counter[str] = Counter()
    bad_versions: Counter[str] = Counter()
    statuses: Counter[str] = Counter()
    repeated = 0
    for d in docs:
        record = d.pop("techniques_record")
        if record is None:
            raise ExportError(f"{d['id']}: annotations.safety_techniques is NULL")
        meta = record["metadata"]
        statuses[meta["status"]] += 1
        payload = record.get("payload")
        version = None if payload is None else payload.get("taxonomy_version")
        if version is not None and version not in known_versions:
            bad_versions[version] += 1
        rows: list[dict[str, Any]] | None = None
        if payload is not None and payload.get("techniques") is not None:
            rows = []
            seen: set[str] = set()
            for i, t in enumerate(payload["techniques"]):
                slug = str(t["slug"])
                if slug in tax.techniques:
                    node, kind = "technique", tax.techniques[slug]["kind"]
                elif slug in tax.group_nodes:
                    node, kind = "group", None
                else:
                    unknown[slug] += 1
                    continue
                if slug in seen:
                    repeated += 1
                seen.add(slug)
                rows.append(
                    {
                        "slug": slug,
                        "node": node,
                        "kind": kind,
                        "roles": checked_tech_roles(t["roles"], f"{d['id']} techniques[{i}] ({slug})"),
                        "quotes": [{"text": q["text"], "anchored": q["anchored"]} for q in t["quotes"] or []],
                        "flags": list(t["flags"] or []),
                        "note": t.get("note"),
                    }
                )
        d["tech"] = rows or []
        detail_rows = None
        if rows is not None:
            detail_rows = []
            for r in rows:
                out: dict[str, Any] = {
                    "slug": r["slug"],
                    "node": r["node"],
                    "roles": {role: s for role, s in r["roles"].items() if s > 0},
                    "quotes": r["quotes"],
                    "flags": r["flags"],
                }
                if r["note"] is not None:
                    out["note"] = r["note"]
                detail_rows.append(out)
        d["tech_detail"] = {
            "status": meta["status"],
            "error_class": meta["error_class"],
            "annotator": meta["annotator"],
            "provenance": meta["provenance"],
            "doc_kind": None if payload is None else payload.get("doc_kind"),
            "taxonomy_version": version,
            "flags": None if payload is None or payload.get("flags") is None else list(payload["flags"]),
            "techniques": detail_rows,
        }
    if unknown:
        raise ExportError(
            f"{len(unknown)} technique slugs in the data are neither a technique nor a group node of "
            f"techniques {tax.version}: {fmt_missing(unknown)}"
        )
    if bad_versions:
        raise ExportError(
            f"safety_techniques rows name taxonomy versions release.json does not list: {dict(bad_versions)}"
        )
    status_unknown = set(statuses) - {"ok", "empty", "failed_permanent"}
    if status_unknown:
        raise ExportError(
            f"safety_techniques status values the export does not know: {sorted(status_unknown)}"
        )
    if repeated:
        warn(
            f"{repeated} technique rows repeat a slug already listed for the same document (kept as released)"
        )


def effective_makers(nodes: dict[str, dict[str, Any]], node_id: str) -> list[str]:
    """A node's makers, or those of its nearest ancestor that has any; [] when no node on the chain has one."""
    cur: str | None = node_id
    seen: set[str] = set()
    while cur is not None and cur not in seen:
        seen.add(cur)
        if nodes[cur]["maker"]:
            return list(nodes[cur]["maker"])
        cur = nodes[cur]["parent"]
    return []


def catalogue_root(nodes: dict[str, dict[str, Any]], node_id: str) -> str:
    cur = node_id
    seen: set[str] = set()
    while nodes[cur]["parent"] is not None and cur not in seen:
        seen.add(cur)
        cur = nodes[cur]["parent"]
    return cur


MODEL_COLUMNS_RULE = (
    "A document counts for a column when its model annotation gives a model of the column a role at strength 1 "
    "or more (mentioned >= 1). Named derivatives of a model (fine-tunes, size variants) are listed on the "
    "document page and not counted. Model families: a "
    "column is a top-level family of the models catalogue with every model under it; 'Other models' takes a "
    "document with a model under any other top-level family. Makers: a column is a maker (a model's maker, or "
    "that of its nearest ancestor in the catalogue that has one; a joint release counts for each maker); "
    "'Other makers' takes a document with a model whose maker is not among the columns, or that has none. "
    "Columns overlap: a document naming models of two columns counts in both."
)


def technique_model_columns(
    docs: list[dict[str, Any]], nodes: dict[str, dict[str, Any]], orgs: dict[str, dict[str, Any]]
) -> dict[str, Any]:
    roots_of: list[set[str]] = []
    makers_of: list[set[str | None]] = []
    for d in docs:
        # Catalogue rows only (the counting rule of every aggregate): variant rows are not counted.
        graded = set(d["r_full"])
        roots_of.append({catalogue_root(nodes, n) for n in graded})
        makers: set[str | None] = set()
        for n in graded:
            makers.update(effective_makers(nodes, n) or [None])
        makers_of.append(makers)

    root_docs = Counter(r for rs in roots_of for r in rs)
    maker_docs = Counter(m for ms in makers_of for m in ms if m is not None)
    top_roots = sorted(root_docs, key=lambda r: (-root_docs[r], nodes[r]["name"], r))[:TECH_FAMILY_COLUMNS]
    top_makers = sorted(maker_docs, key=lambda m: (-maker_docs[m], orgs[m]["name"], m))[:TECH_MAKER_COLUMNS]
    root_set, maker_set = set(top_roots), set(top_makers)
    other_roots = sum(1 for rs in roots_of if rs - root_set)
    other_makers = sum(1 for ms in makers_of if any(m is None or m not in maker_set for m in ms))
    return {
        "rule": MODEL_COLUMNS_RULE,
        "families": [{"key": r, "label": nodes[r]["name"], "docs": root_docs[r]} for r in top_roots]
        + [{"key": OTHER_COLUMN, "label": "Other models", "docs": other_roots}],
        "makers": [{"key": m, "label": orgs[m]["name"], "docs": maker_docs[m]} for m in top_makers]
        + [{"key": OTHER_COLUMN, "label": "Other makers", "docs": other_makers}],
    }


def technique_files(
    tech: TechData, docs: list[dict[str, Any]], chunks: list[bytes], inputs: Inputs
) -> tuple[dict[str, bytes], dict[str, Any]]:
    """techniques.json, techs/<k>.json (same K and document order as docs/<k>.json, checked by id) and
    tdoc/<bucket>.json, plus the summary block for export-summary.json."""
    grouping, tax = tech.grouping, tech.taxonomy
    order: list[str] = grouping["order"]
    index = {t: i for i, t in enumerate(order)}
    files: dict[str, bytes] = {}

    k_count, n = len(chunks), len(docs)
    bounds = [round(i * n / k_count) for i in range(k_count + 1)]  # split_docs' own bounds
    for k in range(k_count):
        part = docs[bounds[k] : bounds[k + 1]]
        ids = [d["id"] for d in part]
        if ids != json.loads(chunks[k])["cols"]["id"]:
            raise ExportError(f"techs/{k}.json would not line up with docs/{k}.json")
        rows: list[list[int]] = []
        for d in part:
            flat: list[int] = []
            for t in d["tech"]:
                if t["node"] == "technique":
                    flat += [index[t["slug"]], pack_tech(t["roles"]), int("quote_unverified" in t["flags"])]
            rows.append(flat)
        files[f"techs/{k}.json"] = dumps(
            {
                "format": "techs-1",
                "chunk": k,
                "chunks": k_count,
                "n": len(part),
                "techniques": len(order),
                "ids": ids,
                "t": rows,
            }
        )

    buckets: dict[str, dict[str, Any]] = {}
    for d in docs:
        buckets.setdefault(bucket_of(d["id"], TECH_DETAIL_BUCKETS), {})[d["id"]] = d["tech_detail"]
    for bucket, content in sorted(buckets.items()):
        files[f"tdoc/{bucket}.json"] = dumps(content)

    tech_rows = [t for d in docs for t in d["tech"] if t["node"] == "technique"]
    all_rows = [t for d in docs for t in d["tech"]]
    statuses = Counter(d["tech_detail"]["status"] for d in docs)
    counts = {
        "docs": len(docs),
        "status": {s: statuses[s] for s in ("ok", "empty", "failed_permanent")},
        "docs_with_any_row": sum(1 for d in docs if d["tech"]),
        "docs_with_technique": sum(1 for d in docs if any(t["node"] == "technique" for t in d["tech"])),
        # the view's "used in own work" rule: used >= 2 on a row that is not flagged quote_unverified
        "docs_with_used": sum(
            1
            for d in docs
            if any(
                t["node"] == "technique"
                and t["roles"]["used"] >= TECH_USED_MIN
                and "quote_unverified" not in t["flags"]
                for t in d["tech"]
            )
        ),
        "rows_all": len(all_rows),
        "technique_rows": len(tech_rows),
        "group_node_rows": len(all_rows) - len(tech_rows),
        "quote_unverified_rows": sum(1 for t in tech_rows if "quote_unverified" in t["flags"]),
        "quote_unverified_rows_all": sum(1 for t in all_rows if "quote_unverified" in t["flags"]),
        "taxonomy_versions": dict(
            sorted(Counter(str(d["tech_detail"]["taxonomy_version"]) for d in docs).items())
        ),
    }
    techniques_json = {
        "format": "techniques-1",
        "release": inputs.tag,
        "taxonomy": {
            "name": "techniques",
            "version": tax.version,
            "sha256": inputs.techniques_sha256,
            "techniques": len(tax.techniques),
            "group_nodes": len(tax.group_nodes),
        },
        "grouping": {
            k: grouping[k]
            for k in ("file", "schema", "version", "status", "updated", "description", "method", "for")
        },
        "kinds": grouping["kinds"],
        "families": grouping["families"],
        "groups": grouping["groups"],
        "techniques": [
            {
                "id": t,
                "name": tax.techniques[t]["name"],
                "kind": tax.techniques[t]["kind"],
                "group": grouping["assignments"][t],
            }
            for t in order
        ],
        "group_nodes": [
            {"id": g, "name": v["name"], "definition": v["definition"]} for g, v in tax.group_nodes.items()
        ],
        "roles": list(TECH_ROLE_NAMES),
        "model_columns": technique_model_columns(docs, tech.nodes, tech.orgs),
        "counts": counts,
        "shards": {"techs": k_count, "tdoc": TECH_DETAIL_BUCKETS},
    }
    files["techniques.json"] = dumps(techniques_json)

    largest_tdoc = max((p for p in files if p.startswith("tdoc/")), key=lambda p: (len(files[p]), p))
    summary = {
        "taxonomy": tax.version,
        "grouping": grouping["version"],
        "counts": counts,
        "files": len(files),
        "bytes": sum(len(b) for b in files.values()),
        "techs_chunks_bytes": sum(len(b) for p, b in files.items() if p.startswith("techs/")),
        "techniques_json_bytes": len(files["techniques.json"]),
        "largest_tdoc_bucket": {"path": largest_tdoc, "bytes": len(files[largest_tdoc])},
    }
    return files, summary


# --- output ----------------------------------------------------------------------------------------


def dumps(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")


def docs_chunk(rows: list[dict[str, Any]], k: int, count: int) -> bytes:
    """One columnar chunk. Category, node and organisation values are indexes into the chunk's own
    tables; `r` and `v` are flat [node index, packed strengths, ...] lists per document."""
    tables: dict[str, list[str]] = {
        "ch": sorted({r["ch"] for r in rows if r["ch"] is not None}),
        "dk": sorted({r["dk"] for r in rows if r["dk"] is not None}),
        "ty": sorted({r["ty"] for r in rows if r["ty"] is not None}),
        "node": sorted({n for r in rows for n in (*r["r_full"], *r["v_full"])}),
        "org": sorted({o for r in rows for o in r["oc"] + r["oa"]}),
    }
    index = {name: {v: i for i, v in enumerate(values)} for name, values in tables.items()}

    def idx(table: str, value: str | None) -> int | None:
        return None if value is None else index[table][value]

    def packed(roles: dict[str, dict[str, int]]) -> list[int]:
        out: list[int] = []
        for node, rs in roles.items():
            out += [index["node"][node], pack(rs)]
        return out

    cols = {
        "id": [r["id"] for r in rows],
        "t": [r["t"] for r in rows],
        "a": [r["a"] for r in rows],
        "an": [r["an"] for r in rows],
        "d": [r["d"] for r in rows],
        "ty": [idx("ty", r["ty"]) for r in rows],
        "dk": [idx("dk", r["dk"]) for r in rows],
        "ch": [idx("ch", r["ch"]) for r in rows],
        "oc": [[index["org"][o] for o in r["oc"]] for r in rows],
        "oa": [[index["org"][o] for o in r["oa"]] for r in rows],
        "r": [packed(r["r_full"]) for r in rows],
        "v": [packed(r["v_full"]) for r in rows],
        "fl": [r["fl"] for r in rows],
    }
    return dumps(
        {"format": "docs-1", "chunk": k, "chunks": count, "n": len(rows), "tables": tables, "cols": cols}
    )


def split_docs(rows: list[dict[str, Any]]) -> list[bytes]:
    """The smallest K whose near-equal contiguous chunks each fit DOCS_CHUNK_LIMIT."""
    whole = len(docs_chunk(rows, 0, 1))
    k = max(1, -(-whole // DOCS_CHUNK_LIMIT))
    while True:
        bounds = [round(i * len(rows) / k) for i in range(k + 1)]
        chunks = [docs_chunk(rows[bounds[i] : bounds[i + 1]], i, k) for i in range(k)]
        if all(len(c) <= DOCS_CHUNK_LIMIT for c in chunks) or k >= len(rows):
            return chunks
        k += 1


def closure(orgs: dict[str, dict[str, Any]], ids: set[str]) -> set[str]:
    out: set[str] = set()
    for org in ids:
        out.update(ancestors(orgs, org))
    return out


def build_outputs(
    docs: list[dict[str, Any]],
    inputs: Inputs,
    nodes: dict[str, dict[str, Any]],
    orgs: dict[str, dict[str, Any]],
    channel_org: dict[str, str],
    no_org: list[str],
    tech: TechData | None = None,
) -> dict[str, bytes]:
    """Every output file (path relative to the output directory -> bytes), built in memory first so
    that a failed check leaves the previous output in place. `tech` adds the #/techniques files."""
    files: dict[str, bytes] = {}

    authors: dict[str, list[str]] = {}
    for d in docs:
        for name in d["authors"]:
            ids = authors.setdefault(name, [])
            if not ids or ids[-1] != d["id"]:
                ids.append(d["id"])

    rows = [{**d["row"], "r_full": d["r_full"], "v_full": d["v_full"]} for d in docs]
    chunks = split_docs(rows)
    for k, chunk in enumerate(chunks):
        files[f"docs/{k}.json"] = chunk

    detail_buckets: dict[str, dict[str, Any]] = {}
    for d in docs:
        detail_buckets.setdefault(bucket_of(d["id"], DETAIL_BUCKETS), {})[d["id"]] = d["detail"]
    for bucket, content in sorted(detail_buckets.items()):
        files[f"doc/{bucket}.json"] = dumps(content)

    author_buckets: dict[str, dict[str, list[str]]] = {}
    for name, ids in authors.items():
        author_buckets.setdefault(bucket_of(name, AUTHOR_BUCKETS), {})[name] = ids
    for bucket, content in sorted(author_buckets.items()):
        files[f"authors/{bucket}.json"] = dumps(content)

    # The whole catalogue ships, in the fixture too: the views' tests need its tree and name collisions.
    vocab = nodes

    columns = org_columns(docs, orgs)
    referenced: set[str] = set(channel_org.values())
    referenced.update(c["org"] for c in columns if c["org"])
    for d in docs:
        referenced.update(doc_orgs(d["row"]))
    for node in vocab.values():
        referenced.update(node["maker"])
        if node["lab"]:
            referenced.add(node["lab"])
    shipped_orgs = {o: orgs[o] for o in sorted(closure(orgs, referenced))}

    counts = counts_of(docs, authors)
    annotator = most_common(Counter(str(d["annotator"]) for d in docs if d["annotator"]))
    release = inputs.release
    core = {
        "release": {
            "tag": inputs.tag,
            "id": release["release_id"],
            "created_at": release["created_at"],
            "format_version": release["format_version"],
            "documents": int(release["rows"]["out"]),
            "dataset_url": HF_TREE.format(repo=release["hf_repo"], tag=inputs.tag),
            "taxonomies": {"models": inputs.models_version, "orgs": inputs.orgs_version},
            "annotator": annotator,
        },
        "counts": counts,
        "shards": {"docs": len(chunks), "detail": DETAIL_BUCKETS, "authors": AUTHOR_BUCKETS},
        "roles": [
            {"key": r, "code": ROLE_CODE[r], "cluster": ROLE_CLUSTER[r], "rank": ROLE_PRECEDENCE.index(r)}
            for r in ROLE_NAMES
        ],
        "vocab": vocab,
        "orgs": shipped_orgs,
        "org_columns": columns,
        "channel_orgs": {"mapped": channel_org, "no_org": no_org},
    }
    files["core.json"] = dumps(core)
    files["verify.json"] = dumps(build_verify(docs, release, counts))
    tech_summary = None
    if tech is not None:
        tech_files, tech_summary = technique_files(tech, docs, chunks, inputs)
        files.update(tech_files)

    too_big = {p: len(b) for p, b in files.items() if len(b) > FILE_LIMIT}
    if too_big:
        raise ExportError(f"files over {FILE_LIMIT} bytes: {too_big}")
    docs_total = sum(len(c) for c in chunks)
    if docs_total > DOCS_TOTAL_BUDGET:
        warn(f"docs chunks total {docs_total} bytes, over the {DOCS_TOTAL_BUDGET}-byte budget")

    largest = max(files, key=lambda p: (len(files[p]), p))
    largest_detail = max((p for p in files if p.startswith("doc/")), key=lambda p: (len(files[p]), p))
    largest_chunk = max((p for p in files if p.startswith("docs/")), key=lambda p: (len(files[p]), p))
    summary = {
        "release": inputs.tag,
        "taxonomies": core["release"]["taxonomies"],
        "counts": counts,
        "shards": core["shards"],
        "files": len(files),
        "bytes": sum(len(b) for b in files.values()),
        "largest": {"path": largest, "bytes": len(files[largest])},
        "largest_docs_chunk": {"path": largest_chunk, "bytes": len(files[largest_chunk])},
        "largest_detail_bucket": {"path": largest_detail, "bytes": len(files[largest_detail])},
        "docs_chunks_bytes": docs_total,
        "note": "files, bytes and largest count every output file except this summary",
    }
    if tech_summary is not None:
        summary["techniques"] = tech_summary
    files["export-summary.json"] = dumps(summary)
    return files


# Paths this export writes, plus the old layout's, removed before a new write. Anything else in the
# output directory is left alone and reported.
GENERATED = (
    "core.json",
    "verify.json",
    "export-summary.json",
    "docs.json",
    "authors.json",
    "techniques.json",
)
GENERATED_DIRS = ("docs", "doc", "authors", "techs", "tdoc")


def write_outputs(out: Path, files: dict[str, bytes]) -> None:
    out.mkdir(parents=True, exist_ok=True)
    for name in GENERATED:
        (out / name).unlink(missing_ok=True)
    for name in GENERATED_DIRS:
        if (out / name).is_dir():
            shutil.rmtree(out / name)
    others = sorted(p.name for p in out.iterdir())
    if others:
        warn(f"left in place in the output directory (not written by this export): {others}")
    for rel, data in sorted(files.items()):
        path = out / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


# --- fixture ---------------------------------------------------------------------------------------


def fixture_criteria(orgs: dict[str, dict[str, Any]]) -> list[tuple[str, Any]]:
    """(label, predicate) in priority order; see pick_fixture."""

    def roles(d: dict[str, Any]) -> dict[str, Any]:
        return d["detail"]["roles"]

    def tech_rows(d: dict[str, Any]) -> list[dict[str, Any]]:
        return d.get("tech") or []

    def has_flag(kind: str) -> Any:
        return lambda d: any(flag_kind(f) == kind for f in d["flags"])

    def tagged(tag: str) -> Any:
        return lambda d: any(tag in orgs[a]["tags"] for o in doc_orgs(d["row"]) for a in ancestors(orgs, o))

    frontier, safety = column_specs(orgs)
    roots = {*frontier, *safety}

    def top_type(kind: str) -> Any:
        """an organisation outside the lab and safety columns whose top-level organisation is `kind`"""
        return lambda d: any(
            not roots.intersection(chain) and orgs[chain[-1]]["type"] == kind
            for chain in (ancestors(orgs, o) for o in doc_orgs(d["row"]))
        )

    def unflagged_zero(d: dict[str, Any]) -> bool:
        named = {flag_node(f) for f in d["flags"]}
        return any(n not in named for n in roles(d)["zero"] or [])

    return [
        ("twenty or more models", lambda d: 20 <= len(d["r_full"]) <= 40),
        ("variant models", lambda d: bool(roles(d)["variant_models"])),
        (
            "extra model resolved to a catalogue node",
            lambda d: any("node_id" in e for e in roles(d)["extra_models"] or []),
        ),
        (
            "extra model off the catalogue",
            lambda d: any("node_id" not in e for e in roles(d)["extra_models"] or []),
        ),
        (
            "graded node differs from the matched node",
            lambda d: any("matched_node_id" in m for m in roles(d)["models"] or []),
        ),
        ("flag subsumed", has_flag("subsumed")),
        ("flag bib_only", has_flag("bib_only")),
        ("flag matcher_fp", has_flag("matcher_fp")),
        ("flag not_found", has_flag("not_found")),
        ("flag of another form", has_flag("other")),
        ("all-zero candidate without a flag", unflagged_zero),
        ("stand-in annotation (provenance override)", lambda d: d["provenance"] == "override"),
        ("roles empty, no candidates", lambda d: d["status"] == "empty" and not roles(d)["zero"]),
        ("only rejected candidates", lambda d: not d["r_full"] and bool(roles(d)["zero"])),
        ("roles failed", lambda d: d["status"] == "failed_permanent"),
        (
            "roles ok but the name matcher failed",
            lambda d: (
                d["status"] == "ok" and (d["detail"]["matches"] or {}).get("status") == "failed_permanent"
            ),
        ),
        ("year-only date", lambda d: d["row"]["d"] is not None and len(d["row"]["d"]) == 4),
        ("undated", lambda d: d["row"]["d"] is None),
        (
            "organisation from a lab blog",
            lambda d: bool(d["row"]["oc"]) and d["row"]["ch"].endswith("_blog"),
        ),
        (
            "organisation from a card page",
            lambda d: bool(d["row"]["oc"]) and d["row"]["ch"].endswith("_cards"),
        ),
        ("organisation from a sub-unit's channel (Google DeepMind)", lambda d: "deepmind" in d["row"]["oc"]),
        ("three or more affiliation organisations", lambda d: len(d["row"]["oa"]) >= 3),
        ("an AI-safety organisation", tagged("ai-safety-org")),
        ("an organisation under Other companies", top_type("company")),
        ("NULL title", lambda d: d["detail"]["meta"]["title"] is None),
        ("no doc_type", lambda d: d["row"]["ty"] is None),
        ("no authors", lambda d: not d["authors"]),
        ("forum post", lambda d: d["row"]["ch"] in ("lesswrong", "alignmentforum")),
        # added later; kept last so that the earlier picks stay the same documents
        (
            "a documented kind without its colon (counts as other)",
            lambda d: any(f in FLAG_KINDS for f in d["flags"]),
        ),
        ("own-publication channels of two organisations", lambda d: len(d["row"]["oc"]) >= 2),
        # for #/techniques (the documents above already meet these in release-2026-11-22)
        (
            "techniques of all three kinds",
            lambda d: len({t["kind"] for t in tech_rows(d) if t["node"] == "technique"}) == 3,
        ),
        ("a technique group-node row", lambda d: any(t["node"] == "group" for t in tech_rows(d))),
        (
            "a technique row flagged quote_unverified",
            lambda d: any("quote_unverified" in t["flags"] for t in tech_rows(d) if t["node"] == "technique"),
        ),
        (
            "techniques but no model",
            lambda d: any(t["node"] == "technique" for t in tech_rows(d)) and not d["r_full"],
        ),
        (
            "a model but no technique",
            lambda d: bool(d["r_full"]) and not any(t["node"] == "technique" for t in tech_rows(d)),
        ),
    ]


def pick_fixture(
    docs: list[dict[str, Any]], orgs: dict[str, dict[str, Any]]
) -> tuple[list[dict[str, Any]], list[tuple[str, str]]]:
    """A deterministic draw that covers fixture_criteria(). A criterion already met by a picked document
    adds nothing; otherwise the first document in doc_id order that meets it is taken, preferring one
    whose detail is small. Then one co-author pair, so the person page has a name with two documents."""
    size = {d["id"]: len(dumps(d["detail"])) for d in docs}
    picked: dict[str, dict[str, Any]] = {}
    log: list[tuple[str, str]] = []

    def first(pred: Any) -> dict[str, Any] | None:
        small = next((d for d in docs if size[d["id"]] <= FIXTURE_DETAIL_BYTES and pred(d)), None)
        return small or next((d for d in docs if pred(d)), None)

    for label, pred in fixture_criteria(orgs):
        have = next((d for d in picked.values() if pred(d)), None)
        if have is not None:
            log.append((label, f"{have['id']} (already picked)"))
            continue
        d = first(pred)
        if d is None:
            raise ExportError(f"fixture: no document in the release meets {label!r}")
        picked[d["id"]] = d
        log.append((label, d["id"]))

    by_author: dict[str, list[dict[str, Any]]] = {}
    for d in docs:
        for name in dict.fromkeys(d["authors"]):
            by_author.setdefault(name, []).append(d)
    pair = None
    for d in sorted(picked.values(), key=lambda x: x["id"]):
        for name in d["authors"]:
            other = next(
                (
                    o
                    for o in by_author[name]
                    if o["id"] not in picked and size[o["id"]] <= FIXTURE_DETAIL_BYTES
                ),
                None,
            )
            if other is not None:
                pair = (name, other)
                break
        if pair:
            break
    if pair is None:
        raise ExportError("fixture: no author of a picked document has another small document")
    picked[pair[1]["id"]] = pair[1]
    log.append((f"second document of an author ({pair[0]})", pair[1]["id"]))
    return sorted(picked.values(), key=lambda d: d["id"]), log


# --- main ------------------------------------------------------------------------------------------

app = typer.Typer(add_completion=False)

OPT_RELEASE = typer.Option(None, "--release", help="release tag to download, e.g. release-2026-11-22")
OPT_RELEASE_DIR = typer.Option(None, "--release-dir", help="directory holding an already downloaded release")
OPT_TAX_DIR = typer.Option(
    None, "--taxonomies-dir", help="clone of the data repository to read taxonomies from"
)
OPT_OUT = typer.Option(None, "--out", help="output directory (default app/public/data, or export/fixture)")
OPT_FIXTURE = typer.Option(False, "--fixture", help="write the small committed fixture instead")
OPT_GROUPS = typer.Option(
    None, "--technique-groups", help=f"technique grouping file (default export/{TECHNIQUE_GROUPS.name})"
)


@app.command()
def main(
    release: str | None = OPT_RELEASE,
    release_dir: Path | None = OPT_RELEASE_DIR,
    taxonomies_dir: Path | None = OPT_TAX_DIR,
    out: Path | None = OPT_OUT,
    fixture: bool = OPT_FIXTURE,
    technique_groups: Path | None = OPT_GROUPS,
) -> None:
    try:
        run(release, release_dir, taxonomies_dir, out, fixture, technique_groups or TECHNIQUE_GROUPS)
    except ExportError as e:
        print(f"export: error: {e}", file=sys.stderr)
        raise typer.Exit(1) from None


def run(
    tag: str | None,
    release_dir: Path | None,
    taxonomies_dir: Path | None,
    out: Path | None,
    fixture: bool,
    technique_groups: Path = TECHNIQUE_GROUPS,
) -> None:
    check_bucket_vectors()
    check_flag_rules()
    inputs = resolve_inputs(tag, release_dir, taxonomies_dir)
    # The techniques taxonomy and the grouping are checked before the corpus is read, so a grouping
    # that does not fit the release fails in a second, with nothing written.
    tech_taxonomy = load_technique_taxonomy(inputs.techniques, inputs.techniques_version)
    grouping = load_technique_groups(technique_groups, tech_taxonomy, inputs)
    nodes = load_models(inputs.models, inputs.models_version)
    orgs = load_orgs(inputs.orgs, inputs.orgs_version)
    for node in nodes.values():
        for org in [*node["maker"], *([node["lab"]] if node["lab"] else [])]:
            if org not in orgs:
                raise ExportError(
                    f"models taxonomy: maker or lab {org} of {node['id']} is not in the organisation vocabulary"
                )
    channel_org, no_org = load_channel_table(orgs)

    docs = read_corpus(inputs, nodes, orgs, channel_org)
    read_technique_rows(docs, tech_taxonomy, inputs)
    seen_channels = Counter(c for d in docs for c in d["channels"])
    unknown = {c: n for c, n in sorted(seen_channels.items()) if c not in channel_org and c not in no_org}
    if unknown:
        warn(f"channels not in channel_orgs.yaml (treated as no organisation): {unknown}")

    if fixture:
        docs, log = pick_fixture(docs, orgs)
        for label, doc_id in log:
            print(f"fixture: {label}: {doc_id}")
    target = out or (FIXTURE_DIR if fixture else DEFAULT_OUT)

    tech = TechData(taxonomy=tech_taxonomy, grouping=grouping, nodes=nodes, orgs=orgs)
    files = build_outputs(docs, inputs, nodes, orgs, channel_org, no_org, tech)
    write_outputs(target, files)

    summary = json.loads(files["export-summary.json"])
    c = summary["counts"]
    print(
        f"export: {inputs.tag}: {c['docs']} documents, {c['with_models']} with a model, {c['model_rows']} model rows, "
        f"{c['zero_rows']} all-zero rows, {c['variant_rows']} variant rows, {c['authors']} authors"
    )
    print(
        f"export: {summary['files']} files, {summary['bytes']} bytes; K = {summary['shards']['docs']} docs chunks, "
        f"{summary['docs_chunks_bytes']} bytes; largest {summary['largest']['path']} ({summary['largest']['bytes']}), "
        f"largest chunk {summary['largest_docs_chunk']['path']} ({summary['largest_docs_chunk']['bytes']}), "
        f"largest detail bucket {summary['largest_detail_bucket']['path']} ({summary['largest_detail_bucket']['bytes']})"
    )
    if "techniques" in summary:
        t = summary["techniques"]
        tc = t["counts"]
        print(
            f"export: techniques {t['taxonomy']} grouped by {t['grouping']}: {tc['docs_with_technique']} documents "
            f"with a technique row ({tc['docs_with_used']} used >= 2), {tc['technique_rows']} technique rows, "
            f"{tc['group_node_rows']} group-node rows, {tc['quote_unverified_rows']} quote_unverified; "
            f"{t['files']} files, {t['bytes']} bytes"
        )
    print(f"export: wrote {len(files)} files to {target.name}/ (export-summary.json included)")


if __name__ == "__main__":
    app()

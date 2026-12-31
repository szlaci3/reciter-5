from datetime import date, datetime
import json
from pathlib import Path
import sys
from zoneinfo import ZoneInfo

from jsonschema import Draft202012Validator, FormatChecker

SCHEMA_PATH = Path(__file__).resolve().parent / "learning-contract.schema.json"


def fail(msg: str) -> None:
    raise ValueError(msg)


def parse_dt(val: str) -> datetime:
    if "T" not in val and "t" not in val:
        fail(f"invalid date-time: {val}")
    dt = datetime.fromisoformat(val)
    if dt.tzinfo is None:
        fail(f"date-time missing timezone: {val}")
    return dt


def parse_date(val: str, label: str) -> date:
    try:
        return date.fromisoformat(val)
    except ValueError:
        fail(f"{label}: invalid date {val}")
        raise


def make_validator() -> Draft202012Validator:
    checker = FormatChecker()

    @checker.checks("date-time", ValueError)
    def _check_dt(val: object) -> bool:
        if isinstance(val, str):
            parse_dt(val)
        return True

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    return Draft202012Validator(schema, format_checker=checker)


def check_accounts(node: object, account: str, path: str = "$") -> None:
    if isinstance(node, dict):
        if "accountId" in node and node["accountId"] != account:
            fail(f"{path}: accountId mismatch ({node['accountId']} != {account})")
        for key, val in node.items():
            check_accounts(val, account, f"{path}.{key}")
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            check_accounts(item, account, f"{path}[{idx}]")


def index_unique(items: list[dict], key: str, label: str) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for item in items:
        ident = item[key]
        if ident in out:
            fail(f"{label}: duplicate {key} {ident}")
        out[ident] = item
    return out


def entry_identity(entry: dict) -> tuple[str, str, str, str]:
    return (entry["accountId"], entry["topicId"], entry["variantId"], entry["textHash"])


def validate_lineage(inp: dict) -> tuple[dict, dict, dict, dict, dict]:
    inbox = index_unique(inp["inbox"], "id", "inbox")
    topics = index_unique(inp["topics"], "id", "topics")
    originals = index_unique(inp["originals"], "id", "originals")
    variants = index_unique(inp["variants"], "id", "variants")
    schedules = index_unique(inp["schedules"], "topicId", "schedules")

    for orig in originals.values():
        if orig["topicId"] not in topics or topics[orig["topicId"]]["originalId"] != orig["id"]:
            fail(f"original {orig['id']}: nonreciprocal topicId {orig['topicId']}")
    for topic in topics.values():
        if topic["kind"] == "personal" and topic["optedIn"]:
            fail(f"topic {topic['id']}: personal topic cannot be optedIn")
        orig = originals.get(topic["originalId"])
        if not orig or orig["topicId"] != topic["id"]:
            fail(f"topic {topic['id']}: invalid originalId {topic['originalId']}")
    for var in variants.values():
        orig = originals.get(var["originalId"])
        if var["topicId"] not in topics or not orig or orig["topicId"] != var["topicId"]:
            fail(f"variant {var['id']}: invalid topic/original lineage")
        if var["originalTextHash"] != orig["textHash"]:
            fail(f"variant {var['id']}: originalTextHash mismatch")
    for sched in schedules.values():
        if sched["topicId"] not in topics or not topics[sched["topicId"]]["optedIn"]:
            fail(f"schedule: unknown or non-opted-in topicId {sched['topicId']}")
        parse_date(sched["dueDate"], f"schedule {sched['topicId']}.dueDate")
    return inbox, topics, originals, variants, schedules


def validate_entries(entries: list[dict], label: str, topics: dict, variants: dict) -> dict[str, dict]:
    seen: dict[str, dict] = {}
    seen_topics: set[str] = set()
    for entry in entries:
        occ, tid, vid = entry["occurrenceId"], entry["topicId"], entry["variantId"]
        if occ in seen or tid in seen_topics:
            fail(f"{label}: duplicate occurrenceId {occ} or topicId {tid}")
        seen_topics.add(tid)
        topic, var = topics.get(tid), variants.get(vid)
        if not topic or not topic["optedIn"]:
            fail(f"{label}: topic {tid} missing or not opted in")
        if not var or var["topicId"] != tid or var["textHash"] != entry["textHash"]:
            fail(f"{label}: entry {occ} variant/hash mismatch")
        if entry["resumeOffset"] > var["normalizedLength"]:
            fail(f"{label}: entry {occ} resumeOffset out of bounds")
        if "sourceDate" in entry:
            parse_date(entry["sourceDate"], f"{label}.{occ}.sourceDate")
        if "dueDate" in entry:
            parse_date(entry["dueDate"], f"{label}.{occ}.dueDate")
        seen[occ] = entry
    return seen


def validate_packages(pkgs: list[dict], topics: dict, variants: dict) -> tuple[dict, dict, dict]:
    latest: dict[str, dict] = {}
    by_id_entries: dict[str, dict[str, dict]] = {}
    known_occs: dict[str, tuple[str, str, str, str]] = {}
    occ_pkg: dict[str, str] = {}
    for pkg in pkgs:
        pid, rev = pkg["id"], pkg["revision"]
        parse_date(pkg["localDate"], f"package {pid}.localDate")
        entries = validate_entries(pkg["entries"], f"package {pid}@{rev}", topics, variants)
        prev = latest.get(pid)
        if prev:
            if rev < prev["revision"]:
                fail(f"package {pid}: revision {rev} < {prev['revision']}")
            if rev == prev["revision"]:
                if pkg != prev:
                    fail(f"package {pid}@{rev}: conflicting retry")
                continue
            prev_entries = by_id_entries[pid]
            for occ, entry in entries.items():
                if occ in prev_entries and entry_identity(entry) != entry_identity(prev_entries[occ]):
                    fail(f"package {pid}@{rev}: occurrence {occ} changed identity")
        for occ, entry in entries.items():
            ident = entry_identity(entry)
            if occ in known_occs and (known_occs[occ] != ident or (occ_pkg[occ] != pid and entry.get("group") != "carry")):
                fail(f"occurrence {occ}: conflicting or disallowed reuse across packages")
            known_occs[occ] = ident
            occ_pkg.setdefault(occ, pid)
        latest[pid] = pkg
        by_id_entries[pid] = entries
    return latest, by_id_entries, known_occs


def validate_events(events: list[dict], topics: dict, variants: dict, known_occs: dict) -> set[str]:
    seen_events: dict[str, dict] = {}
    completed: dict[str, datetime] = {}
    max_heard: dict[str, int] = {}
    last_dt: datetime | None = None
    for ev in events:
        eid = ev["eventId"]
        if eid in seen_events:
            if ev != seen_events[eid]:
                fail(f"event {eid}: conflicting retry")
            continue
        dt = parse_dt(ev["updatedAt"])
        if last_dt is not None and dt < last_dt:
            fail(f"event {eid}: updatedAt out of order")
        last_dt = dt
        seen_events[eid] = ev
        tid, vid, occ = ev["topicId"], ev["variantId"], ev["occurrenceId"]
        var = variants.get(vid)
        if tid not in topics or not var or var["topicId"] != tid or var["textHash"] != ev["textHash"]:
            fail(f"event {eid}: invalid topic/variant/hash")
        ident = (ev["accountId"], tid, vid, ev["textHash"])
        if occ not in known_occs or known_occs[occ] != ident:
            fail(f"event {eid}: occurrence {occ} unknown or identity mismatch")
        length = var["normalizedLength"]
        if ev["offset"] > length or ev["heardThrough"] > length:
            fail(f"event {eid}: offset/heardThrough out of bounds")
        if ev["heardThrough"] < max_heard.get(occ, 0):
            fail(f"event {eid}: heardThrough decreased for {occ}")
        max_heard[occ] = ev["heardThrough"]
        cat = ev["completedAt"]
        if occ in completed and cat is None:
            fail(f"event {eid}: completion reverted for {occ}")
        if cat is not None:
            cat_dt = parse_dt(cat)
            if cat_dt > dt:
                fail(f"event {eid}: completedAt after updatedAt for {occ}")
            if ev["heardThrough"] != length:
                fail(f"event {eid}: incomplete coverage for {occ}")
            if occ in completed and completed[occ] != cat_dt:
                fail(f"event {eid}: completedAt changed for {occ}")
            completed[occ] = cat_dt
    return set(seen_events)


def validate_refs(inp: dict, out: dict, inbox: dict, topics: dict, variants: dict,
                  latest: dict, by_id_entries: dict, known_occs: dict, event_ids: set[str]) -> None:
    index_unique(inp["selections"], "occurrenceId", "selections")
    for sel in inp["selections"]:
        topic = topics.get(sel["topicId"])
        if not topic or not topic["optedIn"]:
            fail(f"selection {sel['occurrenceId']}: topic missing or not opted in")
        if "variantId" in sel and (sel["variantId"] not in variants or variants[sel["variantId"]]["topicId"] != sel["topicId"]):
            fail(f"selection {sel['occurrenceId']}: invalid variantId")
        if "inboxItemId" in sel and sel["inboxItemId"] not in inbox:
            fail(f"selection {sel['occurrenceId']}: unknown inboxItemId")
    for carry in inp["carryDecisions"]:
        src_entries = by_id_entries.get(carry["sourcePackageId"])
        src = src_entries.get(carry["sourceOccurrenceId"]) if src_entries else None
        if not src or src["topicId"] != carry["topicId"]:
            fail(f"carryDecision: unknown source {carry['sourcePackageId']}/{carry['sourceOccurrenceId']}")
        if not topics[carry["topicId"]]["optedIn"]:
            fail(f"carryDecision: topic {carry['topicId']} not opted in")
        if "variantId" in carry and (carry["variantId"] not in variants or variants[carry["variantId"]]["topicId"] != carry["topicId"]):
            fail("carryDecision: invalid variantId")
        vid = carry.get("variantId", src["variantId"])
        carry_ident = (carry["accountId"], carry["topicId"], vid, variants[vid]["textHash"])
        new_occ = carry.get("newOccurrenceId")
        if new_occ and new_occ in known_occs and known_occs[new_occ] != carry_ident:
            fail(f"carryDecision: newOccurrenceId {new_occ} conflicts with existing occurrence")
    for ovr in inp["overrides"]:
        if ovr["topicId"] not in topics:
            fail(f"override: unknown topicId {ovr['topicId']}")
        if "variantId" in ovr and (ovr["variantId"] not in variants or variants[ovr["variantId"]]["topicId"] != ovr["topicId"]):
            fail("override: invalid variantId")
    for item in out["carried"]:
        parse_date(item["sourceDate"], "output.carried.sourceDate")
        src_entries = by_id_entries.get(item["sourcePackageId"])
        src = src_entries.get(item["sourceOccurrenceId"]) if src_entries else None
        if not src or src["topicId"] != item["topicId"]:
            fail(f"output.carried: unknown source {item['sourcePackageId']}/{item['sourceOccurrenceId']}")
        if item["resumeOffset"] > variants[src["variantId"]]["normalizedLength"]:
            fail("output.carried: resumeOffset out of bounds")
    for prop in out["reviewProposals"]:
        parse_date(prop["dueDate"], "output.reviewProposals.dueDate")
        topic, var = topics.get(prop["topicId"]), variants.get(prop["variantId"])
        if not topic or not topic["optedIn"] or not var or var["topicId"] != prop["topicId"]:
            fail(f"output.reviewProposals: invalid topic/variant {prop['topicId']}")
    for upd in out["retirementUpdates"]:
        if upd["topicId"] not in topics:
            fail(f"output.retirementUpdates: unknown topicId {upd['topicId']}")
    valid_pkgs = set(latest) | {inp["packageId"]}
    if out["proposedPackage"]:
        valid_pkgs.add(out["proposedPackage"]["id"])
    for label, items in (("warnings", out["warnings"]), ("conflicts", out["conflicts"])):
        for item in items:
            if "topicId" in item and item["topicId"] not in topics:
                fail(f"output.{label}: unknown topicId {item['topicId']}")
            if "occurrenceId" in item and item["occurrenceId"] not in known_occs:
                fail(f"output.{label}: unknown occurrenceId {item['occurrenceId']}")
            if "packageId" in item and item["packageId"] not in valid_pkgs:
                fail(f"output.{label}: unknown packageId {item['packageId']}")
            if "eventId" in item and item["eventId"] not in event_ids:
                fail(f"output.{label}: unknown eventId {item['eventId']}")


def validate(account: str, data: object) -> None:
    validator = make_validator()
    err = next(validator.iter_errors(data), None)
    if err:
        fail(f"schema: {err.json_path}: {err.message}")
    check_accounts(data, account)
    inp, out = data["input"], data["output"]
    parse_date(inp["localDate"], "input.localDate")
    ZoneInfo(inp["timeZone"])
    inbox, topics, _, variants, _ = validate_lineage(inp)
    all_pkgs = list(inp["packages"]) + ([out["proposedPackage"]] if out["proposedPackage"] else [])
    latest, by_id_entries, known_occs = validate_packages(all_pkgs, topics, variants)
    for label, draft in (("input.draft", inp["draft"]), ("output.draft", out["draft"])):
        if draft:
            parse_date(draft["localDate"], f"{label}.localDate")
            for occ, entry in validate_entries(draft["entries"], label, topics, variants).items():
                ident = entry_identity(entry)
                if occ in known_occs and known_occs[occ] != ident:
                    fail(f"{label}: occurrence {occ} identity mismatch")
                known_occs[occ] = ident
    if out["draft"] is not None and out["proposedPackage"] is not None:
        fail("output.draft and output.proposedPackage cannot both be populated")
    if out["draft"] is None and out["proposedPackage"] is None:
        if not out["conflicts"]:
            fail("output must populate draft or proposedPackage unless conflicts are reported")
    elif inp["mode"] == "draft" and out["draft"] is None:
        fail("input.mode 'draft' requires output.draft")
    elif inp["mode"] == "propose" and out["proposedPackage"] is None:
        fail("input.mode 'propose' requires output.proposedPackage")
    target = out["proposedPackage"] or out["draft"]
    if out["proposedPackage"] and (out["proposedPackage"]["id"] != inp["packageId"] or out["proposedPackage"]["localDate"] != inp["localDate"]):
        fail("proposedPackage id/localDate mismatch with input")
    if out["entries"] != (target["entries"] if target else []):
        fail("output.entries must equal proposedPackage or output.draft entries")
    for occ, entry in validate_entries(out["entries"], "output.entries", topics, variants).items():
        ident = entry_identity(entry)
        if occ in known_occs and known_occs[occ] != ident:
            fail(f"output.entries: occurrence {occ} identity mismatch")
        known_occs[occ] = ident
    hist_occs = {e["occurrenceId"]: entry_identity(e) for p in inp["packages"] for e in p["entries"]}
    event_ids = validate_events(inp["progressEvents"], topics, variants, hist_occs)
    validate_refs(inp, out, inbox, topics, variants, latest, by_id_entries, known_occs, event_ids)


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print("usage: python3 validate_learning.py ACCOUNT FILE", file=sys.stderr)
        return 2
    try:
        data = json.loads(Path(argv[2]).read_text(encoding="utf-8"))
        validate(argv[1], data)
    except Exception as exc:
        print(f"invalid: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

"""Scratch-instance HTTP E2E for the tada#7 drain surface (tada notes carrier).

Run with the scratch env sourced (env.sh) under the PRIMARY api venv, cwd =
the api worktree. Talks ONLY to 127.0.0.1:7461 and reads ONLY the scratch
DBs named by MEMOGARDEN_CORE_DB / MEMOGARDEN_SOIL_DB. Every check prints
EXPECTED / ACTUAL and any mismatch exits non-zero.
"""
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.request
import uuid

BASE = "http://127.0.0.1:7461"
APP = "tada"
SCRATCH = "/home/kureshii/.cache/memogarden-scratch/notes-carrier-e2e"
SECRET = "scratch-e2e-secret-not-prod"
failures = []


def check(name, expected, actual):
    ok = expected == actual
    print(("PASS " if ok else "FAIL ") + name)
    print("      expected: %r" % (expected,))
    print("      actual:   %r" % (actual,))
    if not ok:
        failures.append(name)


def post(path, body, headers=None):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", **(headers or {})},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read() or b"{}")


def results(status, body):
    assert status == 200, (status, body)
    return {r["internal_uuid"]: r for r in body["results"]}


def ro(env_key, query, params=()):
    path = os.environ[env_key]
    assert path.startswith(SCRATCH), path
    conn = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute(query, params).fetchall()]
    finally:
        conn.close()


def soil(query, params=()):
    return ro("MEMOGARDEN_SOIL_DB", query, params)


def core(query, params=()):
    return ro("MEMOGARDEN_CORE_DB", query, params)


def edges(note_uuid):
    return [
        (r["source"], r["source_type"], r["target"], r["target_type"])
        for r in soil(
            "SELECT source, source_type, target, target_type FROM system_relation "
            "WHERE kind='contained_by' AND source=? ORDER BY created_at, uuid",
            (note_uuid,),
        )
    ]


def notes():
    return soil(
        "SELECT uuid, superseded_by, json_extract(data,'$.description') AS text, "
        "json_extract(metadata,'$.note_version') AS ver, "
        "json_extract(metadata,'$.task_source_id') AS tsi "
        "FROM item WHERE _type='Note' ORDER BY uuid"
    )


def sysrel_log_tail(n):
    return [r["kind"] for r in soil(
        "SELECT kind FROM change_log WHERE tbl='system_relation' ORDER BY seq DESC LIMIT ?",
        (n,))]


# ---------------------------------------------------------------- bootstrap
from api.middleware.service import hash_password  # noqa: E402
from system.core import _create_connection  # noqa: E402
from utils import hash_chain, isodatetime  # noqa: E402
import jwt  # noqa: E402

conn = _create_connection()
db_file = conn.execute("PRAGMA database_list").fetchone()[2]
check("bootstrap connection is the SCRATCH core.db", True, str(db_file).startswith(SCRATCH))
if not str(db_file).startswith(SCRATCH):
    sys.exit(2)
now = isodatetime.now()
user_id = str(uuid.uuid4())
entity_hash = hash_chain.compute_entity_hash(
    entity_type="User", created_at=now, updated_at=now, previous_hash=None
)
conn.execute(
    "INSERT INTO entity (uuid, type, hash, version, created_at, updated_at, data) "
    "VALUES (?, ?, ?, ?, ?, ?, ?)",
    (user_id, "User", entity_hash, 1, now, now, json.dumps({})),
)
conn.execute(
    "INSERT INTO users (id, username, password_hash, is_admin, created_at) "
    "VALUES (?, ?, ?, ?, ?)",
    (user_id, "e2e-operator", hash_password("E2ePass123!"), True, now),
)
conn.commit()
conn.close()
now_ts = isodatetime.now_unix()
token = jwt.encode(
    {"sub": user_id, "username": "e2e-operator", "is_admin": True,
     "iat": now_ts, "exp": now_ts + 3600},
    SECRET, algorithm="HS256",
)
auth = {"Authorization": "Bearer " + token}

# ---------------------------------------------------------------- enrollment
status, body = post("/api/v1/enrollments", {
    "provider_name": APP, "display_name": "tada e2e",
    "device_fingerprint": "e2e-fp-1",
    "wants": {"capabilities": ["mg_api", "sse", "app_drain"]},
    "target_class": "client_app",
})
check("enrollment intake 201", 201, status)
enr_id, claim_token = body["id"], body["claim_token"]
status, _ = post("/api/v1/enrollments/%s/approve" % enr_id, {}, auth)
check("enrollment approve 200 (operator JWT)", 200, status)
status, body = post("/api/v1/enrollments/%s/claim" % enr_id, {"claim_token": claim_token})
check("enrollment claim 200", 200, status)
api_key = body["api_key"]
key = {"X-API-Key": api_key}

task_payload = {
    "source_id": "e2e-task-1", "title": "E2E notes task", "kind": "task",
    "status": "confirmed", "start_at": None, "duration": None,
    "time_zone": "Asia/Singapore", "appear_after": None, "notify": None,
    "focus": None, "tags": [], "recurrence_of": None, "follows_from": None,
}


def drain(batch_id, records):
    return results(*post("/mg/drain", {
        "app_id": APP, "device_label": "e2e", "batch_id": batch_id, "records": records,
    }, key))


def note_rec(version, text, target, supersedes=None):
    iuid = "e2e-task-1::note" if version == 1 else "e2e-task-1::note::v%d" % version
    payload = {
        "data": {"description": text},
        "metadata": {"source": APP, "task_source_id": "e2e-task-1", "note_version": version},
        "relations": [{"relation_type": "contained_by", "target": target, "target_type": "entity"}],
    }
    if supersedes:
        payload["supersedes"] = supersedes
    return {"internal_uuid": iuid, "type": "Note", "op": "create", "payload": payload}


# ------------------------------------------------------------- 1. the Task
res = drain("e2e-1", [
    {"internal_uuid": "e2e-task-1", "type": "Task", "op": "create", "payload": task_payload},
])
check("task create mapped", "mapped", res["e2e-task-1"]["status"])
task_uuid = res["e2e-task-1"]["global_uuid"]          # core_-prefixed
task_plain = task_uuid.replace("core_", "", 1)

# ------------------------------ 2. cross-batch deferral (documented behavior)
res = drain("e2e-2", [note_rec(1, "first note", "e2e-never-drained")])
check("note for a not-yet-drained entity target DEFERS",
      ("deferred", "relation target not yet drained: e2e-never-drained"),
      (res["e2e-task-1::note"]["status"], res["e2e-task-1::note"]["reason"]))
check("a deferred record mints nothing", 0, len(notes()))

# ---------------------------------------------- 3. note v1 (internal ref)
res = drain("e2e-3", [note_rec(1, "first note", "e2e-task-1")])
check("note v1 mapped via mint (entity ref = persisted internal uuid)",
      ("mapped", "mint"),
      (res["e2e-task-1::note"]["status"], res["e2e-task-1::note"]["via"]))
v1 = res["e2e-task-1::note"]["global_uuid"]
check("v1 edge grammar item->entity (soil_ source, PLAIN target, entity)",
      [(v1, "item", task_plain, "entity")], edges(v1))
check("one note, live, carries note_version 1 + task_source_id",
      [(None, "first note", 1, "e2e-task-1")],
      [(n["superseded_by"], n["text"], n["ver"], n["tsi"]) for n in notes()])
status, body = post("/mg", {"op": "query", "target_type": "fact", "type": "Note", "count": 50}, auth)
check("fact query 200", 200, status)
rels = {r["uuid"]: [(e["relation_type"], e["target"]) for e in r.get("relations", [])]
        for r in body["result"]["results"]}
check("the /mg fact read echoes the entity edge core_-prefixed",
      [("contained_by", task_uuid)], rels.get(v1))

# ------------------------------------------------------------- 4. edit -> v2
res = drain("e2e-4", [note_rec(2, "second note", task_uuid, supersedes=v1)])
check("note v2 mapped via mint", ("mapped", "mint"),
      (res["e2e-task-1::note::v2"]["status"], res["e2e-task-1::note::v2"]["via"]))
v2 = res["e2e-task-1::note::v2"]["global_uuid"]
by_uuid = {n["uuid"]: n for n in notes()}
check("v1 superseded_by v2", v2, by_uuid[v1]["superseded_by"])
check("v2 live", None, by_uuid[v2]["superseded_by"])
check("v2 edge -> task entity", [(v2, "item", task_plain, "entity")], edges(v2))
check("v1 kept its edge (history)", 1, len(edges(v1)))
check("no supersedes relation row was written (W1 idiom)", 0,
      soil("SELECT COUNT(*) AS n FROM system_relation WHERE kind='supersedes'")[0]["n"])

# ------------------------------------------------- 5. conversion in ONE batch
day, iso = "2026-12-29", isodatetime.now()
event_rec = {"internal_uuid": "e2e-task-1::" + day, "type": "Event", "op": "create", "payload": {
    "data": {"source_id": "e2e-task-1", "title": "E2E notes task", "kind": "task"},
    "metadata": {"source": APP, "day": day, "status": "completed", "resolved_at": iso},
    "canonical_at": iso}}
retarget = {"internal_uuid": "e2e-task-1::%s::note::retarget" % day, "type": "Relation",
            "op": "retarget", "payload": {
                "relation_type": "contained_by", "source": v2,
                "from_target": task_uuid, "to_target": "e2e-task-1::" + day}}
retire = {"internal_uuid": "e2e-task-1", "type": "Task", "op": "retire", "payload": {}}
res = drain("e2e-5", [event_rec, retarget, retire])
check("event mapped", "mapped", res["e2e-task-1::" + day]["status"])
check("retarget mapped, carries the note uuid", ("mapped", v2),
      (res[retarget["internal_uuid"]]["status"], res[retarget["internal_uuid"]]["global_uuid"]))
check("retire mapped", "mapped", res["e2e-task-1"]["status"])
event_uuid = res["e2e-task-1::" + day]["global_uuid"]
check("v2 edge moved -> Event FACT (item->item)",
      [(v2, "item", event_uuid, "item")], edges(v2))
check("change_log tail for relations = exactly one delete + one insert",
      ["insert", "delete"], sysrel_log_tail(2))
check("task retired in core (superseded_by set)", 1,
      len(core("SELECT uuid FROM entity WHERE uuid=? AND superseded_by IS NOT NULL", (task_plain,))))

# ---------------------------------------------------------------- 6. replay
res = drain("e2e-5", [event_rec, retarget, retire])
check("replay: event duplicate", "duplicate", res["e2e-task-1::" + day]["status"])
check("replay: retarget duplicate", "duplicate", res[retarget["internal_uuid"]]["status"])
check("replay: retire duplicate", "duplicate", res["e2e-task-1"]["status"])
check("replay left the edge alone", [(v2, "item", event_uuid, "item")], edges(v2))
check("replay wrote no relation change_log rows", ["insert", "delete"], sysrel_log_tail(2))

# ------------------------------------------------- 7. guards (terminal rejects)
res = drain("e2e-6", [
    note_rec(3, "fork off a superseded head", task_uuid, supersedes=v1),
    {"internal_uuid": "e2e-bad-op", "type": "Relation", "op": "create",
     "payload": {"relation_type": "contained_by", "source": v2, "from_target": "a", "to_target": "b"}},
    {"internal_uuid": "e2e-bad-type", "type": "Note", "op": "create",
     "payload": {"data": {"description": "x"}, "relations": [
         {"relation_type": "contained_by", "target": task_uuid}]}},
])
check("supersede of a non-live head rejected",
      ("rejected", "superseded note is not the live head"),
      (res["e2e-task-1::note::v3"]["status"], res["e2e-task-1::note::v3"]["reason"]))
check("Relation op!=retarget rejected", "rejected", res["e2e-bad-op"]["status"])
check("core_ target on an ITEM-typed relation still rejected (legacy guard intact)",
      ("rejected", "fact relations reference soil facts, not core entities: %s" % task_uuid),
      (res["e2e-bad-type"]["status"], res["e2e-bad-type"]["reason"]))

# ------------------------------------------------------- 8. /mg fact read shape
status, body = post("/mg", {"op": "query", "target_type": "fact", "type": "Note", "count": 50}, auth)
rels = {r["uuid"]: [(e["relation_type"], e["target"]) for e in r.get("relations", [])]
        for r in body["result"]["results"]}
check("default fact read hides the superseded v1", None, rels.get(v1))
check("v2 edge reads back soil_-prefixed (Event fact)", [("contained_by", event_uuid)], rels.get(v2))

print()
print("E2E RESULT:", "ALL PASS" if not failures else "FAILURES: %d %s" % (len(failures), failures))
sys.exit(1 if failures else 0)

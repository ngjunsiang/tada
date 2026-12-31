"""Scratch-instance HTTP E2E for the tada#7 drain surface (tada notes carrier).

Run with the scratch env sourced (env.sh) under the PRIMARY api venv, cwd =
the api worktree. Talks ONLY to the scratch BASE (E2E_BASE, default below)
and reads ONLY the scratch DBs named by MEMOGARDEN_CORE_DB /
MEMOGARDEN_SOIL_DB. Every check prints EXPECTED / ACTUAL and any mismatch
exits non-zero.
"""
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get("E2E_BASE", "http://127.0.0.1:7463")
APP = "tada"
SCRATCH = os.environ.get(
    "E2E_SCRATCH", "/home/kureshii/ngjunsiang/scratch-e2e-20261231T014956")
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


def get_url(url, timeout=5):
    """GET any URL. The isolation gate reads prod's health advertisement
    over read-only HTTP — instance ids churn (2026-12-29), so the gate
    pins the COMPARISON, never a recorded prod value."""
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read() or b"{}")
    except OSError as exc:
        return None, {"error": str(exc)}


def get(path):
    return get_url(BASE + path, timeout=15)


def post_raw(path, body, headers=None):
    """post() + the wire byte count of the response body (the incident
    report's 488 B signal is a byte count, so the tada#10 scenarios
    record one per drain)."""
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", **(headers or {})},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = resp.read()
            return resp.status, json.loads(data), len(data)
    except urllib.error.HTTPError as exc:
        data = exc.read() or b"{}"
        return exc.code, json.loads(data), len(data)


def drain_zipped_raw(batch_id, records, key):
    """One drain batch → ((record, result) pairs in request order, wire
    byte count). The tada#10 batches deliberately carry a create and a
    retire sharing ONE internal_uuid (the done window's whole point),
    so the internal-uuid-keyed results() dict would collapse them —
    position is the only honest index."""
    status, body, nbytes = post_raw("/mg/drain", {
        "app_id": APP, "device_label": "e2e",
        "batch_id": batch_id, "records": records,
    }, key)
    assert status == 200, (status, body)
    assert len(body["results"]) == len(records), (status, body)
    return list(zip(records, body["results"])), nbytes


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


# ------------------------------------------ 0. isolation gates (pre-write)
# README recipe step 4, in-script and BEFORE ANY WRITE (the bootstrap
# user insert below included): prove this run talks to the SCRATCH
# instance. Prod is read read-only over its health advertisement.
status, body = get("/-/health")
check("gate: scratch /-/health answers 200", 200, status)
scratch_instance_id = body.get("instance_id")
pstatus, pbody = get_url("http://127.0.0.1:8600/-/health")
check("gate: prod /-/health reachable (read-only comparison anchor)",
      200, pstatus)
prod_instance_id = pbody.get("instance_id")
check("gate: instance_id differs from prod", True,
      scratch_instance_id != prod_instance_id)
print("      scratch instance_id: %s" % scratch_instance_id)
print("      prod instance_id:    %s" % prod_instance_id)
with open(os.environ["MEMOGARDEN_ERROR_LOG"]) as fh:
    err_log = fh.read()
check("gate: error log names the scratch core.db", True,
      os.environ["MEMOGARDEN_CORE_DB"] in err_log)
check("gate: scratch soil.db exists", True,
      os.path.exists(os.environ["MEMOGARDEN_SOIL_DB"]))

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

# ===========================================================================
# tada#10 slice — capture→done inside one unflushed window (spec
# scratch/bugfix-session-2026-12-31/spec-e2e.md, scenarios 1-4). The wire
# shapes mirror the appkit done path for a minted-never-drained uid: the
# completion pair (Event fact + Note fact) and the retire, all addressing
# the same app-local uid.
# ===========================================================================
from api.config import settings  # noqa: E402

THRESHOLD = settings.drain_defer_reject_threshold  # drain.py ledger block
DAY = "2026-12-31"
byte_log = []


def t10_task_rec(uid, title):
    return {"internal_uuid": uid, "type": "Task", "op": "create",
            "payload": {
                "source_id": uid, "title": title, "kind": "task",
                "status": "confirmed", "start_at": None, "duration": None,
                "time_zone": "Asia/Singapore", "appear_after": None,
                "notify": None, "focus": None, "tags": [],
                "recurrence_of": None, "follows_from": None,
            }}


def t10_done_recs(uid):
    """The done op's wire shape for uid: Event fact + Note fact (the
    pair halves) + the Task retire. The note's contained_by targets the
    uid as an ENTITY ref — the same grammar note_rec() uses."""
    iso = isodatetime.now()
    event = {"internal_uuid": "%s::%s" % (uid, DAY), "type": "Event",
             "op": "create", "payload": {
                 "data": {"source_id": uid, "title": "one-window task",
                          "kind": "task"},
                 "metadata": {"source": APP, "day": DAY,
                              "status": "completed", "resolved_at": iso},
                 "canonical_at": iso}}
    note = {"internal_uuid": "%s::%s::note" % (uid, DAY), "type": "Note",
            "op": "create", "payload": {
                "data": {"description": "completion note for " + uid},
                "metadata": {"source": APP, "task_source_id": uid,
                             "note_version": 1},
                "relations": [{"relation_type": "contained_by",
                               "target": uid, "target_type": "entity"}]}}
    retire = {"internal_uuid": uid, "type": "Task", "op": "retire",
              "payload": {}}
    return event, note, retire


def t10_soil_notes_for(uid):
    return soil(
        "SELECT COUNT(*) AS n FROM item WHERE _type='Note' AND "
        "json_extract(metadata,'$.task_source_id')=?", (uid,))[0]["n"]


def t10_soil_events_for(uid):
    return soil(
        "SELECT COUNT(*) AS n FROM item WHERE _type='Event' AND "
        "json_extract(data,'$.source_id')=?", (uid,))[0]["n"]


def t10_core_tasks_for(uid):
    return core(
        "SELECT uuid, superseded_by FROM entity WHERE type='Task' AND "
        "json_extract(data,'$.source_id')=?", (uid,))


def t10_no_rejects(label, statuses):
    check(label + ": no terminal rejects (no dead letters)", [],
          [s for s in statuses if s == "rejected"])


# ------------------------------------------------- 9. happy path (healed)
# ONE batch [create, pair, retire]: the retired buggy wire became
# [create, pair, retire] on the tada half; the entity lane's in-batch
# overlay resolves the retire in the SAME batch, while the fact pass —
# which cannot see in-batch entity mints — defers the Note half ONE
# batch (README trap). One re-flush heals the pair. Convergent
# conversion: Event fact + Note fact applied, Task superseded, no dead
# letter anywhere.
UID_H = "e2e-window-1"
event_h, note_h, retire_h = t10_done_recs(UID_H)
create_h = t10_task_rec(UID_H, "one-window happy path")
batch_h = [create_h, event_h, note_h, retire_h]
z, nb = drain_zipped_raw("e2e-w1", batch_h, key)
byte_log.append(("w1 batch [create,pair,retire]", nb))
r_create, r_event, r_note, r_retire = [r for _, r in z]
check("w1: create mapped", "mapped", r_create["status"])
task_h = r_create["global_uuid"]
task_h_plain = task_h.replace("core_", "", 1)
check("w1: Event half applied (fact lane, no relations to resolve)",
      "mapped", r_event["status"])
check("w1: Note half defers ONE batch (in-batch mint invisible to "
      "the fact pass — README trap)",
      ("deferred", "relation target not yet drained: " + UID_H),
      (r_note["status"], r_note["reason"]))
check("w1: retire resolves in the SAME batch (entity lane in-batch "
      "overlay — no unmapped window)",
      ("mapped", task_h), (r_retire["status"], r_retire["global_uuid"]))
h_rows = t10_core_tasks_for(UID_H)
check("w1: exactly one Task entity in core", 1, len(h_rows))
check("w1: Task superseded in core", True, h_rows[0]["superseded_by"] is not None)
check("w1: Task core uuid == the create's global_uuid", task_h_plain,
      h_rows[0]["uuid"])
check("w1: Event fact present in soil", 1, t10_soil_events_for(UID_H))
# the client journal replay: the pair halves re-flush alone
z, nb = drain_zipped_raw("e2e-w1-flush2", [event_h, note_h], key)
byte_log.append(("w1 pair re-flush", nb))
r_event2, r_note2 = [r for _, r in z]
check("w1 flush2: Event half duplicate", "duplicate", r_event2["status"])
check("w1 flush2: Note half resolves (retired-target fallback)",
      "mapped", r_note2["status"])
note_h_uuid = r_note2["global_uuid"]
check("w1 flush2: note edge -> retired task (item->entity, plain)",
      [(note_h_uuid, "item", task_h_plain, "entity")], edges(note_h_uuid))
check("w1 flush2: the retired Task did not mint a twin", 1,
      len(t10_core_tasks_for(UID_H)))
t10_no_rejects("w1", [r["status"] for _, r in z] +
               [r_create["status"], r_event["status"], r_note["status"],
                r_retire["status"]])

# ---------------------------------------- 10. legacy buggy shape (incident)
# The 12-30 incident wire: batch [pair, retire] with NO create anywhere.
# Before the fix the retire terminal-rejected ("retire for unknown
# internal uuid") and the conversion half-applied forever; the api half
# of the fix DEFERS it into the #35 ledger instead.
UID_L = "e2e-legacy-1"
event_l, note_l, retire_l = t10_done_recs(UID_L)
z, nb = drain_zipped_raw("e2e-l1", [event_l, note_l, retire_l], key)
byte_log.append(("l1 incident batch [pair,retire]", nb))
r_event, r_note, r_retire = [r for _, r in z]
check("l1: Event half applied (incident-pinned: the fact survives)",
      "mapped", r_event["status"])
print("      l1 pair halves as observed: event=%s note=%s"
      % (r_event["status"], r_note["status"]))
check("l1: Note half non-terminal (verdict logged, not over-pinned)",
      True, r_note["status"] in ("mapped", "deferred", "duplicate"))
check("l1: retire DEFERS on first flush — NOT a terminal reject "
      "(api half of the fix)",
      ("deferred", "relation target not yet drained: " + UID_L),
      (r_retire["status"], r_retire["reason"]))
check("l1: no Note minted by the deferred record", 0,
      t10_soil_notes_for(UID_L))
check("l1: no Task entity minted", 0, len(t10_core_tasks_for(UID_L)))

# ------------------------------------------------------ 11. heal (create)
# The create lands (whenever the composer's trigger finally enqueues
# it), then the client journal replays the SAME pair + retire records.
UID_L_CREATE = t10_task_rec(UID_L, "one-window legacy shape")
z, nb = drain_zipped_raw("e2e-l1-heal", [UID_L_CREATE], key)
byte_log.append(("l1 heal batch [create]", nb))
r_heal_create = z[0][1]
check("l1 heal: create mapped", "mapped", r_heal_create["status"])
task_l = r_heal_create["global_uuid"]
task_l_plain = task_l.replace("core_", "", 1)
z, nb = drain_zipped_raw("e2e-l1-replay", [event_l, note_l, retire_l], key)
byte_log.append(("l1 pair+retire journal replay", nb))
r_event3, r_note3, r_retire3 = [r for _, r in z]
check("l1 replay: Event half duplicate (settled in the incident batch)",
      "duplicate", r_event3["status"])
check("l1 replay: Note half resolves now that the create drained",
      "mapped", r_note3["status"])
note_l_uuid = r_note3["global_uuid"]
check("l1 replay: retire resolves as the supersede",
      ("mapped", task_l), (r_retire3["status"], r_retire3["global_uuid"]))
l_rows = t10_core_tasks_for(UID_L)
check("l1 end state: exactly one Task, superseded", 1, len(l_rows))
check("l1 end state: superseded_by set", True,
      l_rows[0]["superseded_by"] is not None)
check("l1 end state: Task uuid == the healing create's global_uuid",
      task_l_plain, l_rows[0]["uuid"])
check("l1 end state: Event fact present", 1, t10_soil_events_for(UID_L))
check("l1 end state: Note fact present with edge -> the (retired) task",
      [(note_l_uuid, "item", task_l_plain, "entity")], edges(note_l_uuid))
t10_no_rejects("l1+heal", [r_event["status"], r_note["status"],
                           r_retire["status"], r_heal_create["status"],
                           r_event3["status"], r_note3["status"],
                           r_retire3["status"]])

# --------------------------------------- 12. ledger threshold (ghost guard)
# A fresh uid, [pair, retire] with NO create EVER: the retire's defer is
# correct but never resolves. The #35 ledger counts consecutive flushes
# on the same record (app + internal_uuid + payload hash) and converts
# to a terminal rejected past the threshold — the forever-ghost
# protection must survive the new defer.
UID_G = "e2e-ghost-1"
event_g, note_g, retire_g = t10_done_recs(UID_G)
z, nb = drain_zipped_raw("e2e-g1", [event_g, note_g, retire_g], key)
byte_log.append(("g1 ghost batch [pair,retire] (flush 1)", nb))
r_event, r_note, r_retire = [r for _, r in z]
check("g1: retire defers (flush 1 of %d)" % THRESHOLD,
      ("deferred", "relation target not yet drained: " + UID_G),
      (r_retire["status"], r_retire["reason"]))
ghost = [(1, r_retire["status"], r_retire["reason"], nb)]
for i in range(2, THRESHOLD + 2):
    z, nb = drain_zipped_raw("e2e-g%d" % i, [retire_g], key)
    r = z[0][1]
    ghost.append((i, r["status"], r.get("reason"), nb))
    byte_log.append(("g1 retire re-flush %d" % i, nb))
g_statuses = [s for _, s, _, _ in ghost]
# Flushes 1..threshold-1 defer; flush #threshold converts (the ledger
# counts the first flush as 1 and converts at count >= threshold); the
# entry is deleted on conversion, so flush #threshold+1 starts a fresh
# count and defers again (in-memory ledger reset — observed, code-pinned
# at drain.py's ledger block).
expected_g = ["deferred"] * (THRESHOLD - 1) + ["rejected", "deferred"]
check("g1: verdict sequence over %d flushes (defer ×%d → terminal "
      "reject at threshold → reset)" % (THRESHOLD + 1, THRESHOLD - 1),
      expected_g, g_statuses)
check("g1: terminal reason is the #35 forever-ghost string",
      "relation target never drained after repeated flushes: " + UID_G,
      ghost[THRESHOLD - 1][2])
check("g1: the ghost never minted a Task", 0, len(t10_core_tasks_for(UID_G)))
t10_no_rejects("g1 non-ledger records", [r_event["status"], r_note["status"]])

# ===========================================================================
# tada#11 clearing leg — the relation-removal clear (the api#119 wire op;
# amended P2: clearing = delete the note→task edge, NO empty successor).
# REQUIRES the api#119 op DEPLOYED — the parent runs this leg after the api
# restart; the tada slice only writes + commits the extension. Fresh uid
# throughout: edit → drain → the head resolves; clear → drain → the note
# FACT stays live but its edge is gone (the scoped /mg fact read echoes it
# edge-less — exactly what the client's §6 edge gate + cleared registry
# filter on, so the item's notes read blank); replay → duplicate, no
# write; re-add → a FRESH version uuid (the deterministic-uuid guard: a
# blind v1 re-mint would be answered duplicate forever); a second clear
# rides the new N.
# ===========================================================================
UID_CL = "e2e-clear-1"
res = drain("e2e-cl0", [t10_task_rec(UID_CL, "clearing task")])
check("cl: task create mapped", "mapped", res[UID_CL]["status"])
task_cl = res[UID_CL]["global_uuid"]
task_cl_plain = task_cl.replace("core_", "", 1)


def cl_note_rec(version, text, target, supersedes=None):
    iuid = UID_CL + "::note" if version == 1 else "%s::note::v%d" % (UID_CL, version)
    payload = {
        "data": {"description": text},
        "metadata": {"source": APP, "task_source_id": UID_CL,
                     "note_version": version},
        "relations": [{"relation_type": "contained_by", "target": target,
                       "target_type": "entity"}],
    }
    if supersedes:
        payload["supersedes"] = supersedes
    return {"internal_uuid": iuid, "type": "Note", "op": "create",
            "payload": payload}


# the edit: the v1 head resolves with the live-phase edge grammar
res = drain("e2e-cl1", [cl_note_rec(1, "the clear me note", UID_CL)])
check("cl: note v1 mapped", "mapped", res[UID_CL + "::note"]["status"])
note_cl = res[UID_CL + "::note"]["global_uuid"]
check("cl: v1 edge item->entity",
      [(note_cl, "item", task_cl_plain, "entity")], edges(note_cl))

# THE CLEAR: the Relation/remove record exactly as the client lane emits it
# (source = the cleared head's read-through-remap ref = its drained soil_
# global; from_target = the entity's core_ ref)
remove_rec = {"internal_uuid": UID_CL + "::note::v1::remove",
              "type": "Relation", "op": "remove", "payload": {
                  "relation_type": "contained_by",
                  "source": note_cl,
                  "from_target": task_cl}}
res = drain("e2e-cl2", [remove_rec])
cl_remove = res[UID_CL + "::note::v1::remove"]
print("      cl remove verdict: %s (global_uuid=%r)"
      % (cl_remove["status"], cl_remove.get("global_uuid")))
check("cl: remove mapped (the api#119 op answers)", "mapped",
      cl_remove["status"])
check("cl: the edge is GONE", [], edges(note_cl))
check("cl: the note fact is STILL LIVE (unlinked, not retired — "
      "superseded_by IS NULL, text + version intact)",
      [(None, "the clear me note", 1, UID_CL)],
      [(n["superseded_by"], n["text"], n["ver"], n["tsi"])
       for n in notes() if n["tsi"] == UID_CL])

# the scoped /mg fact read — the client §6 read's input: the cleared note
# still surfaces (live) but echoes NO contained_by edge, so the client's
# edge gate + registry read the item's notes BLANK
status, body = post("/mg", {"op": "query", "target_type": "fact",
                            "type": "Note", "count": 50}, auth)
check("cl: fact query 200", 200, status)
cl_rows = [r for r in body["result"]["results"] if r["uuid"] == note_cl]
check("cl: the cleared note still surfaces in the scoped live answer "
      "(the fact is live)", 1, len(cl_rows))
cl_rels = []
if cl_rows:
    cl_rels = [(e["relation_type"], e["target"])
               for e in (cl_rows[0].get("relations") or [])]
check("cl: the scoped read echoes NO contained_by edge (the §6 gate "
      "reads the item's notes blank)", [], cl_rels)

# replay: existence-based idempotency — duplicate, and still no write
res = drain("e2e-cl2", [remove_rec])
check("cl replay: remove duplicate (no write)", "duplicate",
      res[UID_CL + "::note::v1::remove"]["status"])
check("cl replay: still no edge", [], edges(note_cl))

# the re-add: a FRESH version uuid (the deterministic-uuid corruption
# guard), then a second clear at the NEW N
res = drain("e2e-cl3", [cl_note_rec(2, "the note returns", task_cl,
                                    supersedes=note_cl)])
check("cl re-add: v2 minted fresh (a blind v1 re-mint would be answered "
      "duplicate forever)", "mapped", res[UID_CL + "::note::v2"]["status"])
note_cl2 = res[UID_CL + "::note::v2"]["global_uuid"]
check("cl re-add: edge restored",
      [(note_cl2, "item", task_cl_plain, "entity")], edges(note_cl2))
remove2 = {"internal_uuid": UID_CL + "::note::v2::remove",
           "type": "Relation", "op": "remove", "payload": {
               "relation_type": "contained_by",
               "source": note_cl2,
               "from_target": task_cl}}
res = drain("e2e-cl4", [remove2])
check("cl clear-2: mapped at the NEW N (clear→re-add→clear gets a fresh "
      "identity each time)", "mapped",
      res[UID_CL + "::note::v2::remove"]["status"])
check("cl clear-2: edge gone again", [], edges(note_cl2))

print()
print("tada#10 drain response byte counts:")
for label, n in byte_log:
    print("  %-42s %5d B" % (label, n))

print()
print("E2E RESULT:", "ALL PASS" if not failures else "FAILURES: %d %s" % (len(failures), failures))
sys.exit(1 if failures else 0)

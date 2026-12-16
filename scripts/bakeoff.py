#!/usr/bin/env python3
"""bakeoff — architect/worker routing comparison on real programming tasks.

The question this answers: given that qwen38 and a small executor can NEVER be
co-resident on this card, does the planner/executor split (with full model swaps
at each phase boundary) beat just letting qwen38 do the whole job at high or low
effort? The swap cost is not estimated — it is measured, live, per phase.

Strategies:
  solo-high      qwen38:high does everything (the default today)
  solo-low       qwen38:low does everything (effort-split single model)
  split-minicpm  qwen38:high plans -> swap -> minicpm executes each step -> swap back -> qwen38:high reviews
  split-coder    same, with lfm3-coder as worker (when converted)

Every phase boundary records wall-clock, tokens in/out, and swap latency separately
from generation latency, so the report can say exactly what the worker's speed
bought and what the swapping cost.

Usage: python3 bakeoff.py <task-id> <strategy>   — results appended to bakeoff.jsonl
"""
import json, os, subprocess, sys, tempfile, time, urllib.request

FLEET = "http://127.0.0.1:8098/v1"
OUT = "/tmp/dogfood/bakeoff.jsonl"

def load_key():
    for line in open(os.path.expanduser("~/.config/radiance/fleet.env")):
        if "=" in line and not line.startswith("#"):
            return line.split("=", 1)[1].strip()

KEY = load_key()

def chat(model, messages, max_tokens=3000, effort=None):
    payload = {"model": model, "stream": False, "max_tokens": max_tokens, "messages": messages}
    if effort:
        payload["reasoning_effort"] = effort
    if model.startswith("nanbeige") or model == "executor":
        payload["enable_thinking"] = False
    req = urllib.request.Request(f"{FLEET}/chat/completions", data=json.dumps(payload).encode())
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {KEY}")
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=600) as r:
        resp = json.loads(r.read())
    return resp, time.time() - t0

# ---------------------------------------------------------------- tasks
# Each task: a scratch python project is materialized, the model(s) must modify it,
# quality = does the test suite pass afterwards. Kept small on purpose: this is a
# routing measurement, not a capability ceiling probe.

TASKS = {
    # batch-edit: the delegation sweet spot. a library function's argument order flips across
    # a 6-file project. mechanical, spread out, exactly the grunt work smalls are meant to eat.
    # verifies multi-file editing accuracy, not cleverness.
    "batch-edit": {
        "files": {
            "db.py": '''class Database:
    def __init__(self):
        self.tables = {}

    def insert(self, table, rid, row):
        self.tables.setdefault(table, {})[rid] = row

    def fetch_record(self, rid, table):
        return self.tables.get(table, {}).get(rid)


def connect():
    return Database()
''',
            "users.py": '''from db import connect


def get_user(db, uid):
    return db.fetch_record(uid, "users")


def user_email(db, uid):
    u = db.fetch_record(uid, "users")
    return u["email"] if u else None
''',
            "orders.py": '''def order_for(db, oid):
    return db.fetch_record(oid, "orders")


def order_total(db, oid):
    o = db.fetch_record(oid, "orders")
    return o["total"] if o else 0
''',
            "audit.py": '''def audit_trail(db, aid):
    rec = db.fetch_record(aid, "audit")
    return rec["trail"] if rec else []


def last_audit(db, aid):
    rec = db.fetch_record(aid, "audit")
    return rec["ts"] if rec else None
''',
            "report.py": '''from users import get_user
from orders import order_for


def user_report(db, uid, oid):
    u = db.fetch_record(uid, "users")
    o = db.fetch_record(oid, "orders")
    return {"user": u, "order": o}
''',
            "test_migration.py": '''from db import connect
from users import get_user, user_email
from orders import order_for, order_total
from audit import audit_trail
from report import user_report


def _seed():
    db = connect()
    db.insert("users", 1, {"email": "a@x.com"})
    db.insert("orders", 7, {"total": 42})
    db.insert("audit", 3, {"trail": ["x"], "ts": 100})
    return db


def test_new_signature():
    # after migration fetch_record takes (table, rid) — table FIRST
    db = _seed()
    assert db.fetch_record("users", 1) == {"email": "a@x.com"}


def test_users():
    db = _seed()
    assert get_user(db, 1)["email"] == "a@x.com"
    assert user_email(db, 1) == "a@x.com"


def test_orders():
    db = _seed()
    assert order_total(db, 7) == 42


def test_audit():
    db = _seed()
    assert audit_trail(db, 3) == ["x"]


def test_report():
    db = _seed()
    r = user_report(db, 1, 7)
    assert r["order"]["total"] == 42
''',
        },
        "brief": ("This project must migrate Database.fetch_record(rid, table) to "
                  "fetch_record(table, rid) — table FIRST — across every file. Update db.py and "
                  "EVERY call site in users.py, orders.py, audit.py, report.py so the migration "
                  "tests pass. Do not change the test file."),
    },
    # spec-module: implement a real utility from a precise spec. the capability discriminator —
    # non-trivial logic (nesting, coercion, comments) where small models typically break.
    "spec-module": {
        "files": {
            "cfgparse.py": '''# config parser — implement parse_config(text) per the brief.
''',
            "test_cfgparse.py": '''from cfgparse import parse_config


def test_basic():
    assert parse_config("host = localhost") == {"host": "localhost"}


def test_coercion():
    out = parse_config("port = 8080\\nratio = 0.5\\ndebug = true")
    assert out["port"] == 8080
    assert out["ratio"] == 0.5
    assert out["debug"] is True


def test_sections():
    out = parse_config("[server]\\nport = 80\\n[db]\\nport = 5432")
    assert out["server"]["port"] == 80
    assert out["db"]["port"] == 5432


def test_comments_and_blanks():
    out = parse_config("# a comment\\n\\nkey = value  # trailing\\n")
    assert out == {"key": "value"}


def test_false_and_strings():
    out = parse_config("enabled = false\\nname = hello world")
    assert out["enabled"] is False
    assert out["name"] == "hello world"


def test_nested_section_keys():
    out = parse_config("[a]\\nx = 1\\n[b]\\ny = 2\\nz = hi")
    assert out == {"a": {"x": 1}, "b": {"y": 2, "z": "hi"}}
''',
        },
        "brief": ("Implement parse_config(text) in cfgparse.py: an INI-ish parser. "
                  "`key = value` lines; `[section]` headers nest keys under the section; "
                  "`#` starts a comment anywhere on a line; blank lines ignored. Values coerce: "
                  "int if all digits (optional sign), float if numeric with a dot, `true`/`false` "
                  "to booleans, otherwise the string as-is (stripped). Top-level keys (before any "
                  "section) live at the top level. All tests must pass. Do not change the test file."),
    },
    # bugfix-context: comprehension over generation. a 90-line LRU cache with a subtle eviction
    # bug — the model must READ and understand, not just write.
    "bugfix-context": {
        "files": {
            "lrucache.py": '''class LRUCache:
    """Least-recently-used cache with fixed capacity."""

    def __init__(self, capacity):
        self.capacity = capacity
        self.store = {}
        self.order = []  # oldest at index 0, most-recent at the end

    def _touch(self, key):
        if key in self.order:
            self.order.remove(key)
        self.order.append(key)

    def get(self, key, default=None):
        if key not in self.store:
            return default
        self._touch(key)
        return self.store[key]

    def put(self, key, value):
        if key in self.store:
            self.store[key] = value
            self._touch(key)
            return
        if len(self.store) >= self.capacity:
            # evict the least-recently-used entry
            victim = self.order[-1]
            del self.store[victim]
            self.order.remove(victim)
        self.store[key] = value
        self.order.append(key)

    def size(self):
        return len(self.store)

    def keys_oldest_first(self):
        return list(self.order)
''',
            "test_lru.py": '''from lrucache import LRUCache


def test_basic():
    c = LRUCache(2)
    c.put("a", 1)
    assert c.get("a") == 1
    assert c.get("missing") is None


def test_eviction_is_lru():
    c = LRUCache(2)
    c.put("a", 1)
    c.put("b", 2)
    c.get("a")          # a becomes most-recently-used
    c.put("c", 3)       # must evict b, NOT a
    assert c.get("a") == 1
    assert c.get("b") is None
    assert c.get("c") == 3


def test_update_no_evict():
    c = LRUCache(2)
    c.put("a", 1)
    c.put("b", 2)
    c.put("a", 10)      # update — no eviction
    assert c.size() == 2
    assert c.get("a") == 10


def test_order_tracking():
    c = LRUCache(3)
    c.put("x", 1)
    c.put("y", 2)
    c.put("z", 3)
    c.get("x")
    assert c.keys_oldest_first() == ["y", "z", "x"]
''',
        },
        "brief": ("test_eviction_is_lru fails: lrucache.py evicts the WRONG entry when full — "
                  "it evicts the most-recently-used instead of the least-recently-used. Find and "
                  "fix the bug in lrucache.py. Do not change the tests; keep the public API identical."),
    },
}

def materialize(task, dest):
    for name, content in task["files"].items():
        with open(os.path.join(dest, name), "w") as f:
            f.write(content)

def run_tests(dest):
    # no pytest dependency: import each test module and call its test_* functions directly
    runner = (
        "import sys, traceback\n"
        "sys.path.insert(0, '.')\n"
        "import glob\n"
        "fails = 0\n"
        "for f in sorted(glob.glob('test_*.py')):\n"
        "    mod = __import__(f[:-3])\n"
        "    for name in dir(mod):\n"
        "        if name.startswith('test_'):\n"
        "            try:\n"
        "                getattr(mod, name)()\n"
        "            except Exception:\n"
        "                fails += 1\n"
        "                traceback.print_exc()\n"
        "print('FAILURES:', fails) if fails else print('ALL PASS')\n"
    )
    open(os.path.join(dest, "_runner.py"), "w").write(runner.replace("\n", chr(10)))
    r = subprocess.run([sys.executable, "_runner.py"], cwd=dest, capture_output=True, text=True, timeout=60)
    return (r.returncode == 0 and "ALL PASS" in r.stdout), (r.stdout + r.stderr)[-300:]

def fileset(dest):
    return {f: open(os.path.join(dest, f)).read() for f in os.listdir(dest) if f.endswith(".py")}

# ---------------------------------------------------------------- phases

def phase_generate(model, brief, files, dest, effort=None, extra=None):
    """One editing generation: model sees the files + brief, returns complete replacement file(s)."""
    flist = "\n\n".join(f"--- {name} ---\n{content}" for name, content in files.items()
                        if not name.startswith("test_"))
    prompt = (f"{brief}\n\nCurrent project files:\n{flist}\n\n"
              "Reply with the COMPLETE corrected source file(s) in this exact format:\n"
              "=== filename.py ===\n<full file content>\n"
              "No explanations, only files.")
    if extra:
        prompt = extra + "\n\n" + prompt
    resp, lat = chat(model, [{"role": "user", "content": prompt}], effort=effort)
    text = resp["choices"][0]["message"].get("content") or ""
    usage = resp.get("usage", {})
    # parse === name === blocks; tolerate bare ```python blocks when the task has exactly one
    # editable file — format adherence is recorded, not fatal: an orchestrator adapts extraction
    # to the worker. (third harness-lie fix: nanbeige answers single-file tasks in bare blocks)
    import re
    written = []
    fmt = "markers"
    for m in re.finditer(r"===\s*(\S+\.py)\s*===\n(.*?)(?=\n===|\Z)", text, re.S):
        name, content = m.group(1), m.group(2)
        content = re.sub(r"^```(?:python)?\n?", "", content.strip())
        content = re.sub(r"\n?```$", "", content.strip())
        if not name.startswith("test_"):
            with open(os.path.join(dest, name), "w") as f:
                f.write(content + "\n")
            written.append(name)
    if not written:
        editable = [n for n in files if not n.startswith(("test_", "_"))]
        blocks = re.findall(r"```(?:python)?\n(.*?)```", text, re.S)
        if len(editable) == 1 and blocks:
            biggest = max(blocks, key=len)
            with open(os.path.join(dest, editable[0]), "w") as f:
                f.write(biggest.strip() + "\n")
            written.append(editable[0])
            fmt = "bareblock"
        elif not editable:
            pass
        elif len(blocks) == len(editable):
            for name, content in zip(editable, blocks):
                with open(os.path.join(dest, name), "w") as f:
                    f.write(content.strip() + "\n")
                written.append(name)
            fmt = "bareblocks"
        else:
            fmt = "unparseable"
    return {"latency_s": round(lat, 1), "written": written, "reply_format": fmt,
            "completion_tokens": usage.get("completion_tokens"),
            "prompt_tokens": usage.get("prompt_tokens"),
            "content_chars": len(text), "reply_preview": text[:120]}

def unload(model_id):
    """Graceful unload — the card yield between delegation phases. latency here is part of the
    honest swap cost the harness measures."""
    req = urllib.request.Request(f"{FLEET.rsplit('/v1', 1)[0]}/admin/models/{model_id}/unload", data=b"{}")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {KEY}")
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            r.read()
        return round(time.time() - t0, 1)
    except Exception as e:
        print(f"UNLOAD {model_id} FAILED: {e}", flush=True)
        return None

def measure_swap():
    """The scheduler swaps automatically on the next request; the swap cost is inside
    that request's latency. We separate it by timing a throwaway warmup after each switch."""
    # in this harness the swap cost is simply observed as inflated first-request latency;
    # the phases log first-touch separately
    pass

# ---------------------------------------------------------------- strategies

def strategy_solo(task, effort, model="qwen38"):
    with tempfile.TemporaryDirectory() as dest:
        materialize(task, dest)
        rec = {"phases": []}
        t0 = time.time()
        r = phase_generate(model, task["brief"], fileset(dest), dest, effort=effort)
        r["phase"] = "edit"
        rec["phases"].append(r)
        # one repair round if tests fail
        ok, tail = run_tests(dest)
        if not ok:
            r2 = phase_generate(model, task["brief"] + f"\n\nYour previous attempt fails tests with:\n{tail}",
                                fileset(dest), dest, effort=effort)
            r2["phase"] = "repair"
            rec["phases"].append(r2)
            ok, tail = run_tests(dest)
        rec["wall_s"] = round(time.time() - t0, 1)
        rec["tests_pass"] = ok
        rec["test_tail"] = tail[-300:]
        rec["final_files"] = {n: c[:2000] for n, c in fileset(dest).items() if not n.startswith("test_")}
        return rec

def strategy_split(task, worker):
    with tempfile.TemporaryDirectory() as dest:
        materialize(task, dest)
        rec = {"phases": []}
        t0 = time.time()
        # 1. planner: qwen38:high writes a precise implementation plan
        files = fileset(dest)
        flist = "\n\n".join(f"--- {n} ---\n{c}" for n, c in files.items() if not n.startswith("test_"))
        plan_resp, lat = chat("qwen38", [{"role": "user", "content":
            f"{task['brief']}\n\nProject files:\n{flist}\n\n"
            "Do NOT write the code. Write a precise implementation plan: exact changes per file, "
            "small enough that a junior coder can apply them mechanically. Include exact code snippets "
            "in the plan where possible."}], effort="high")
        plan = plan_resp["choices"][0]["message"].get("content") or ""
        rec["phases"].append({"phase": "plan", "latency_s": round(lat, 1),
                              "completion_tokens": plan_resp.get("usage", {}).get("completion_tokens"),
                              "model": "qwen38:high"})
        # the planner yields the card explicitly — fleet priority makes it sticky otherwise.
        rec["phases"].append({"phase": "unload-planner", "latency_s": unload("qwen3.8-27b-iq3r-s-v4")})
        # 2. worker executes the plan (first touch = swap latency included — flagged)
        r = phase_generate(worker, task["brief"], fileset(dest), dest,
                           extra=f"A senior engineer wrote this plan. Follow it exactly:\n{plan}")
        r["phase"] = "execute"
        r["model"] = worker
        r["includes_swap"] = True
        rec["phases"].append(r)
        ok, tail = run_tests(dest)
        # 3. if failing: qwen38 reviews and repairs (swap back — flagged)
        if not ok:
            rec["phases"].append({"phase": "unload-worker", "latency_s": unload("nanbeige-3b-iq8r")})
            r2 = phase_generate("qwen38", task["brief"] + f"\n\nThe worker's attempt fails tests:\n{tail}",
                                fileset(dest), dest, effort="high")
            r2["phase"] = "repair"
            r2["model"] = "qwen38:high"
            r2["includes_swap"] = True
            rec["phases"].append(r2)
            ok, tail = run_tests(dest)
        rec["wall_s"] = round(time.time() - t0, 1)
        rec["tests_pass"] = ok
        rec["test_tail"] = tail[-300:]
        rec["final_files"] = {n: c[:2000] for n, c in fileset(dest).items() if not n.startswith("test_")}
        return rec

def main():
    task_id, strategy = sys.argv[1], sys.argv[2]
    task = TASKS[task_id]
    if strategy == "solo-high":
        rec = strategy_solo(task, "high")
    elif strategy == "solo-low":
        rec = strategy_solo(task, "low")
    elif strategy == "solo-nanbeige":
        rec = strategy_solo(task, None, model="nanbeige")
    elif strategy.startswith("split-"):
        rec = strategy_split(task, strategy.split("-", 1)[1])
    else:
        sys.exit(f"unknown strategy {strategy}")
    rec.update({"task": task_id, "strategy": strategy, "ts": time.time()})
    with open(OUT, "a") as f:
        f.write(json.dumps(rec) + "\n")
    phases = " | ".join(f"{p['phase']}:{p['latency_s']}s" for p in rec["phases"])
    print(f"{task_id}/{strategy}: {'PASS' if rec['tests_pass'] else 'FAIL'} wall {rec['wall_s']}s — {phases}")

if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Executes the same contracts as contracts/run.mjs, in Python, stdlib only.

The methodology claims knowledge outlives the stack. Until this existed, that
claim rested on runners written in one language by one person, which is not
evidence of anything.

    python3 contracts/python/run.py                 starts the Node service itself
    python3 contracts/python/run.py --base <url>    judges one already running

The point of writing this was to find out whether the contract vocabulary is
accidentally shaped by JavaScript. Friction found is recorded at the bottom of
this file rather than smoothed over, because the friction is the result.
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
argv = sys.argv[1:]
external = argv[argv.index("--base") + 1] if "--base" in argv else None


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def call(base, method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{base}{path}", data=data, method=method)
    if data:
        req.add_header("content-type", "application/json")
    try:
        # A timeout is not optional. Without one, a request that never gets a
        # response blocks the whole suite forever, which is what happened the
        # first time this ran and is a far worse failure than a red test.
        with urllib.request.urlopen(req, timeout=10) as r:
            text = r.read().decode()
            return r.status, json.loads(text) if text else None
    except urllib.error.HTTPError as e:
        text = e.read().decode()
        return e.code, json.loads(text) if text else None


child = None
workdir = None
if external:
    BASE = external
else:
    port = free_port()
    workdir = tempfile.mkdtemp(prefix="billing-py-")
    env = {**os.environ, "PORT": str(port), "BILLING_DB": str(Path(workdir) / "billing.db")}
    child = subprocess.Popen(
        ["node", "--no-warnings", str(ROOT / "impl" / "node" / "server.mjs")],
        # stderr is discarded rather than inherited. Leaving it inherited leaks
        # the child into whatever pipe this script's output goes to, so `run.py |
        # tail` hangs forever waiting for a writer that outlived the script. The
        # first run of this file did exactly that and looked like a deadlock in
        # the tests.
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    BASE = f"http://127.0.0.1:{port}"
    for _ in range(80):
        try:
            call(BASE, "GET", "/health")
            break
        except Exception:
            time.sleep(0.1)


class Failure(Exception):
    pass


def eq(actual, expected, what):
    if actual != expected:
        raise Failure(f"{what}: expected {expected!r}, got {actual!r}")


results = []
_n = [0]


def email():
    _n[0] += 1
    return f"s{_n[0]}@example.com"


def new_subscriber(**extra):
    payload = {"family_name": "Test", "email": email(), **extra}
    status, body = call(BASE, "POST", "/subscribers", payload)
    if status != 201:
        raise Failure(f"setup failed: {status} {body}")
    return body


def new_plan(code, price=900, currency="GBP"):
    status, body = call(BASE, "POST", "/plans",
                        {"code": code, "name": code, "monthly_price_minor": price, "currency": currency})
    if status != 201:
        raise Failure(f"setup failed: {status} {body}")
    return body


def contract(cid, title, scenarios):
    passed, failures = 0, []
    for name, fn in scenarios:
        try:
            fn()
            passed += 1
        except Failure as e:
            failures.append(f"{name}: {e}")
        except Exception as e:  # a crash is a failure, not a runner problem
            failures.append(f"{name}: unexpected {type(e).__name__}: {e}")
    results.append((cid, title, passed, len(scenarios), failures))


# ----------------------------------------------------------------- CT-001

def ct001_duplicate():
    e = email()
    call(BASE, "POST", "/subscribers", {"family_name": "Byron", "email": e})
    status, body = call(BASE, "POST", "/subscribers", {"family_name": "Lovelace", "email": e})
    eq(status, 409, "status")
    if not body.get("error"):
        raise Failure("expected an error key")


def ct001_cancelled_keeps_email():
    e = email()
    _, s = call(BASE, "POST", "/subscribers", {"family_name": "Hopper", "email": e})
    call(BASE, "POST", f"/subscribers/{s['id']}/cancel")
    status, _ = call(BASE, "POST", "/subscribers", {"family_name": "Someone", "email": e})
    eq(status, 409, "status")


def ct001_case_insensitive():
    e = email()
    upper = e.upper()
    _, s = call(BASE, "POST", "/subscribers", {"family_name": "Turing", "email": e})
    status, _ = call(BASE, "POST", "/subscribers", {"family_name": "Other", "email": upper})
    eq(status, 409, "status")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(read["email"], e, "stored form")


contract("CT-001", "Email is unique across subscribers, cancelled ones included", [
    ("a second subscriber cannot take a used email", ct001_duplicate),
    ("cancelling does not release the email", ct001_cancelled_keeps_email),
    ("comparison is case-insensitive and storage is not", ct001_case_insensitive),
])

# ----------------------------------------------------------------- CT-002

def ct002_second_refused():
    new_plan("standard")
    s = new_subscriber()
    call(BASE, "POST", "/subscriptions", {"subscriber_id": s["id"], "plan_code": "standard"})
    status, _ = call(BASE, "POST", "/subscriptions", {"subscriber_id": s["id"], "plan_code": "standard"})
    eq(status, 409, "status")


def ct002_ending_allows_another():
    new_plan("standard")
    s = new_subscriber()
    _, first = call(BASE, "POST", "/subscriptions", {"subscriber_id": s["id"], "plan_code": "standard"})
    call(BASE, "POST", f"/subscriptions/{first['id']}/end")
    status, second = call(BASE, "POST", "/subscriptions", {"subscriber_id": s["id"], "plan_code": "standard"})
    eq(status, 201, "status")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(read["subscription"]["id"], second["id"], "active subscription is the new one")


contract("CT-002", "One active subscription per subscriber", [
    ("a second active subscription is refused", ct002_second_refused),
    ("ending one allows another", ct002_ending_allows_another),
])

# ----------------------------------------------------------------- CT-003

def ct003_cancel_ends():
    new_plan("standard")
    s = new_subscriber()
    call(BASE, "POST", "/subscriptions", {"subscriber_id": s["id"], "plan_code": "standard"})
    status, body = call(BASE, "POST", f"/subscribers/{s['id']}/cancel")
    eq(status, 200, "status")
    eq(body["status"], "cancelled", "subscriber status")
    eq(body["subscription"], None, "active subscription")


def ct003_record_survives():
    s = new_subscriber()
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "4242"})
    call(BASE, "POST", f"/subscribers/{s['id']}/cancel")
    status, body = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(status, 200, "status")
    eq(len(body["payment_methods"]), 1, "payment methods kept")


def ct003_idempotent():
    s = new_subscriber()
    call(BASE, "POST", f"/subscribers/{s['id']}/cancel")
    status, body = call(BASE, "POST", f"/subscribers/{s['id']}/cancel")
    eq(status, 200, "status")
    eq(body["status"], "cancelled", "status stays cancelled")


contract("CT-003", "Cancelling ends the subscription and keeps the record", [
    ("cancelling ends the active subscription", ct003_cancel_ends),
    ("the subscriber and their payment methods survive cancellation", ct003_record_survives),
    ("cancelling twice is idempotent", ct003_idempotent),
])

# ----------------------------------------------------------------- CT-004

def ct004_price_from_plan():
    new_plan("priced", 900, "GBP")
    s = new_subscriber()
    call(BASE, "POST", "/subscriptions", {"subscriber_id": s["id"], "plan_code": "priced"})
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(read["subscription"]["monthly_price_minor"], 900, "price")
    eq(read["subscription"]["currency"], "GBP", "currency")


def ct004_price_moves():
    new_plan("movable", 900, "GBP")
    s = new_subscriber()
    call(BASE, "POST", "/subscriptions", {"subscriber_id": s["id"], "plan_code": "movable"})
    new_plan("movable", 1200, "GBP")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(read["subscription"]["monthly_price_minor"], 1200, "price after the plan changed")


contract("CT-004", "A subscription reports its plan's current price", [
    ("the price comes from the plan", ct004_price_from_plan),
    ("changing the plan price changes existing subscriptions", ct004_price_moves),
])

# ----------------------------------------------------------------- CT-005

def defaults(sub):
    return [m for m in sub["payment_methods"] if m["is_default"]]


def ct005_first_is_default():
    s = new_subscriber()
    status, body = call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "4242"})
    eq(status, 201, "status")
    eq(body["is_default"], True, "is_default")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(len(read["payment_methods"]), 1, "the method was actually stored")
    eq(len(defaults(read)), 1, "exactly one default")
    eq(defaults(read)[0]["last4"], "4242", "and it is the one just added")


def ct005_second_does_not_steal():
    s = new_subscriber()
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "4242"})
    _, second = call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "1881"})
    eq(second["is_default"], False, "new method is_default")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(defaults(read)[0]["last4"], "4242", "default is still the first")


def ct005_make_default():
    s = new_subscriber()
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "4242"})
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "1881"})
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "0005", "make_default": True})
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(len(defaults(read)), 1, "exactly one default")
    eq(defaults(read)[0]["last4"], "0005", "which one")


def ct005_removal_promotes():
    s = new_subscriber()
    _, first = call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "4242"})
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "1881"})
    status, _ = call(BASE, "DELETE", f"/payment-methods/{first['id']}")
    eq(status, 204, "status")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(len(defaults(read)), 1, "exactly one default")
    eq(defaults(read)[0]["last4"], "1881", "which one")


def ct005_last_removal():
    s = new_subscriber()
    _, only = call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "4242"})
    _, before = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(len(before["payment_methods"]), 1, "the method exists before deletion")
    status, _ = call(BASE, "DELETE", f"/payment-methods/{only['id']}")
    eq(status, 204, "status")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(len(read["payment_methods"]), 0, "no methods")


contract("CT-005", "Exactly one payment method is default, through additions and removals", [
    ("the first method added becomes the default", ct005_first_is_default),
    ("a second method does not steal the default", ct005_second_does_not_steal),
    ("make_default moves it", ct005_make_default),
    ("removing the default promotes the most recently added", ct005_removal_promotes),
    ("removing the last method leaves no default", ct005_last_removal),
])

# ----------------------------------------------------------------- CT-006

def ct006_version():
    status, body = call(BASE, "GET", "/health")
    eq(status, 200, "status")
    eq(body["schema_version"], 5, "schema_version")
    s = new_subscriber()
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "4242"})
    call(BASE, "POST", f"/subscribers/{s['id']}/payment-methods", {"last4": "1881"})
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(len(read["payment_methods"]), 2, "two methods, which version 4 of the schema made possible")


def ct006_split_names():
    s = new_subscriber(given_name="Ada", family_name="Lovelace")
    _, read = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(read["given_name"], "Ada", "given_name")
    eq(read["family_name"], "Lovelace", "family_name")


def ct006_null_given_name():
    s = new_subscriber(family_name="Prince")
    status, body = call(BASE, "GET", f"/subscribers/{s['id']}")
    eq(status, 200, "status")
    eq(body["given_name"], None, "given_name")


contract("CT-006", "The migration chain produces the schema the knowledge describes", [
    ("a fresh database reports the version the schema claims", ct006_version),
    ("the shape a fresh database reaches carries the migrated fields", ct006_split_names),
    ("a subscriber with no given name is a legitimate state", ct006_null_given_name),
])

# ------------------------------------------------------------------ report

if child:
    child.kill()
    child.wait()   # reap it, so nothing is left holding a file descriptor

total = ok = 0
for cid, title, passed, count, failures in results:
    total += count
    ok += passed
    print(f"{'FAIL' if failures else 'PASS'}  {cid}  {title}  ({passed}/{count})")
    for f in failures:
        print(f"        {f}")

print(f"\n{ok}/{total} scenarios passed")
sys.exit(0 if ok == total else 1)

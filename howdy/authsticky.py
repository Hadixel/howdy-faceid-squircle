#!/usr/bin/env python3
"""Howdy auth state reporter for the Classic Glass Squircle overlay.

howdy-gtk runs this module as ``howdy-gtk --start-auth-ui`` from compare.py.
The actual popup is drawn by the GNOME Shell extension
``faceid-squircle@hadi.local`` in both the unlocked session and on the lock
screen, so this helper only translates Howdy's stdin protocol into a tiny
world-readable state file:

    /run/user/<uid>/faceid-ui-state.json
    {"state": "idle|scanning|success|fail|fingerprint|password|hidden",
     "ts": <unix time>, "pid": <pid>}

compare.py sends "R=success" / "R=fail" just before it exits and the extension
owns the result hold + disappear transition, so the helper may exit right
after the result is recorded.
"""

import json
import os
import signal
import sys
import time

RESULT_STATES = ("success", "fail", "fingerprint", "password")


def _runtime_dir():
    rt = os.environ.get("XDG_RUNTIME_DIR")
    if rt and os.path.isdir(rt):
        return rt
    for cand in ("/run/user/1000", "/run/user/%d" % os.getuid()):
        if os.path.isdir(cand):
            return cand
    return "/run/user/1000"


RUNTIME_DIR = _runtime_dir()
# Fixed IPC shared by the user session and the GDM greeter (before login).
IPC_DIR = "/run/faceid-ui"
STATE_PATH = os.path.join(IPC_DIR, "state.json")
CANCEL_PATH = os.path.join(IPC_DIR, "cancel")
_DEBUG_PATH = "/tmp/opencode/faceid/reporter.log"

_last = {"state": None, "at": 0.0}


def _debug(msg):
    try:
        with open(_DEBUG_PATH, "a") as fh:
            fh.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
    except Exception:
        pass


def _report(state, force=False):
    now = time.monotonic()
    if not force and _last["state"] == state and now - _last["at"] < 0.12:
        return
    _last["state"] = state
    _last["at"] = now
    try:
        payload = json.dumps({"state": state, "ts": time.time(), "pid": os.getpid()})
        tmp = "%s.tmp.%d" % (STATE_PATH, os.getpid())
        with open(tmp, "w") as fh:
            fh.write(payload)
        os.chmod(tmp, 0o644)
        os.replace(tmp, STATE_PATH)
    except Exception as exc:
        _debug("report %s failed: %r" % (state, exc))


def _on_term(signum, frame):
    # If we just reported a result, leave that state in place: the extension
    # runs the hold + disappear transition independently of this process.
    if _last["state"] not in RESULT_STATES:
        _report("hidden", True)
    _debug("SIGTERM while state=%s" % (_last["state"],))
    os._exit(0)


def main():
    signal.signal(signal.SIGTERM, _on_term)
    try:
        os.makedirs(IPC_DIR, exist_ok=True)
        os.chmod(IPC_DIR, 0o777)
    except Exception:
        pass
    # A new auth attempt clears any cancel request left by the last unlock.
    try:
        os.unlink(CANCEL_PATH)
    except Exception:
        pass
    state = "idle"
    _report(state, True)
    _debug("start pid=%d state=%s" % (os.getpid(), state))

    try:
        for raw in sys.stdin:
            line = raw.strip("\r\n")
            if len(line) < 3 or line[1] != "=":
                _report(state)
                continue
            kind = line[0]
            payload = line[2:].strip(" \r\n\t")
            low = payload.lower()

            if kind == "R":
                if low.startswith("success"):
                    state = "success"
                elif low.startswith("fail"):
                    state = "fail"
                elif low.startswith("finger"):
                    state = "fingerprint"
                elif low.startswith("password"):
                    state = "password"
                else:
                    continue
                _report(state, True)
                _debug("result -> %s" % state)
                continue

            if state in RESULT_STATES:
                continue

            if kind == "M":
                if payload and "start" not in low:
                    state = "scanning"
                    _debug("state -> scanning")
                _report(state)
            elif kind == "S":
                if payload:
                    if state != "scanning":
                        _debug("state -> scanning")
                    state = "scanning"
                _report(state)
            else:
                _report(state)
    except Exception as exc:
        _debug("stdin loop error: %r" % (exc,))
    finally:
        if _last["state"] not in RESULT_STATES:
            _report("hidden", True)
        _debug("loop end state=%s" % (_last["state"],))


# howdy-gtk imports this module from init.py, so run on import.
if os.environ.get("HOWDY_SQUIRCLE_IMPORT_ONLY") != "1":
    main()

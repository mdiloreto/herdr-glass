import json
import subprocess
import sys

TIMEOUT = 10


def fail(msg):
    sys.stderr.write(msg + "\n")
    raise SystemExit(1)


def main(argv):
    if len(argv) < 4:
        fail("usage: login.py <opencode> <provider> <import command...>")
    opencode_bin = argv[1]
    provider = argv[2]
    import_cmd = argv[3:]
    if not opencode_bin or not provider or not import_cmd:
        fail("invalid arguments")
    try:
        r = subprocess.run(
            [opencode_bin, "auth", "export", "--standalone", provider],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=TIMEOUT,
            check=False,
        )
    except Exception:
        fail("could not export opencode login")
    if r.returncode != 0:
        fail("could not export opencode login")
    try:
        entries = json.loads(r.stdout.decode("utf-8", errors="strict"))
    except Exception:
        fail("could not read opencode login")
    if not isinstance(entries, list):
        fail("could not read opencode login")

    matches = []
    for e in entries:
        if not isinstance(e, dict):
            continue
        if e.get("integrationID") != provider:
            continue
        matches.append(e)
    if not matches:
        sys.stdout.write("none\n")
        return
    active = None
    for e in matches:
        if e.get("active") is True:
            active = e
            break
    if active is not None:
        v = active.get("value")
        if not (isinstance(v, dict) and v.get("type") == "key"):
            sys.stdout.write("oauth\n")
            return
        chosen = active
    else:
        key_entries = []
        for e in matches:
            v = e.get("value")
            if isinstance(v, dict) and v.get("type") == "key":
                key_entries.append(e)
        if not key_entries:
            sys.stdout.write("oauth\n")
            return
        chosen = key_entries[0]
    payload = json.dumps([chosen], separators=(",", ":")).encode("utf-8")
    try:
        imp = subprocess.run(
            import_cmd,
            input=payload,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=TIMEOUT,
            check=False,
        )
    except Exception:
        fail("could not import opencode login")
    if imp.returncode != 0:
        fail("could not import opencode login")
    sys.stdout.write("copied\n")


if __name__ == "__main__":
    try:
        main(sys.argv)
    except SystemExit:
        raise
    except Exception:
        sys.stderr.write("could not copy opencode login\n")
        raise SystemExit(1)

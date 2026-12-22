import json
import os
import sys
import tempfile


def fail(msg):
    sys.stderr.write(msg + "\n")
    raise SystemExit(1)


def main(argv):
    if len(argv) != 4:
        fail("usage: config.py <path> <backend> <model>")
    path, backend, model = argv[1], argv[2], argv[3]
    target = os.path.realpath(path)
    mode = 0o600
    data = {}
    if os.path.lexists(path):
        try:
            st = os.stat(target)
        except OSError as e:
            fail(f"could not read config: {e.strerror or 'error'}")
        if not os.path.isfile(target):
            fail("config is not a regular file")
        mode = st.st_mode & 0o777
        try:
            with open(target, "r", encoding="utf-8") as f:
                raw = f.read()
        except OSError as e:
            fail(f"could not read config: {e.strerror or 'error'}")
        except UnicodeDecodeError:
            fail("config is not valid JSON")
        try:
            data = json.loads(raw)
        except Exception:
            fail("config is not valid JSON")
        if not isinstance(data, dict):
            fail("config is not a JSON object")
    if not isinstance(backend, str) or not backend:
        fail("backend is required")
    data["backend"] = backend
    if model == "":
        data.pop("model", None)
    else:
        data["model"] = model
    d = os.path.dirname(target) or "."
    fd = None
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(prefix=".prompt-improver-config-", dir=d)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = None
            json.dump(data, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, target)
        tmp = None
    except OSError as e:
        fail(f"could not write config: {e.strerror or 'error'}")
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if tmp is not None:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    sys.stdout.write("ok\n")


if __name__ == "__main__":
    main(sys.argv)

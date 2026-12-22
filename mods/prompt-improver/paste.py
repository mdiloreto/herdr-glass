#!/usr/bin/env python3
"""Write input to a Herdr terminal that is not focused, through herdr-core.

usage: python3 -I paste.py <terminal> <base64 chunk>...

Chunks are raw terminal input sent as automatic-input frames, 20 ms apart. Only
two forms are accepted (and checked before anything connects): the clear frame,
and one complete bracketed paste whose text holds no control character but
newline and tab. So the script can never press Enter or send another key.
Prints "ok" on success; otherwise exits 1 with the reason on stderr.
"""
import base64
import binascii
import json
import re
import struct
import subprocess
import sys
import threading
import time

DATA, AUTOMATIC_INPUT = 0, 6
CLEAR = "\x05\x15\x7f\x1b[3~"
PASTE_OPEN, PASTE_CLOSE = "\x1b[200~", "\x1b[201~"
# Controls, then the characters that hide or reorder text. Keep the list identical
# in meaning to HIDDEN in improver.js (U+FE00-FE0F are not listed: emoji need U+FE0F).
BAD_CONTROL = re.compile("[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u034f\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u206a-\u206f\ufeff\ufff9-\ufffb\U000e0000-\U000e007f\U000e0100-\U000e01ef]")
JOINERS = "\u200c\u200d"


def plain(c):
    return c != "" and ord(c) > 127 and not BAD_CONTROL.match(c) and c not in JOINERS


def hidden(text):
    """A joiner is real text only between two plain non-ASCII characters."""
    if BAD_CONTROL.search(text):
        return True
    return any(
        ch in JOINERS and not (plain(text[i - 1] if i else "") and plain(text[i + 1:i + 2]))
        for i, ch in enumerate(text)
    )


TERMINAL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]*")
MAX_CHUNKS = 200


def refuse(message):
    sys.stderr.write(message + "\n")
    sys.exit(1)


def check(argv):
    if len(argv) < 3 or len(argv) - 2 > MAX_CHUNKS:
        refuse("usage: paste.py <terminal> <base64 chunk>...")
    if not TERMINAL.fullmatch(argv[1]):
        refuse("invalid terminal id")
    chunks = []
    for raw in argv[2:]:
        try:
            text = base64.b64decode(raw, validate=True).decode("utf-8")
        except (binascii.Error, ValueError):
            refuse("invalid base64 chunk")
        inner = text[len(PASTE_OPEN):-len(PASTE_CLOSE)]
        pasted = (text.startswith(PASTE_OPEN) and text.endswith(PASTE_CLOSE) and inner != ""
                  and len(text) > len(PASTE_OPEN) + len(PASTE_CLOSE) and not hidden(inner))
        if text != CLEAR and not pasted:
            refuse("chunk is not a clear frame or a plain bracketed paste")
        chunks.append(text.encode("utf-8"))
    return argv[1], chunks


def main():
    terminal, chunks = check(sys.argv)
    try:
        p = subprocess.Popen(["herdr-core", "connect"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    except OSError:
        refuse("herdr-core is not available")
    watchdog = threading.Timer(8, p.kill)
    watchdog.start()

    def frame(channel, kind, data):
        p.stdin.write(struct.pack("<IBI", channel, kind, len(data)) + data)
        p.stdin.flush()

    def read_frame():
        head = p.stdout.read(9)
        if len(head) < 9:
            refuse("connection closed")
        channel, kind, size = struct.unpack("<IBI", head)
        return channel, kind, p.stdout.read(size)

    def reply(want):
        while True:
            channel, kind, data = read_frame()
            if channel == 0 and kind == DATA:
                msg = json.loads(data)
                if msg.get("id") == want:
                    if "error" in msg:
                        refuse(json.dumps(msg["error"]))
                    return msg["result"]

    try:
        p.stdin.write(b'{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n')
        p.stdin.flush()
        line = p.stdout.readline()
        if not line:
            refuse("connection closed")
        if "automatic_input" not in json.loads(line)["result"].get("features", []):
            refuse("core lacks automatic_input")
        # Passive attach: no size claim beyond the default, nothing is focused.
        req = {"jsonrpc": "2.0", "id": 1, "method": "terminal.attach",
               "params": {"terminal": terminal, "cols": 80, "rows": 24, "resumed": True}}
        frame(0, DATA, json.dumps(req).encode())
        attached = reply(1)
        if not attached.get("automatic_input"):
            refuse("terminal lacks automatic_input")
        for i, chunk in enumerate(chunks):
            if i:
                time.sleep(0.02)
            frame(attached["channel"], AUTOMATIC_INPUT, chunk)
        # A round trip on the same connection orders us after the last frame.
        frame(0, DATA, json.dumps({"jsonrpc": "2.0", "id": 2, "method": "terminal.get",
                                   "params": {"terminal": terminal}}).encode())
        reply(2)
        print("ok")
    except (OSError, ValueError, KeyError):
        refuse("herdr-core protocol error")
    finally:
        watchdog.cancel()
        p.kill()


main()

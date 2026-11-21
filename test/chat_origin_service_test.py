#!/usr/bin/env python3
"""Integration test: the real hub (mods/my-json-service.js) on a scratch port.

    python3 -I /sbbs/mods/test/chat_origin_service_test.py

Boots my-json-service.js under jsexec bound to 0.0.0.0 on a free port with a
scratch database and a scratch rules ini, then drives it over real TCP from
each listener class (127.0.0.2 web, 127.0.0.4 bridge, 127.0.0.5 bot,
127.0.0.1 legacy local) and from this box's public address (which the hub
sees exactly as a remote board does). Checks the verdicts, that refused
writes never reach a subscriber or the history, that everything else on the
wire is untouched, hot reload of the rules, and the audit log.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import time

JSEXEC = "/sbbs/exec/jsexec"
CTRL = "/sbbs/ctrl"
HUB = "/sbbs/mods/my-json-service.js"
WORK = "/sbbs/temp/chat_origin_svc"
DB = os.path.join(WORK, "db.json")
RULES = os.path.join(WORK, "rules.ini")
LOG = os.path.join(WORK, "hub.log")
AUDIT = DB + ".origin.log"
REG = os.path.join(WORK, "identity.json")
AV_SIZE = 120


def has_badge(b64):
    import base64
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return False
    return len(raw) == AV_SIZE and all(raw[i:i + 1] == b"?" for i in (0, 18, 100, 118))


def fake_avatar():
    import base64
    return base64.b64encode(bytes([0x41 + (i % 26) if j == 0 else 0x1F for i in range(60) for j in (0, 1)])).decode()

RULES_TEXT = """[listeners]
127.0.0.2 = web
127.0.0.3 = shell
127.0.0.4 = bridge
127.0.0.5 = bot

[public_as]

[local_hosts]
futureland.today = shell
speak-to-manager.bbs = bot

[class_hosts]
web = futureland.today
shell = futureland.today
bridge = IRC:*, BRIDGE:*

[public_as_hosts]
bot = speak-to-manager.bbs, thearcade.sys
"""

passed = 0
failed = 0


def ok(cond, what):
    global passed, failed
    if cond:
        passed += 1
    else:
        failed += 1
        print("FAIL:", what)


def public_ip():
    out = subprocess.run(["ip", "-4", "route", "get", "1.1.1.1"], capture_output=True, text=True).stdout.split()
    return out[out.index("src") + 1] if "src" in out else None


def free_port():
    s = socket.socket()
    s.bind(("0.0.0.0", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class Client:
    def __init__(self, host, port):
        self.s = socket.create_connection((host, port), timeout=5)
        self.buf = b""
        self.stash = []  # UPDATEs that arrived while waiting for a query's answer

    def send(self, pkt):
        self.s.sendall((json.dumps(pkt) + "\r\n").encode())

    def recv(self, timeout=3.0):
        """Next packet or None after timeout."""
        self.s.settimeout(timeout)
        end = time.time() + timeout
        while time.time() < end:
            if b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                line = line.strip()
                if line:
                    return json.loads(line.decode("utf-8", "replace"))
                continue
            try:
                chunk = self.s.recv(65536)
            except socket.timeout:
                return None
            if not chunk:
                return None
            self.buf += chunk
        return None

    def drain(self, timeout=0.5):
        got = []
        while True:
            p = self.recv(timeout)
            if p is None:
                return got
            got.append(p)

    def close(self):
        try:
            self.s.close()
        except OSError:
            pass


def recv_write(c, timeout=2.0):
    """Next message UPDATE (oper WRITE), skipping presence notices; None if none arrives."""
    end = time.time() + timeout
    while time.time() < end:
        p = c.recv(max(0.1, end - time.time()))
        if p is None:
            return None
        if p.get("func") == "UPDATE" and str(p.get("oper", "")).upper() == "WRITE":
            return p
    return None


def msg(host, name="Hm Derdoc", text="hi"):
    return {"nick": {"name": name, "host": host, "avatar": "AAAA"}, "str": text, "time": int(time.time() * 1000)}


def query(c, oper, location, data=None, timeout=4000, lock=2):
    pkt = {"scope": "chat", "func": "QUERY", "oper": oper, "location": location, "timeout": timeout, "lock": lock}
    if data is not None:
        pkt["data"] = data
    c.send(pkt)
    end = time.time() + 4.0
    while time.time() < end:
        p = c.recv(max(0.1, end - time.time()))
        if p is None:
            return None
        if p.get("func") == "UPDATE":  # e.g. the hub's own PM to this connection
            c.stash.append(p)
            continue
        return p
    return None


def is_response(p, oper=None):
    return bool(p) and p.get("func") == "RESPONSE" and (oper is None or p.get("oper", "").upper() == oper)


def is_error(p, needle=None):
    if not isinstance(p, dict) or p.get("func") != "ERROR":
        return False
    data = p.get("data")
    desc = str(data.get("description", "")) if isinstance(data, dict) else str(data or "")
    return needle is None or needle in desc


def start_hub(port):
    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(WORK)
    with open(DB, "w") as f:
        json.dump({"channels": {"main": {"messages": {}, "history": []}, "Hm Derdoc": {"messages": {}, "history": []}}}, f)
    with open(RULES, "w") as f:
        f.write(RULES_TEXT)
    logf = open(LOG, "w")
    t = int(time.time() * 1000)
    with open(REG, "w") as f:
        json.dump({"version": 1, "claims": [], "names": {
            "hm derdoc": {"name": "Hm Derdoc", "local": True, "usernum": 1, "sources": [{"kind": "local"}], "first": t, "last": t},
            "krueger": {"name": "krueger", "local": True, "usernum": 7, "sources": [{"kind": "local"}], "first": t, "last": t},
        }}, f)
    # audit rotation cap of 4 KiB so the rotation path is exercised below;
    # scratch identity registry last
    proc = subprocess.Popen(
        [JSEXEC, "-c", CTRL, HUB, "json-service.ini", "300000", "60000", str(port), DB, "0.0.0.0", RULES, "4096", REG],
        cwd="/sbbs/exec", stdout=logf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
    )
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.5).close()
            return proc, logf
        except OSError:
            if proc.poll() is not None:
                break
            time.sleep(0.1)
    logf.close()
    print(open(LOG).read())
    raise SystemExit("hub did not come up")


def read_history(c):
    p = query(c, "READ", "channels.main.history", lock=1)
    return p.get("data") if is_response(p, "READ") else None


def main():
    pub = public_ip()
    ok(pub is not None, "this box has a public IPv4 address to test the public listener with")
    port = free_port()
    proc, logf = start_hub(port)
    try:
        run_cases(port, pub)
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()
        logf.close()
    log = open(LOG, errors="replace").read()
    # jsexec prints warnings and errors only, so the class a connection got
    # is proven through the audit file (cls/via/lip per write) in run_cases;
    # here: refusals are logged loud, and nothing else went wrong.
    ok("refused public" in log and 'host="futureland.today"' in log, "refusal is logged at warning level with name and host")
    ok("refused bridge" in log and "refused web" in log, "class refusals are logged too")
    ok("check failed" not in log and "audit:" not in log and "keeping previous" not in log, "no origin-layer warnings besides refusals")
    ok("Error" not in log.replace("JSON Service Error", ""), "no unexpected errors in the hub log")
    print("chat_origin_service: %d passed, %d failed" % (passed, failed))
    if failed:
        print("--- hub log ---")
        print(log[-4000:])
    sys.exit(1 if failed else 0)


def run_cases(port, pub):
    sub = Client("127.0.0.1", port)
    sub.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.main.messages", "timeout": -1})
    pm_sub = Client("127.0.0.1", port)
    pm_sub.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.Hm Derdoc.messages", "timeout": -1})
    time.sleep(0.3)
    sub.drain(0.3)
    pm_sub.drain(0.3)

    # --- web listener may send the BBS name and it is broadcast ---
    web = Client("127.0.0.2", port)
    p = query(web, "WRITE", "channels.main.messages", msg("futureland.today", text="from web"))
    ok(is_response(p, "WRITE") and p.get("data") is True, "web: write with futureland.today is admitted")
    u = sub.recv(2)
    ok(u and u.get("func") == "UPDATE" and u["data"]["str"] == "from web", "web: subscriber receives the admitted write")
    p = query(web, "PUSH", "channels.main.history", msg("futureland.today", text="from web"))
    ok(is_response(p, "PUSH"), "web: history push admitted")
    p = query(web, "WRITE", "channels.main.messages", msg("Veleno BBS", text="web posing"))
    ok(is_error(p, "web client"), "web: posing as another board is refused")
    ok(sub.recv(1) is None, "web: refused write reaches no subscriber")

    # --- public listener: what a remote board sees ---
    if pub:
        rem = Client(pub, port)
        p = query(rem, "WRITE", "channels.main.messages", msg("futureland.today", text="forged"))
        ok(is_error(p, "reserved"), "public: claiming futureland.today is refused with an ERROR packet")
        ok("bbs_id" in str(p.get("data", {}).get("description", "")), "public: the refusal tells the sysop what to set")
        ok(sub.recv(1) is None, "public: refused write reaches no subscriber")
        p = query(rem, "PUSH", "channels.main.history", msg("futureland.today", text="forged"))
        ok(is_error(p, "reserved"), "public: history push with reserved host refused")
        hist = read_history(rem)
        ok(isinstance(hist, list) and all(h["str"] != "forged" for h in hist), "public: nothing forged landed in history")
        ok(isinstance(hist, list) and any(h["str"] == "from web" for h in hist), "public: READ of history still works and shows the admitted line")
        p = query(rem, "WRITE", "channels.Hm Derdoc.messages", msg("futureland.today", text="forged pm"))
        ok(is_error(p, "reserved"), "public: a forged PM under the reserved host is refused")
        ok(pm_sub.recv(1) is None, "public: refused PM reaches nobody")
        p = query(rem, "WRITE", "channels.main.messages", msg("speak-to-manager.bbs", name="Karen", text="fake bot"))
        ok(is_error(p, "reserved"), "public: claiming a bot persona host is refused")
        p = query(rem, "WRITE", "channels.main.messages", msg("FutureLand.Today", text="forged2"))
        ok(is_error(p, "reserved"), "public: reserved host check is case-insensitive")
        p = query(rem, "WRITE", "channels.main.messages", msg("Veleno BBS", name="krueger", text="from veleno"))
        ok(is_response(p, "WRITE") and p.get("data") is True, "public: a board's own host is admitted")
        u = sub.recv(2)
        ok(u and u.get("func") == "UPDATE" and u["data"]["nick"]["host"] == "Veleno BBS", "public: admitted remote write is broadcast unchanged")
        p = query(rem, "WRITE", "channels.Hm Derdoc.messages", msg("Veleno BBS", name="krueger", text="real pm"))
        ok(is_response(p, "WRITE"), "public: a PM from a board's own host is admitted")
        u = pm_sub.recv(2)
        ok(u and u["data"]["str"] == "real pm", "public: admitted PM is delivered")
        # everything that carries no identity is untouched
        rem.send({"scope": "chat", "func": "QUERY", "oper": "WHO", "location": "channels.main.messages", "timeout": 4000})
        p = rem.recv(3)
        ok(is_response(p, "WHO") and isinstance(p.get("data"), list), "public: WHO still answers")
        ok(any(w.get("nick") == "Futureland" for w in (p.get("data") or [])), "presence: the service nick is listed in main's WHO for every client (%r)" % ([w.get("nick") for w in (p.get("data") or [])],))
        rem.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.main.messages", "timeout": 4000})
        p = rem.recv(3)
        ok(is_response(p, "SUBSCRIBE"), "public: SUBSCRIBE still works")
        rem.send({"scope": "SOCKET", "func": "PING", "data": 1})
        p = rem.recv(3)
        ok(p and p.get("func") == "PONG", "public: PING/PONG untouched")
        rem.drain(0.5)  # the hub answers a PING with two PONGs (pre-existing; same on the backup copy)
        # malformed identity never crashes the hub
        p = query(rem, "WRITE", "channels.main.messages", {"str": "no nick", "time": 1})
        ok(is_response(p, "WRITE"), "public: write without a nick is not ours to judge (admitted as before)")
        p = query(rem, "WRITE", "channels.main.messages", {"nick": "just a string", "str": "x", "time": 1})
        ok(is_response(p, "WRITE"), "public: non-object nick admitted, no crash")
        p = query(rem, "WRITE", "channels.main.messages", {"nick": {"name": "x"}, "str": "no host", "time": 1})
        ok(is_response(p, "WRITE"), "public: nick without host admitted (nothing claimed)")
        rem.send({"scope": "SOCKET", "func": "PING", "data": 2})
        ok((rem.recv(3) or {}).get("func") == "PONG", "public: hub alive after malformed writes")
        rem.drain(0.5)
        sub.drain(0.5)

    # --- bridge listener ---
    br = Client("127.0.0.4", port)
    p = query(br, "WRITE", "channels.main.messages", msg("IRC:irc.bbses.info/#futureland", name="mro", text="irc line"))
    ok(is_response(p, "WRITE"), "bridge: IRC: host admitted")
    p = query(br, "WRITE", "channels.main.messages", msg("BRIDGE:telegram:telegram/-1", name="mro1337", text="tg line"))
    ok(is_response(p, "WRITE"), "bridge: BRIDGE: host admitted")
    p = query(br, "WRITE", "channels.main.messages", msg("futureland.today", text="bridge posing"))
    ok(is_error(p, "bridge client"), "bridge: posing as the BBS is refused")
    sub.drain(0.5)

    # --- bot and legacy local listeners are unrestricted ---
    bot = Client("127.0.0.5", port)
    p = query(bot, "WRITE", "channels.main.messages", msg("speak-to-manager.bbs", name="Karen", text="bot line"))
    ok(is_response(p, "WRITE"), "bot: persona host admitted")
    legacy = Client("127.0.0.1", port)
    p = query(legacy, "WRITE", "channels.main.messages", msg("futureland.today", text="legacy line"))
    ok(is_response(p, "WRITE"), "legacy 127.0.0.1: admitted (unrestricted until each process has a listener)")
    sub.drain(0.5)

    # --- hot reload: a public_as entry admits a trusted remote without restart ---
    if pub:
        time.sleep(1.1)
        with open(RULES, "w") as f:
            f.write(RULES_TEXT.replace("[public_as]\n", "[public_as]\n%s = shell\n" % pub))
        rem2 = Client(pub, port)
        p = query(rem2, "WRITE", "channels.main.messages", msg("futureland.today", text="trusted remote"))
        ok(is_response(p, "WRITE"), "hot reload: public_as entry admits the trusted address without a restart")
        u = sub.recv(2)
        ok(u and u["data"]["str"] == "trusted remote", "hot reload: the admitted write is broadcast")
        # and a connection classified before the edit keeps its class: a new
        # connection is what picks up public_as (classification is per accept)
        time.sleep(1.1)
        with open(RULES, "w") as f:
            f.write(RULES_TEXT)
        rem3 = Client(pub, port)
        p = query(rem3, "WRITE", "channels.main.messages", msg("futureland.today", text="forged3"))
        ok(is_error(p, "reserved"), "hot reload: removing the entry refuses new connections again")
        rem2.close()
        rem3.close()
        sub.drain(0.5)

        # --- a [public_as] address is trusted only for its class's hosts: the
        # sysop's home box runs the bot personas and, now and then, a standalone door ---
        time.sleep(1.1)
        with open(RULES, "w") as f:
            f.write(RULES_TEXT.replace("[public_as]\n", "[public_as]\n%s = bot\n" % pub))
        home = Client(pub, port)
        p = query(home, "WRITE", "channels.main.messages", msg("standalone.test", name="HM Derdoc", text="standalone line"))
        ok(is_response(p, "WRITE"), "public_as: a non-persona host from the trusted address is still admitted")
        u = recv_write(sub, 2)
        ok(u and u["data"]["str"] == "standalone line", "public_as: ...and broadcast")
        ok(u and has_badge(u["data"]["nick"].get("avatar", "")), "public_as: judged as public: the held name from the home box is badged")
        p = query(home, "WRITE", "channels.main.messages", msg("futureland.today", text="home forging"))
        ok(is_error(p, "reserved"), "public_as: that connection is public from then on: claiming the BBS is refused")
        karen = Client(pub, port)
        p = query(karen, "WRITE", "channels.main.messages", msg("speak-to-manager.bbs", name="Karen", text="karen from home"))
        ok(is_response(p, "WRITE"), "public_as: a persona host from the same address keeps the bot class")
        u = recv_write(sub, 2)
        ok(u and u["data"]["str"] == "karen from home" and not has_badge(u["data"]["nick"].get("avatar", "")), "public_as: the persona is not badged")
        time.sleep(1.1)
        with open(RULES, "w") as f:
            f.write(RULES_TEXT)
        home.close()
        karen.close()
        sub.drain(0.5)

    # --- audit log ---
    time.sleep(0.3)
    # with the 4 KiB test cap the file may already have rotated: read both
    lines = []
    for path in (AUDIT + ".1", AUDIT):
        if os.path.exists(path):
            lines += [json.loads(l) for l in open(path, errors="replace") if l.strip()]
    ok(len(lines) >= 10, "audit: one line per judged write (%d)" % len(lines))
    ok(all({"t", "cls", "lip", "rip", "name", "host", "oper", "loc", "ok"} <= set(l) for l in lines), "audit: every line has the full set of fields")
    refused = [l for l in lines if not l["ok"]]
    admitted = [l for l in lines if l["ok"]]
    ok(refused and all(l.get("reason") for l in refused), "audit: refusals carry a reason")
    ok(any(l["cls"] == "web" and l["lip"] == "127.0.0.2" and l["via"] == "listener" for l in admitted), "audit: web write recorded with its listener (service sees local_ip_address)")
    ok(any(l["cls"] == "bridge" and l["lip"] == "127.0.0.4" for l in lines), "audit: bridge class from 127.0.0.4")
    ok(any(l["cls"] == "bot" and l["lip"] == "127.0.0.5" for l in admitted), "audit: bot class from 127.0.0.5")
    ok(any(l["cls"] == "local" and l["via"] == "loopback" and l["lip"] == "127.0.0.1" for l in admitted), "audit: legacy 127.0.0.1 is local via loopback")
    ok(all(isinstance(l.get("rport"), int) and l["rport"] > 0 for l in lines), "audit: remote port recorded (maps a legacy local writer to its process)")
    if pub:
        ok(any(l["cls"] == "public" and l["via"] == "public" and l["lip"] == pub and l["rip"] == pub for l in lines), "audit: public address is public with both addresses recorded")
        ok(any(l["cls"] == "public" and l["host"] == "futureland.today" and not l["ok"] for l in lines), "audit: the forged line is recorded as refused public")
        ok(any(l["cls"] == "shell" and l["via"] == "public_as" for l in admitted), "audit: public_as admission recorded with via")
        ok(any(l["cls"] == "public" and l["via"] == "public_as:bot" and l["host"] == "standalone.test" and l["ok"] for l in lines), "audit: the home box's non-persona write is recorded as public via public_as:bot")
        ok(any(l["cls"] == "public" and l["via"] == "public_as:bot" and l["host"] == "futureland.today" and not l["ok"] for l in lines), "audit: its later forgery is refused as public")
        ok(any(l["cls"] == "bot" and l["via"] == "public_as" and l["host"] == "speak-to-manager.bbs" and l["ok"] for l in lines), "audit: the persona from the same address stays bot")
    ok(not any(l["name"] == "Hm Derdoc" and l["host"] == "Veleno BBS" and l["ok"] for l in lines if l["cls"] == "web"), "audit: nothing admitted that should have been refused")

    # --- audit rotation: past the cap (4 KiB here, 64 MiB live) the file
    # moves to .1 and a fresh one starts; a second rotation replaces .1 ---
    def rotated_id():
        p = AUDIT + ".1"
        return (os.stat(p).st_ino, os.path.getsize(p)) if os.path.exists(p) else None

    for round_no in (1, 2):
        prev = rotated_id()
        n = 0
        while rotated_id() == prev and n < 80:  # write until the file rotates
            query(bot, "WRITE", "channels.main.messages", msg("thearcade.sys", name="GameBot", text="fill %d/%d" % (round_no, n)))
            n += 1
        ok(n < 80, "audit: rotation %d happened within the cap" % round_no)
        ok(os.path.exists(AUDIT + ".1") and os.path.getsize(AUDIT + ".1") >= 4096, "audit: rotation %d moved the full file to .1" % round_no)
        ok(os.path.getsize(AUDIT) < 4096, "audit: rotation %d left a fresh file" % round_no)
        ok(rotated_id() != prev, "audit: rotation %d replaced .1 (no unbounded growth)" % round_no)
    ok(all(json.loads(l) for l in open(AUDIT) if l.strip()), "audit: fresh file is still one JSON object per line")
    ok(sorted(f for f in os.listdir(WORK) if "origin.log" in f) == ["db.json.origin.log", "db.json.origin.log.1"], "audit: exactly two files, no pile")
    sub.drain(0.5)

    if pub:
        identity_cases(port, pub, sub, pm_sub)

    for c in (sub, pm_sub, web, br, bot, legacy):
        c.close()


def identity_cases(port, pub, sub, pm_sub):
    """The identity layer on the real hub: badge, mailbox, PM privacy,
    redirect + aliased delivery, read gating, registry persistence, off switch."""
    av = fake_avatar()
    sub.drain(0.3)
    pm_sub.drain(0.3)

    # --- a forger: public connection, name held by a local account ---
    forger = Client(pub, port)
    forger.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.main.messages", "nick": "Hm Derdoc", "system": "Veleno BBS", "timeout": 4000})
    ok(is_response(forger.recv(3), "SUBSCRIBE"), "identity: forger subscribes to the room normally")
    forger.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.Hm Derdoc.messages", "nick": "Hm Derdoc", "system": "Veleno BBS", "timeout": 4000})
    p = forger.recv(3)
    ok(is_response(p, "SUBSCRIBE") and p.get("location") == "channels.Hm Derdoc.messages", "identity: forger's mailbox subscribe is answered under the location it asked for")
    sub.drain(0.3)

    m = {"nick": {"name": "Hm Derdoc", "host": "Veleno BBS", "avatar": av}, "str": "forged line", "time": int(time.time() * 1000)}
    p = query(forger, "WRITE", "channels.main.messages", m)
    ok(is_response(p, "WRITE"), "identity: forged room write is admitted (badged, not refused)")
    u = recv_write(sub)
    ok(u and u.get("func") == "UPDATE" and u["data"]["str"] == "forged line", "identity: subscriber receives it")
    n = (u or {}).get("data", {}).get("nick", {})
    ok(has_badge(n.get("avatar", "")), "identity: ...with the ? badge stamped into the avatar")
    ok(n.get("mailbox") == "Hm Derdoc@Veleno_BBS", "identity: ...with the name@origin mailbox")
    ok(isinstance(n.get("verify"), dict) and n["verify"].get("state") == "contested" and "held by" in n["verify"].get("text", ""), "identity: ...with the verify field and its explanation")
    p = query(forger, "PUSH", "channels.main.history", dict(m))
    ok(is_response(p, "PUSH"), "identity: forged history push admitted")
    hist = read_history(forger)
    last = [h for h in (hist or []) if h.get("str") == "forged line"]
    ok(last and has_badge(last[-1]["nick"].get("avatar", "")) and last[-1]["nick"].get("mailbox") == "Hm Derdoc@Veleno_BBS", "identity: history copy carries the badge and mailbox too")

    # --- PM privacy: a PM to the real Hm Derdoc never reaches the forger ---
    web = Client("127.0.0.2", port)
    p = query(web, "WRITE", "channels.Hm Derdoc.messages", {"nick": {"name": "krueger", "host": "futureland.today", "avatar": av}, "str": "secret for the real one", "time": int(time.time() * 1000)})
    ok(is_response(p, "WRITE"), "identity: a PM to the holder is written")
    u = recv_write(pm_sub)
    ok(u and u["data"]["str"] == "secret for the real one", "identity: the holder's subscriber gets it")
    ok(recv_write(forger, 1.5) is None, "identity: the forger does not")
    # --- and a PM addressed to the forger's mailbox reaches it, under the location its door expects ---
    p = query(web, "WRITE", "channels.Hm Derdoc@Veleno_BBS.messages", {"nick": {"name": "krueger", "host": "futureland.today", "avatar": av}, "str": "for the veleno one", "time": int(time.time() * 1000)})
    ok(is_response(p, "WRITE"), "identity: a PM to the forger's mailbox is written")
    u = recv_write(forger)
    ok(u and u.get("func") == "UPDATE" and u["data"]["str"] == "for the veleno one", "identity: the forger receives its own PM")
    ok(u and u.get("location") == "channels.Hm Derdoc.messages", "identity: ...delivered under the location an unmodified door accepts")
    ok(recv_write(pm_sub, 1) is None, "identity: ...and the holder does not see it")

    # --- a legitimate remote user: becomes holder, cannot read others' mail ---
    rem = Client(pub, port)
    rem.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.main.messages", "nick": "ACiDiTiTTY", "system": "-=DaRKLoRD=-", "timeout": 4000})
    rem.recv(3)
    sub.drain(0.4)
    forger.drain(0.4)
    p = query(rem, "WRITE", "channels.main.messages", {"nick": {"name": "ACiDiTiTTY", "host": "-=DaRKLoRD=-", "avatar": av}, "str": "normal line", "time": int(time.time() * 1000)})
    ok(is_response(p, "WRITE"), "identity: unheld remote name is admitted")
    u = recv_write(sub)
    ok(u and not has_badge(u["data"]["nick"].get("avatar", "")) and "verify" not in u["data"]["nick"] and "mailbox" not in u["data"]["nick"], "identity: ...untouched: no badge, no mailbox, no verify")
    # (its SUBSCRIBE above already registered the name, so this write is "held": a remote holder, not an account)
    ok(u and u["data"]["nick"].get("identity") == {"state": "held", "account": False, "via": "bbs"}, "identity: nick.identity says remote holder, no account (%r)" % (u and u["data"]["nick"].get("identity"),))
    rem.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.krueger.messages", "timeout": 4000})
    ok(is_error(rem.recv(3), "only the holder"), "identity: remote cannot subscribe to someone else's mailbox")
    p = query(rem, "SLICE", "channels.krueger.history", {"start": -20}, lock=1)
    ok(is_error(p, "only the holder"), "identity: remote cannot read someone else's PM history")
    # a public room named after a held account (GameBot is a bot account AND a
    # room the site registered): the room rules win, a remote door may look at it
    site = Client("127.0.0.2", port)
    p = query(site, "WRITE", "public_channels.GameBot", True)
    ok(is_response(p, "WRITE"), "identity: the site registers a room named after a bot account")
    rem.send({"scope": "chat", "func": "QUERY", "oper": "WHO", "location": "channels.GameBot.messages", "timeout": 4000})
    p = rem.recv(3)
    ok(is_response(p, "WHO"), "identity: WHO on a public room that shares a held name is allowed (%r)" % ((p or {}).get("data"),))
    p = query(rem, "SLICE", "channels.GameBot.history", {"start": -20}, lock=1)
    ok(not is_error(p, "only the holder"), "identity: ...and its history is readable like any room's")
    site.close()
    p = query(rem, "WRITE", "channels.main.history", [])
    ok(is_error(p, "append-only"), "identity: remote cannot rewrite room history")
    p = query(rem, "DELETE", "channels.main", None)
    ok(is_error(p), "identity: remote cannot delete a room")
    p = query(rem, "SLICE", "channels.main.history", {"start": -5}, lock=1)
    ok(is_response(p, "SLICE") and isinstance(p.get("data"), list), "identity: remote still reads room history")
    p = query(rem, "WRITE", "channels.krueger.messages", {"nick": {"name": "ACiDiTiTTY", "host": "-=DaRKLoRD=-", "avatar": av}, "str": "pm to krueger", "time": int(time.time() * 1000)})
    ok(is_response(p, "WRITE"), "identity: remote can still send a PM to a holder")
    rem.send({"scope": "chat", "func": "QUERY", "oper": "SUBSCRIBE", "location": "channels.ACiDiTiTTY.messages", "nick": "ACiDiTiTTY", "system": "-=DaRKLoRD=-", "timeout": 4000})
    ok(is_response(rem.recv(3), "SUBSCRIBE"), "identity: the holder subscribes to its own mailbox")
    p = query(web, "WRITE", "channels.ACiDiTiTTY.messages", {"nick": {"name": "krueger", "host": "futureland.today"}, "str": "hello acid", "time": int(time.time() * 1000)})
    u = recv_write(rem)
    ok(u and u.get("func") == "UPDATE" and u["data"]["str"] == "hello acid" and u.get("location") == "channels.ACiDiTiTTY.messages", "identity: ...and receives PMs there")
    sub.drain(0.5)

    # --- registry persisted: the new holder is on disk with its address ---
    time.sleep(2.5)
    reg = json.load(open(REG))
    e = reg["names"].get("ACiDiTiTTY".lower())
    ok(e and e["sources"][0]["host"] == "-=DaRKLoRD=-" and pub in e["sources"][0]["ips"], "identity: new holder persisted with host and address")
    ok(any(c["name"] == "Hm Derdoc" and c["host"] == "Veleno BBS" for c in reg["claims"]), "identity: the forgery is recorded as a claim for the sysop")

    # --- off switch, hot: [identity] enabled=false in the rules ini ---
    time.sleep(1.1)
    with open(RULES, "a") as f:
        f.write("\n[identity]\nenabled = false\n")
    p = query(forger, "WRITE", "channels.main.messages", {"nick": {"name": "Hm Derdoc", "host": "Veleno BBS", "avatar": av}, "str": "rules off", "time": int(time.time() * 1000)})
    u = recv_write(sub)
    ok(u and u["data"]["str"] == "rules off" and not has_badge(u["data"]["nick"].get("avatar", "")), "identity: enabled=false takes effect without a restart")
    time.sleep(1.1)
    with open(RULES, "w") as f:
        f.write(RULES_TEXT)
    p = query(forger, "WRITE", "channels.main.messages", {"nick": {"name": "Hm Derdoc", "host": "Veleno BBS", "avatar": av}, "str": "rules on", "time": int(time.time() * 1000)})
    u = recv_write(sub)
    ok(u and u["data"]["str"] == "rules on" and has_badge(u["data"]["nick"].get("avatar", "")), "identity: ...and back on")

    # --- linking by code: the forger was prompted on its own socket at its first contested write ---
    prompts = [p for p in forger.stash if p.get("func") == "UPDATE" and p.get("location") == "channels.Hm Derdoc.messages"
               and (p.get("data") or {}).get("nick", {}).get("name") == "Futureland"]
    ok(len(prompts) == 1, "link: the contested sender got exactly one prompt PM on its own connection (%d)" % len(prompts))
    import re
    m = re.search(r"/msg Futureland link (\d{6})", prompts[0]["data"]["str"]) if prompts else None
    ok(bool(m), "link: the prompt carries the command and a 6-digit code")
    pv = (prompts[0]["data"].get("private") or {}).get("to") or {} if prompts else {}
    ok(pv.get("name") == "Hm Derdoc" and pv.get("host") == "Veleno BBS", "link: the prompt envelope has private.to for the JS door (%r)" % (pv,))
    code = m.group(1) if m else "000000"
    ok(recv_write(sub, 0.5) is None, "link: the prompt was not broadcast to the room")
    # the holder, from its own trusted login, sends the wrong code then the right one
    web.send({"scope": "chat", "func": "QUERY", "oper": "WRITE", "location": "channels.Futureland.messages",
              "data": {"nick": {"name": "Hm Derdoc", "host": "futureland.today"}, "str": "link 000000", "time": int(time.time() * 1000)}, "lock": 2, "timeout": 4000})
    p = web.recv(3)
    ok(p and p.get("func") == "UPDATE" and "isn't one I gave" in p["data"]["str"], "link: wrong code answered by PM, no RESPONSE/ERROR")
    ok(web.recv(1) is None, "link: ...and the command itself was not stored (no response packet follows)")
    # the same command typed in the main room (a client that cannot address the service nick)
    web.send({"scope": "chat", "func": "QUERY", "oper": "WRITE", "location": "channels.main.messages",
              "data": {"nick": {"name": "Hm Derdoc", "host": "futureland.today"}, "str": "link 111111", "time": int(time.time() * 1000)}, "lock": 2, "timeout": 4000})
    p = web.recv(3)
    ok(p and p.get("func") == "UPDATE" and "isn't one I gave" in p["data"]["str"], "link: \"link <code>\" typed in main is the command too (answered by PM)")
    ok(recv_write(sub, 0.5) is None, "link: ...and was not broadcast to the room")
    web.send({"scope": "chat", "func": "QUERY", "oper": "PUSH", "location": "channels.main.history",
              "data": {"nick": {"name": "Hm Derdoc", "host": "futureland.today"}, "str": "link 111111", "time": int(time.time() * 1000)}, "lock": 2, "timeout": 4000})
    ok(web.recv(1) is None, "link: ...nor kept in room history")
    web.send({"scope": "chat", "func": "QUERY", "oper": "WRITE", "location": "channels.Futureland.messages",
              "data": {"nick": {"name": "Hm Derdoc", "host": "futureland.today"}, "str": "link " + code, "time": int(time.time() * 1000)}, "lock": 2, "timeout": 4000})
    p = web.recv(3)
    ok(p and p.get("func") == "UPDATE" and p["data"]["str"].startswith('Linked: "Hm Derdoc" on Veleno BBS'), "link: right code: holder told it's linked")
    u = recv_write(forger)
    ok(u and u.get("location") == "channels.Hm Derdoc.messages" and u["data"]["str"].startswith("Linked: you're"), "link: the contested connection is told too")
    ok(u and (u["data"].get("private") or {}).get("to", {}).get("name") == "Hm Derdoc", "link: that confirmation has private.to as well")
    ok(recv_write(pm_sub, 0.5) is None, "link: the hub's PMs never reach the mailbox's other subscribers")
    p = query(forger, "WRITE", "channels.main.messages", {"nick": {"name": "Hm Derdoc", "host": "Veleno BBS", "avatar": av}, "str": "linked now", "time": int(time.time() * 1000)})
    u = recv_write(sub)
    ok(u and u["data"]["str"] == "linked now" and not has_badge(u["data"]["nick"].get("avatar", "")) and "mailbox" not in u["data"]["nick"] and "verify" not in u["data"]["nick"], "link: next message from the linked board carries no badge or mailbox")
    ok(u and u["data"]["nick"].get("identity") == {"state": "held", "account": True, "via": "bbs"}, "link: ...and nick.identity now says account, via bbs (%r)" % (u and u["data"]["nick"].get("identity"),))
    p = query(forger, "WRITE", "channels.main.messages", {"nick": {"name": "Hm Derdoc", "host": "Veleno BBS", "avatar": av, "identity": {"state": "held", "account": True, "via": "local"}}, "str": "declared", "time": int(time.time() * 1000)})
    u = recv_write(sub)
    ok(u and u["data"]["nick"]["identity"]["via"] == "bbs", "identity: a sender's own declared verdict is overwritten by the hub's")
    p = query(web, "WRITE", "channels.main.messages", {"nick": {"name": "Hm Derdoc", "host": "futureland.today", "avatar": av}, "str": "from the site", "time": int(time.time() * 1000)})
    u = recv_write(sub)
    ok(u and u["data"]["nick"].get("identity") == {"state": "held", "account": True, "via": "local"}, "identity: the account's own login: held, account, via local")
    forger.drain(0.5)
    p = query(web, "WRITE", "channels.Hm Derdoc.messages", {"nick": {"name": "krueger", "host": "futureland.today"}, "str": "mail at the plain name", "time": int(time.time() * 1000)})
    u = recv_write(forger)
    ok(u and u["data"]["str"] == "mail at the plain name", "link: mail to the plain name now reaches the linked board's door")
    time.sleep(2.5)
    reg = json.load(open(REG))
    srcs = [s for s in reg["names"]["hm derdoc"]["sources"] if s.get("host") == "Veleno BBS"]
    ok(srcs and srcs[0]["status"] == "held" and pub in srcs[0]["ips"], "link: persisted as a linked source with the address")
    ok(not any(c["name"] == "Hm Derdoc" and c["host"] == "Veleno BBS" for c in reg["claims"]), "link: the claim is resolved on disk")
    # a contested sender that sends no avatar: its real one (the account's) carries the badge, nothing blank
    tg = Client("127.0.0.4", port)
    p = query(tg, "WRITE", "channels.main.messages", {"nick": {"name": "Hm Derdoc", "host": "BRIDGE:telegram:x"}, "str": "from telegram", "time": int(time.time() * 1000)})
    u = recv_write(sub)
    n = (u or {}).get("data", {}).get("nick", {})
    import base64
    raw = base64.b64decode(n.get("avatar", "")) if n.get("avatar") else b""
    ok(has_badge(n.get("avatar", "")), "avatar: bridge sender without avatar: badge present")
    interior = [raw[(r * 10 + c) * 2] for r in range(1, 5) for c in range(1, 9)] if raw else []
    ok(interior and any(ch != 0x20 for ch in interior), "avatar: ...on the account's real avatar (not a blank rectangle)")
    ok(raw and raw[2] == 0xDF and raw[3] == 0x04 and raw[1] == 0x4F, "avatar: ...framed in red half blocks with white-on-red corners")
    ok(n.get("verify", {}).get("state") == "contested", "avatar: ...and contested")
    tg.close()
    # a remote client posting as the service nick is contested like any held name
    p = query(rem, "WRITE", "channels.main.messages", {"nick": {"name": "Futureland", "host": "-=DaRKLoRD=-", "avatar": av}, "str": "i am the hub", "time": int(time.time() * 1000)})
    u = recv_write(sub)
    ok(u and has_badge(u["data"]["nick"].get("avatar", "")), "link: posting as the service nick gets the badge")
    for c in (forger, web, rem):
        c.close()


if __name__ == "__main__":
    main()

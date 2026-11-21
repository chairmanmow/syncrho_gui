/* chat_origin_unit.js - unit tests for mods/load/chat_origin.js
 *
 *   /sbbs/exec/jsexec -c /sbbs/ctrl /sbbs/mods/test/chat_origin_unit.js
 *
 * Exercises the rules library alone: ini parsing, listener classification,
 * the admit/refuse verdicts for every class, hot reload, and the fallbacks
 * for a missing or broken ini. Exit code 1 on any failure.
 */

var LIB = "/sbbs/mods/load/chat_origin.js";
var DIR = system.temp_dir + "chat_origin_unit/";
var INI = DIR + "rules.ini";
var pass = 0, fail = 0;

function ok(cond, what) {
	if (cond) { pass++; return; }
	fail++;
	print("FAIL: " + what);
}
function eq(a, b, what) { ok(a === b, what + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")"); }

function writeFile(path, text) {
	var f = new File(path);
	if (!f.open("w")) throw new Error("cannot write " + path);
	f.write(text);
	f.close();
}
function bumpClock() { mswait(1100); }	/* file_date has one-second resolution */

mkpath(DIR);

/* ---- loading: both load() shapes work, last statement is the object ---- */
var scope = {};
var viaReturn = load(scope, LIB);
ok(viaReturn && typeof viaReturn.check === "function", "load() returns the library as its last statement");
ok(scope.ChatOrigin && scope.ChatOrigin === viaReturn, "load(scope) also defines scope.ChatOrigin");
var O = viaReturn;

/* ---- helpers ---- */
ok(O.isLoopback("127.0.0.1") && O.isLoopback("127.0.0.5") && O.isLoopback("::1") && O.isLoopback("::ffff:127.0.0.2"), "isLoopback accepts 127/8, ::1, v4-mapped");
ok(!O.isLoopback("152.53.142.77") && !O.isLoopback("") && !O.isLoopback(undefined) && !O.isLoopback("1270.0.0.1"), "isLoopback rejects public, empty, undefined, lookalike");
ok(O.globMatch("futureland.today", "FutureLand.Today"), "glob exact is case-insensitive");
ok(O.globMatch("IRC:*", "irc:irc.bbses.info/#futureland"), "glob prefix wildcard");
ok(!O.globMatch("IRC:*", "BRIDGE:irc"), "glob prefix must anchor at start");
ok(!O.globMatch("futureland.today", "futureland-today"), "glob dot is literal");
ok(O.globMatch("*", "anything at all"), "lone star matches everything");
ok(!O.globMatch("", "x"), "empty pattern matches nothing");

/* ---- ini parsing ---- */
writeFile(INI, [
	"[listeners]",
	"127.0.0.2 = Web",
	"127.0.0.3 = shell",
	"127.0.0.4 = bridge",
	"127.0.0.5 = bot",
	"",
	"[public_as]",
	"; 1.2.3.4 = shell",
	"5.6.7.8 = shell",
	"",
	"[local_hosts]",
	"FutureLand.Today = shell",
	"speak-to-manager.bbs = bot",
	"bare.host =",
	"",
	"[class_hosts]",
	"web = futureland.today",
	"shell = futureland.today",
	"bridge = IRC:*, BRIDGE:*",
	"",
	"[public_as_hosts]",
	"bot = speak-to-manager.bbs, thearcade.sys",
	""
].join("\n"));
var cfg = O.readIni(INI);
eq(cfg.listeners["127.0.0.2"], "web", "listener class is lowercased");
eq(cfg.listeners["127.0.0.5"], "bot", "all listeners read");
eq(cfg.publicAs["5.6.7.8"], "shell", "public_as read");
eq(cfg.publicAs["1.2.3.4"], undefined, "commented public_as line ignored");
eq(cfg.localHosts["futureland.today"], "shell", "reserved host key lowercased, note kept");
eq(cfg.localHosts["bare.host"], "local", "reserved host with empty value defaults to local");
eq(cfg.classHosts.bridge.length, 2, "class_hosts list split on commas");
eq(cfg.classHosts.bridge[1], "BRIDGE:*", "class_hosts entries trimmed");
eq(cfg.classHosts.bot, undefined, "class without entry is unrestricted");
eq(cfg.publicAsHosts.bot.length, 2, "public_as_hosts read");
eq(cfg.publicAsHosts.shell, undefined, "public_as_hosts: class without entry is trusted for any host");

/* ---- classify ---- */
function cls(l, r) { return O.classify(l, r, INI); }
eq(cls("127.0.0.2", "127.0.0.1").cls, "web", "listener 127.0.0.2 -> web");
eq(cls("127.0.0.2", "127.0.0.1").via, "listener", "listener via");
eq(cls("127.0.0.4", "127.0.0.1").cls, "bridge", "listener 127.0.0.4 -> bridge");
eq(cls("127.0.0.1", "127.0.0.1").cls, "local", "legacy loopback -> local");
eq(cls("127.0.0.1", "127.0.0.1").via, "loopback", "legacy via");
eq(cls("127.0.0.9", "127.0.0.1").cls, "local", "unlisted loopback address -> local, never a named class");
eq(cls("152.53.142.77", "70.175.100.160").cls, "public", "public listener -> public");
eq(cls("152.53.142.77", "5.6.7.8").cls, "shell", "public_as remote -> its class");
eq(cls("152.53.142.77", "5.6.7.8").via, "public_as", "public_as via");
eq(cls("127.0.0.2", "5.6.7.8").cls, "shell", "public_as wins over listener");
eq(cls("::ffff:127.0.0.3", "::ffff:127.0.0.1").cls, "shell", "v4-mapped listener address");
eq(cls("", "127.0.0.1").cls, "local", "no local address but loopback peer -> local");
eq(cls("", "").cls, "public", "nothing known -> public");
eq(cls(undefined, undefined).cls, "public", "undefined -> public");

/* ---- check ---- */
function write(host, oper, loc, data) {
	var d = data !== undefined ? data : { nick: { name: "Hm Derdoc", host: host, avatar: "x" }, str: "hi", time: 1 };
	return { scope: "chat", func: "QUERY", oper: oper || "WRITE", location: loc || "channels.main.messages", data: d, lock: 2, timeout: -1 };
}
var PUB = { cls: "public", via: "public" }, WEB = { cls: "web" }, SHELL = { cls: "shell" }, BRIDGE = { cls: "bridge" }, BOT = { cls: "bot" }, LOCAL = { cls: "local" };
function chk(origin, pkt) { return O.check(origin, pkt, INI); }

var v;
v = chk(PUB, { scope: "chat", func: "QUERY", oper: "READ", location: "channels.main.history" });
ok(v.allow && v.sender === null, "READ carries no identity: allowed, nothing to audit");
v = chk(PUB, { scope: "chat", func: "QUERY", oper: "SUBSCRIBE", location: "channels.main.messages" });
ok(v.allow && v.sender === null, "SUBSCRIBE allowed, no identity");
v = chk(PUB, { scope: "SOCKET", func: "PING" });
ok(v.allow && v.sender === null, "PING allowed");
v = chk(PUB, write(undefined, "WRITE", "channels.main.messages", { str: "no nick" }));
ok(v.allow && v.sender === null, "write without nick: not ours to judge");
v = chk(PUB, write(undefined, "WRITE", "channels.main.messages", { nick: "a string" }));
ok(v.allow && v.sender === null, "write with non-object nick: not ours to judge");
v = chk(PUB, write(undefined, "WRITE", "channels.main.messages", null));
ok(v.allow && v.sender === null, "write with null data: no crash, allowed");
v = chk(PUB, write("Veleno BBS"));
ok(v.allow && v.sender && v.sender.host === "Veleno BBS" && v.sender.name === "Hm Derdoc", "public with its own BBS host: admitted and audited");
v = chk(PUB, write("futureland.today"));
ok(!v.allow && /reserved/.test(v.reason) && /bbs_id/.test(v.reason), "public claiming futureland.today: refused, reason names bbs_id");
v = chk(PUB, write("FUTURELAND.TODAY"));
ok(!v.allow, "reserved host match is case-insensitive");
v = chk(PUB, write("  futureland.today "));
ok(!v.allow, "reserved host match trims whitespace");
v = chk(PUB, write("speak-to-manager.bbs"));
ok(!v.allow, "public claiming a bot persona host: refused");
v = chk(PUB, write("bare.host"));
ok(!v.allow, "reserved host with empty value still reserved");
v = chk(PUB, write("futureland.today", "PUSH", "channels.main.history"));
ok(!v.allow, "PUSH to history is judged too");
v = chk(PUB, write("futureland.today", "UNSHIFT", "channels.main.history"));
ok(!v.allow, "UNSHIFT judged");
v = chk(PUB, write("futureland.today", "SPLICE", "channels.main.history"));
ok(!v.allow, "SPLICE judged");
v = chk(PUB, write("futureland.today", "WRITE", "channels.Hm Derdoc.messages"));
ok(!v.allow, "a forged PM is judged like a room write");
v = chk(PUB, write("futureland.today", "write"));
ok(!v.allow, "oper compared case-insensitively");
v = chk(PUB, write(""));
ok(v.allow, "public with empty host: admitted (nothing claimed)");
v = chk(WEB, write("futureland.today"));
ok(v.allow, "web sending the BBS name: admitted");
v = chk(WEB, write("Veleno BBS"));
ok(!v.allow && /web client/.test(v.reason), "web posing as another board: refused");
v = chk(SHELL, write("futureland.today"));
ok(v.allow, "shell sending the BBS name: admitted");
v = chk(SHELL, write("speak-to-manager.bbs"));
ok(!v.allow, "shell posing as a bot persona: refused");
v = chk(BRIDGE, write("IRC:irc.bbses.info/#futureland"));
ok(v.allow, "bridge with IRC: host admitted");
v = chk(BRIDGE, write("BRIDGE:telegram:telegram/-1003897197850"));
ok(v.allow, "bridge with BRIDGE: host admitted");
v = chk(BRIDGE, write("futureland.today"));
ok(!v.allow, "bridge posing as the BBS: refused");
v = chk(BOT, write("speak-to-manager.bbs"));
ok(v.allow && !v.origin, "bot listener with a persona host: admitted");
v = chk(BOT, write("anything.at.all"));
ok(v.allow && !v.origin, "bot listener with another host: [public_as_hosts] does not restrict listener clients");
v = chk(LOCAL, write("futureland.today"));
ok(v.allow, "legacy local: unrestricted");

/* a [public_as] address is trusted only for its class's [public_as_hosts]:
   the sysop's home box runs the bots and, now and then, a standalone door */
var HOME = { cls: "bot", via: "public_as" };
v = chk(HOME, write("speak-to-manager.bbs"));
ok(v.allow && !v.origin, "public_as bot with a persona host: admitted as bot");
v = chk(HOME, write("ThEaRcAdE.sys"));
ok(v.allow && !v.origin, "public_as persona host matched case-insensitively");
v = chk(HOME, write("standalone.test"));
ok(v.allow && v.origin && v.origin.cls === "public" && v.origin.via === "public_as:bot", "public_as bot with another host: admitted, but the connection becomes public");
v = chk(HOME, write("futureland.today"));
ok(!v.allow && /reserved/.test(v.reason) && v.origin && v.origin.cls === "public", "public_as bot claiming the BBS: judged as public, refused, demotion reported");
v = chk(HOME, write("speak-to-manager.bbs", "PUSH", "channels.main.history"));
ok(v.allow && !v.origin, "PUSH with a persona host: still bot");
v = chk({ cls: "shell", via: "public_as" }, write("Veleno BBS"));
ok(!v.allow && !v.origin && /shell client/.test(v.reason), "public_as shell (no public_as_hosts entry) with another board's host: [class_hosts] refuses as before");
v = chk({ cls: "shell", via: "public_as" }, write("futureland.today"));
ok(v.allow && !v.origin, "public_as shell with the BBS host: shell");
v = chk({ cls: "local", via: "public_as" }, write("anything.at.all"));
ok(v.allow && !v.origin, "public_as class with no entry anywhere: unrestricted, never demoted");
v = chk({ cls: "bot", via: "listener" }, write("standalone.test"));
ok(v.allow && !v.origin, "a listener bot is never demoted and bot has no [class_hosts] entry: admitted as bot");
v = chk({ cls: "bot", via: "PUBLIC_AS" }, write("standalone.test"));
ok(v.allow && v.origin && v.origin.cls === "public", "via compared case-insensitively");
v = chk(undefined, write("futureland.today"));
ok(!v.allow, "unknown origin is treated as public");
v = chk({ cls: "PUBLIC" }, write("futureland.today"));
ok(!v.allow, "class compared case-insensitively");

/* ---- hot reload ---- */
bumpClock();
writeFile(INI, [
	"[listeners]", "127.0.0.2 = web",
	"[public_as]", "70.175.100.160 = shell",
	"[local_hosts]", "futureland.today = shell",
	"[class_hosts]", "web = futureland.today", ""
].join("\n"));
eq(cls("152.53.142.77", "70.175.100.160").cls, "shell", "edited ini is picked up without restart");
eq(cls("127.0.0.3", "127.0.0.1").cls, "local", "removed listener is gone after reload");
v = chk(PUB, write("speak-to-manager.bbs"));
ok(v.allow, "removed reserved host is no longer reserved");

/* ---- broken ini keeps the previous rules ---- */
bumpClock();
var broken = new File(INI);
ok(broken.open("w"), "can truncate ini for the broken-file case");
broken.close();
ok(file_exists(INI) && file_size(INI) === 0, "ini is now empty (parses to nothing)");
/* an empty ini is valid and parses to no rules: nothing reserved */
v = chk(PUB, write("futureland.today"));
ok(v.allow, "empty ini: nothing reserved");

/* unreadable: make the path a directory so open('r') fails */
bumpClock();
file_remove(INI);
mkdir(INI);
eq(cls("152.53.142.77", "70.175.100.160").cls, "public", "ini unreadable: rules kept from last good read (empty), classify still works");
rmdir(INI);

/* ---- missing ini: defaults ---- */
var MISSING = DIR + "nope.ini";
eq(O.classify("127.0.0.2", "127.0.0.1", MISSING).cls, "local", "missing ini: loopback is local");
eq(O.classify("152.53.142.77", "1.2.3.4", MISSING).cls, "public", "missing ini: non-loopback is public");
v = O.check({ cls: "public" }, write("futureland.today"), MISSING);
ok(v.allow, "missing ini: nothing reserved (fail open, logged)");

/* ---- the live ini must say what we deploy ---- */
var live = O.readIni(system.ctrl_dir + "chat_origins.ini");
eq(live.listeners["127.0.0.2"], "web", "live ini: 127.0.0.2 is web");
eq(live.listeners["127.0.0.3"], "shell", "live ini: 127.0.0.3 is shell");
eq(live.listeners["127.0.0.4"], "bridge", "live ini: 127.0.0.4 is bridge");
eq(live.listeners["127.0.0.5"], "bot", "live ini: 127.0.0.5 is bot");
ok(live.localHosts["futureland.today"] !== undefined, "live ini: futureland.today reserved");
ok(live.localHosts[system.name.toLowerCase()] !== undefined, "live ini: system.name (" + system.name + ") is reserved");
ok(live.classHosts.web && O.globMatch(live.classHosts.web[0], system.name), "live ini: web may send system.name");
ok(live.classHosts.shell && O.globMatch(live.classHosts.shell[0], system.name), "live ini: shell may send system.name");
eq(live.publicAs["70.175.100.160"], "bot", "live ini: the sysop's home (bot personas) is class bot");
eq(live.publicAs["192.99.119.91"], "bridge", "live ini: the remote IRC bridge is class bridge");
ok(live.classHosts.bridge && O.globMatch(live.classHosts.bridge[0], "IRC:irc.bbses.info/#futureland"), "live ini: the IRC bridge's host passes the bridge class rule");

print("chat_origin_unit: " + pass + " passed, " + fail + " failed");
exit(fail ? 1 : 0);

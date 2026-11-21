/* chat_identity_unit.js - unit tests for mods/load/chat_identity.js
 *
 *   /sbbs/exec/jsexec -c /sbbs/ctrl /sbbs/mods/test/chat_identity_unit.js
 *
 * The module alone: mailbox/origin, avatar stamping, every judgement
 * outcome per connection class, packet rewriting, read/subscribe gating
 * with redirect + alias, persistence and external edits, config. Exit 1 on
 * any failure.
 */
var LIB = "/sbbs/mods/load/chat_identity.js";
var DIR = system.temp_dir + "chat_identity_unit/";
var REG = DIR + "registry.json";
var INI = DIR + "rules.ini";
var pass = 0, fail = 0;
function ok(c, what) { if (c) { pass++; return; } fail++; print("FAIL: " + what); }
function eq(a, b, what) { ok(a === b, what + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")"); }
function writeFile(p, t) { var f = new File(p); if (!f.open("w")) throw new Error("write " + p); f.write(t); f.close(); }
function bump() { mswait(1100); }
mkpath(DIR);
if (file_exists(REG)) file_remove(REG);
if (file_exists(INI)) file_remove(INI);

var scope = {};
var I = load(scope, LIB);
ok(I && I.create && scope.ChatIdentity === I, "library loads; last statement is the object");

/* ---- helpers ---- */
eq(I.origin("Veleno BBS"), "Veleno_BBS", "origin replaces spaces");
eq(I.origin("futureland.today"), "futureland_today", "origin replaces dots");
eq(I.origin("IRC:irc.bbses.info/#futureland"), "IRC_irc_bbses_info__futureland", "origin replaces punctuation");
eq(I.mailboxFor("krueger", "Veleno BBS"), "krueger@Veleno_BBS", "mailbox is name@origin");

function fakeAvatar() { var s = ""; for (var i = 0; i < 60; i++) s += String.fromCharCode(0x41 + (i % 26)) + String.fromCharCode(0x1F); return base64_encode(s); }
var av = fakeAvatar();
var stamped = I.stampAvatar(av);
var bin = base64_decode(stamped);
eq(bin.length, I.AV_SIZE, "stamped avatar keeps its 120 bytes");
function cell(s, r, c) { var at = (r * 10 + c) * 2; return [s.charCodeAt(at), s.charCodeAt(at + 1)]; }
eq(bin.charAt(0) + bin.charAt(18) + bin.charAt(100) + bin.charAt(118), "????", "a ? in each corner cell (top-left, top-right, bottom-left, bottom-right)");
ok([1, 19, 101, 119].every(function (i) { return bin.charCodeAt(i) === I.DEFAULT_CORNER_ATTR; }), "corner attr on all four corners");
eq(I.DEFAULT_CORNER_ATTR, 0x4F, "default corner attr is white on red");
eq(I.DEFAULT_BADGE_ATTR, 0x04, "default frame attr is red on black");
ok([1, 2, 3, 4, 5, 6, 7, 8].every(function (c) { return cell(bin, 0, c)[0] === 0xDF && cell(bin, 0, c)[1] === 0x04; }), "top edge: upper half blocks, red on black");
ok([1, 2, 3, 4, 5, 6, 7, 8].every(function (c) { return cell(bin, 5, c)[0] === 0xDC && cell(bin, 5, c)[1] === 0x04; }), "bottom edge: lower half blocks");
ok([1, 2, 3, 4].every(function (r) { return cell(bin, r, 0)[0] === 0xDD && cell(bin, r, 0)[1] === 0x04; }), "left edge: left half blocks");
ok([1, 2, 3, 4].every(function (r) { return cell(bin, r, 9)[0] === 0xDE && cell(bin, r, 9)[1] === 0x04; }), "right edge: right half blocks");
/* the interior (rows 1-4, cols 1-8) is the picture and must survive */
function body(b) { var s = base64_decode(b), out = ""; for (var r = 1; r < 5; r++) out += s.substr((r * 10 + 1) * 2, 16); return out; }
eq(body(stamped), body(av), "every interior cell untouched");
eq(base64_decode(I.stampAvatar(av, 0x0C, 0x1F)).charCodeAt(3), 0x0C, "frame attr argument honoured");
eq(base64_decode(I.stampAvatar(av, 0x0C, 0x1F)).charCodeAt(1), 0x1F, "corner attr argument honoured");
ok(I.hasBadge(stamped) && !I.hasBadge(av), "hasBadge sees the cells");
eq(I.stampAvatar(stamped), stamped, "stamping twice is idempotent");
eq(I.stampAvatar(""), "", "no avatar: nothing is invented");
eq(I.stampAvatar("not base64!!"), "", "garbage avatar: nothing invented, no crash");
eq(I.stampAvatar(base64_encode("too short")), "", "wrong-size avatar: nothing invented");

/* ---- a registry to judge against ---- */
var T = Date.now();
writeFile(REG, JSON.stringify({ version: 1, claims: [], names: {
	"hm derdoc": { name: "Hm Derdoc", local: true, usernum: 1, sources: [{ kind: "local" }], first: T, last: T },
	"krueger": { name: "krueger", local: true, usernum: 7, sources: [{ kind: "local" }], first: T, last: T },
	"karen": { name: "Karen", local: false, sources: [{ kind: "bbs", host: "speak-to-manager.bbs", ips: ["70.175.100.160"], first: T, last: T, status: "held" }], first: T, last: T },
	"mindsurfer": { name: "Mindsurfer", local: false, sources: [{ kind: "bbs", host: "Funtopia BBS", ips: ["46.142.12.248"], first: T, last: T, status: "held" }], first: T, last: T },
	"darksix": { name: "darksix", local: true, sources: [{ kind: "local" }, { kind: "bbs", host: "DaRKLoRD", ips: ["65.185.65.170"], first: T, last: T, status: "separate" }], first: T, last: T }
} }));
var fakeDb = { data: { public_channels: { main: {}, lobby: {}, GameBot: {} }, web_rooms: { "Hm Derdoc": {} } } };
var state = {};
var looked = [];	/* (name, host) the module asked the avatar library for */
var libAvatars = { "hm derdoc": fakeAvatar() };
var id = I.create({ state: state, registryPath: REG, iniPath: INI, db: fakeDb, seed: false, log: function () {},
	avatarLookup: function (name, host) { looked.push([name, host]); return libAvatars[String(name).toLowerCase()] || ""; } });
function client(cls, ip) { return { origin: { cls: cls }, remote_ip_address: ip, sent: [], sendJSON: function (p) { this.sent.push(p); } }; }
function pms(c) { return c.sent.filter(function (p) { return p.func === "UPDATE" && p.data && p.data.nick && p.data.nick.name === "Futureland"; }); }
function lastPm(c) { var l = pms(c); return l.length ? l[l.length - 1] : null; }
var WEB = client("web", "127.0.0.1"), SHELL = client("shell", "127.0.0.1"), LOCAL = client("local", "127.0.0.1"), BOT = client("bot", "127.0.0.1");
var BR = client("bridge", "127.0.0.1");
function pub(ip) { return client("public", ip); }

/* ---- judge ---- */
var v;
eq(id.judge(WEB, "Hm Derdoc", "futureland.today").state, "held", "web: own account held");
eq(id.judge(SHELL, "HM DERDOC", "futureland.today").state, "held", "name compare is case-insensitive");
eq(id.judge(SHELL, "Newbie", "futureland.today").state, "new", "shell: unheld name becomes held (no prompt)");
ok(id.registry().names["newbie"] && id.registry().names["newbie"].local, "...and is recorded as a local account");
eq(id.judge(BOT, "Newbie", "x").state, "held", "bot listener is a trusted class");
v = id.judge(pub("1.2.3.4"), "Hm Derdoc", "Veleno BBS");
eq(v.state, "contested", "public claiming a local account: contested");
eq(v.mailbox, "Hm Derdoc@Veleno_BBS", "...with a name@origin mailbox");
ok(/held by an account on this BBS/.test(v.text), "...and says who holds it");
ok(id.registry().claims.length === 1 && id.registry().claims[0].ip === "1.2.3.4", "contested sighting recorded as a claim");
id.judge(pub("1.2.3.4"), "Hm Derdoc", "Veleno BBS");
ok(id.registry().claims.length === 1 && id.registry().claims[0].count === 2, "repeat sighting counts, no duplicate claim");
eq(id.judge(pub("1.2.3.4"), "krueger", "Veleno BBS").state, "contested", "public krueger vs local krueger: contested");
eq(id.judge(pub("46.142.12.248"), "Mindsurfer", "Funtopia BBS").state, "held", "known board from its address: held");
eq(id.judge(pub("46.142.12.248"), "Mindsurfer", "funtopia bbs").state, "held", "host compare is case-insensitive");
v = id.judge(pub("9.9.9.9"), "Mindsurfer", "Funtopia BBS");
eq(v.state, "contested", "known board from a new address: contested");
ok(/new address/.test(v.text), "...says why");
v = id.judge(pub("9.9.9.9"), "Mindsurfer", "Other BBS");
eq(v.state, "contested", "another board using a held remote name: contested");
ok(/a user of Funtopia BBS/.test(v.text), "...names the holding board");
eq(id.judge(pub("70.175.100.160"), "Karen", "speak-to-manager.bbs").state, "held", "the sysop's home bot: held from its address");
eq(id.judge(pub("5.5.5.5"), "Karen", "speak-to-manager.bbs").state, "contested", "a stranger as Karen: contested");
eq(id.judge(pub("8.8.8.8"), "Cowboy", "Ghost BBS").state, "new", "public unheld name: becomes holder");
eq(id.judge(pub("8.8.8.8"), "Cowboy", "Ghost BBS").state, "held", "...and is held next time");
eq(id.judge(pub("8.8.8.9"), "Cowboy", "Ghost BBS").state, "contested", "...but not from another address");
eq(id.judge(WEB, "Cowboy", "futureland.today").state, "contested", "a local user taking a remotely held name: contested (this BBS is just another board)");
eq(id.judge(BR, "mro", "IRC:x/#y").state, "new", "bridge unheld name: passes");
ok(!id.registry().names["mro"], "...and a bridge never becomes a holder");
v = id.judge(BR, "Hm Derdoc", "IRC:x/#y");
eq(v.state, "contested", "bridge using a held name: contested");
eq(v.mailbox, "Hm Derdoc@IRC_x__y", "...mailbox from the bridge host");
v = id.judge(pub("65.185.65.170"), "darksix", "DaRKLoRD");
eq(v.state, "separate", "source marked separate: no badge state");
eq(v.mailbox, "darksix@DaRKLoRD", "...but keeps its own mailbox");
eq(id.judge(pub("1.1.1.1"), "", "x").state, "new", "empty name: nothing to judge");
ok(!id.registry().names[""], "...and no entry");
v = id.judge(pub("2.2.2.2"), "NoHost", "");
eq(v.state, "new", "public with no host: still becomes holder");
eq(id.registry().names["nohost"].sources[0].host, "2.2.2.2", "...host recorded as its address");

/* ---- handle(): packet rewriting ---- */
function wpkt(oper, loc, nick) { return { scope: "chat", func: "QUERY", oper: oper, location: loc, data: { nick: nick, str: "hi", time: 1 }, lock: 2, timeout: -1 }; }
var c1 = pub("1.2.3.4");
var p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "Veleno BBS", avatar: av });
var r = id.handle(c1, p);
ok(r.allow, "contested write is admitted (badged, not refused)");
ok(I.hasBadge(p.data.nick.avatar), "...avatar stamped");
eq(p.data.nick.mailbox, "Hm Derdoc@Veleno_BBS", "...mailbox set");
eq(p.data.nick.verify.state, "contested", "...verify field set");
eq(c1.identity.state, "contested", "...connection bound as contested");
p = wpkt("PUSH", "channels.main.history", { name: "Hm Derdoc", host: "Veleno BBS", avatar: av });
id.handle(c1, p);
ok(I.hasBadge(p.data.nick.avatar) && p.data.nick.mailbox, "history PUSH badged the same way");
ok(looked.length === 0, "a sender that sent an avatar is not looked up");
/* the Telegram case: a contested sender with no avatar of its own */
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "BRIDGE:telegram:x" });
id.handle(BR, p);
ok(looked.length === 1 && looked[0][0] === "Hm Derdoc", "no avatar sent: the sender's real avatar is looked up by name");
ok(I.hasBadge(p.data.nick.avatar) && body(p.data.nick.avatar) === body(libAvatars["hm derdoc"]), "...and THAT avatar carries the badge, not a blank one");
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "Veleno BBS", avatar: "garbage!!" });
id.handle(c1, p);
ok(I.hasBadge(p.data.nick.avatar) && body(p.data.nick.avatar) === body(libAvatars["hm derdoc"]), "malformed avatar sent: the real one is used instead");
p = wpkt("WRITE", "channels.main.messages", { name: "krueger", host: "BRIDGE:telegram:x", avatar: "" });
id.handle(BR, p);
ok(p.data.nick.avatar === undefined && p.data.nick.verify.state === "contested" && p.data.nick.mailbox, "no avatar anywhere: none invented; badge state and mailbox still set");
var c2 = pub("46.142.12.248");
p = wpkt("WRITE", "channels.main.messages", { name: "Mindsurfer", host: "Funtopia BBS", avatar: av, verify: { state: "held" }, mailbox: "Hm Derdoc@x" });
id.handle(c2, p);
ok(!I.hasBadge(p.data.nick.avatar), "held write untouched");
eq(p.data.nick.verify, undefined, "a sender cannot declare its own standing");
eq(p.data.nick.mailbox, undefined, "a door cannot carry a mailbox it was not given");
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "futureland.today", avatar: av, verify: { state: "contested" } });
id.handle(WEB, p);
eq(p.data.nick.verify, undefined, "trusted write: forged verify removed");
ok(!I.hasBadge(p.data.nick.avatar), "trusted write: no badge");
var c3 = pub("3.3.3.3");
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "", avatar: av });
id.handle(c3, p);
eq(p.data.nick.host, "3.3.3.3", "public write with no host: host becomes its address");
eq(p.data.nick.mailbox, "Hm Derdoc@3_3_3_3", "...and the mailbox follows");
p = { scope: "chat", func: "QUERY", oper: "WRITE", location: "channels.main.messages", data: { str: "no nick" } };
ok(id.handle(c3, p).allow && p.data.nick === undefined, "write without nick: passes untouched");

/* ---- SUBSCRIBE with nick/system binds and redirects ---- */
var forger = pub("1.2.3.4");
p = { scope: "chat", func: "QUERY", oper: "SUBSCRIBE", location: "channels.Hm Derdoc.messages", nick: "Hm Derdoc", system: "Veleno BBS", timeout: -1 };
r = id.handle(forger, p);
ok(r.allow && r.redirected === "channels.Hm Derdoc@Veleno_BBS.messages", "forger's mailbox subscribe redirected to its own mailbox");
eq(p.location, "channels.Hm Derdoc@Veleno_BBS.messages", "...packet location rewritten");
eq(forger.locAlias["channels.Hm Derdoc@Veleno_BBS.messages"], "channels.Hm Derdoc.messages", "...alias maps deliveries back");
p = { scope: "chat", func: "QUERY", oper: "SLICE", location: "channels.Hm Derdoc.history", data: { start: -50 }, lock: 1, timeout: 4000 };
r = id.handle(forger, p);
ok(r.allow && p.location === "channels.Hm Derdoc@Veleno_BBS.history", "forger's history read redirected");
p = { scope: "chat", func: "QUERY", oper: "SUBSCRIBE", location: "channels.main.messages", nick: "Hm Derdoc", system: "Veleno BBS", timeout: -1 };
r = id.handle(forger, p);
ok(r.allow && p.location === "channels.main.messages", "forger's room subscribe untouched");
var holder = pub("46.142.12.248");
p = { scope: "chat", func: "QUERY", oper: "SUBSCRIBE", location: "channels.Mindsurfer.messages", nick: "Mindsurfer", system: "Funtopia BBS", timeout: -1 };
r = id.handle(holder, p);
ok(r.allow && !r.redirected && p.location === "channels.Mindsurfer.messages", "holder subscribes to its own mailbox untouched");

/* ---- gate ---- */
function g(c, oper, loc) { return id.gate(c, { scope: "chat", func: "QUERY", oper: oper, location: loc }); }
ok(g(WEB, "DELETE", "public_channels.main").allow && g(SHELL, "WRITE", "channels.krueger.history").allow && g(LOCAL, "DELETE", "channels.main").allow, "trusted classes are not gated");
ok(!g(c3, "WRITE", "public_channels.x").allow && g(c3, "READ", "public_channels").allow, "public: website records read-only");
ok(!g(c3, "WRITE", "web_pm.Hm Derdoc.history").allow, "public: web_pm read-only");
ok(!g(c3, "WRITE", "somewhere.else").allow && g(c3, "READ", "somewhere.else").allow, "public: no writes outside channels");
ok(g(c3, "WRITE", "channels.main.messages").allow, "public: room write ok");
ok(g(c3, "SUBSCRIBE", "channels.main.messages").allow && g(c3, "WHO", "channels.main.messages").allow, "public: room subscribe/who ok");
ok(g(c3, "PUSH", "channels.main.history").allow && g(c3, "SLICE", "channels.main.history").allow && g(c3, "READ", "channels.main.history").allow, "public: room history append/read ok");
ok(!g(c3, "WRITE", "channels.main.history").allow && !g(c3, "DELETE", "channels.main.history").allow && !g(c3, "SPLICE", "channels.main.history").allow && !g(c3, "POP", "channels.main.history").allow, "public: room history never rewritten");
ok(!g(c3, "DELETE", "channels.main").allow && !g(c3, "WRITE", "channels.main").allow, "public: room itself never rewritten");
ok(g(c3, "WRITE", "channels.main.tvtuner").allow, "public: other room keys (tvtuner) ok");
ok(g(c3, "WRITE", "channels.GameBot.messages").allow && g(c3, "SUBSCRIBE", "channels.lobby.messages").allow, "public: rooms from public_channels recognised");
var other = pub("7.7.7.7");
id.handle(other, { scope: "chat", func: "QUERY", oper: "SUBSCRIBE", location: "channels.main.messages", nick: "Someone", system: "Some BBS", timeout: -1 });
ok(!g(other, "SUBSCRIBE", "channels.Hm Derdoc.messages").allow && g(other, "WRITE", "channels.Hm Derdoc.messages").allow, "a stale web_rooms entry named like a user does not unprotect the mailbox (live data has one)");
ok(g(other, "SUBSCRIBE", "channels.lobby.messages").allow, "...while real rooms stay rooms");
ok(g(c3, "WRITE", "channels.brandnew.messages").allow && g(c3, "SUBSCRIBE", "channels.brandnew.messages").allow && g(c3, "SLICE", "channels.brandnew.history").allow, "public: an unknown name is a new room, as before");
ok(!g(c3, "SUBSCRIBE", "channels.krueger.messages").allow, "public: someone else's mailbox: no subscribe");
ok(!g(c3, "READ", "channels.krueger.messages").allow && !g(c3, "WHO", "channels.krueger.messages").allow, "public: ...no read/who");
ok(!g(c3, "SLICE", "channels.krueger.history").allow && !g(c3, "READ", "channels.krueger.history").allow, "public: ...no history read");
ok(g(c3, "WRITE", "channels.krueger.messages").allow, "public: sending a PM to the holder ok");
ok(g(c3, "PUSH", "channels.krueger.history").allow, "public: PM sender appends to the recipient's history ok");
ok(!g(c3, "WRITE", "channels.krueger.history").allow && !g(c3, "DELETE", "channels.krueger.history").allow, "public: ...but never rewrites it");
ok(!g(c3, "DELETE", "channels.krueger").allow && !g(c3, "WRITE", "channels.krueger").allow, "public: mailbox itself never rewritten");
ok(!g(c3, "SUBSCRIBE", "channels.Hm Derdoc@Veleno_BBS.messages").allow, "public: a contested sender's mailbox is protected from others too");
ok(g(forger, "SUBSCRIBE", "channels.Hm Derdoc@Veleno_BBS.messages").allow, "...but open to that sender");
ok(g(holder, "SUBSCRIBE", "channels.Mindsurfer.messages").allow && g(holder, "SLICE", "channels.Mindsurfer.history").allow && g(holder, "DELETE", "channels.Mindsurfer.history").allow, "holder: full access to its own mailbox");
ok(!g(holder, "SLICE", "channels.krueger.history").allow, "holder: not to another's");
var anon = pub("4.4.4.4");
ok(!g(anon, "SUBSCRIBE", "channels.krueger.messages").allow, "unidentified public: no mailbox subscribe");
var BR2 = client("bridge", "127.0.0.1");
ok(g(BR2, "SUBSCRIBE", "channels.main.messages").allow && !g(BR2, "SUBSCRIBE", "channels.krueger.messages").allow && !g(BR2, "SLICE", "channels.krueger.history").allow, "bridge class gated like public");
ok(!g(c3, "WRITE", "channels").allow && g(c3, "READ", "channels").allow, "public: channel list read-only");

/* ---- persistence ---- */
ok(state.dirty, "judgements made the registry dirty");
ok(id.save(true), "save writes");
var f2 = new File(REG); ok(f2.open("r"), "registry file readable after save"); var back = JSON.parse(f2.read()); f2.close();
ok(back.names["cowboy"] && back.names["cowboy"].sources[0].ips[0] === "8.8.8.8", "new holder persisted with its address");
ok(back.names["newbie"] && back.names["newbie"].local, "new local account persisted");
ok(back.claims.length >= 3, "claims persisted");
var state2 = {};
var id2 = I.create({ state: state2, registryPath: REG, iniPath: INI, db: fakeDb, seed: false, log: function () {} });
eq(id2.judge(pub("8.8.8.8"), "Cowboy", "Ghost BBS").state, "held", "a fresh instance reads the saved registry");
/* external edit (the admin CLI) while idle: picked up on next use */
bump();
back.names["mindsurfer"].sources[0].ips.push("9.9.9.9");
writeFile(REG, JSON.stringify(back));
eq(id2.judge(pub("9.9.9.9"), "Mindsurfer", "Funtopia BBS").state, "held", "an address added by hand is honoured without restart");
/* missing file: seeds (here seed:false -> empty) */
var state3 = {};
var id3 = I.create({ state: state3, registryPath: DIR + "none.json", iniPath: INI, db: fakeDb, seed: false, log: function () {} });
eq(id3.judge(pub("1.1.1.1"), "Anyone", "Any BBS").state, "new", "empty registry: first sender holds");

/* ---- first-run seeding from the origin audit log ---- */
var AUD = DIR + "audit.log";
writeFile(AUD, [
	JSON.stringify({ t: "x", cls: "public", via: "public", lip: "1.1.1.1", rip: "65.185.65.170", name: "ACiDiTiTTY", host: "-=DaRKLoRD=-", oper: "WRITE", loc: "channels.main.messages", ok: true }),
	JSON.stringify({ t: "x", cls: "public", via: "public", lip: "1.1.1.1", rip: "65.185.65.171", name: "ACiDiTiTTY", host: "-=DaRKLoRD=-", oper: "PUSH", loc: "channels.main.history", ok: true }),
	JSON.stringify({ t: "x", cls: "public", via: "public", lip: "1.1.1.1", rip: "192.99.119.91", name: "mro", host: "IRC:irc.bbses.info/#futureland", oper: "WRITE", loc: "channels.main.messages", ok: true }),
	JSON.stringify({ t: "x", cls: "public", via: "public", lip: "1.1.1.1", rip: "2.2.2.2", name: "Hm Derdoc", host: "Veleno BBS", oper: "WRITE", loc: "channels.main.messages", ok: false, reason: "reserved" }),
	JSON.stringify({ t: "x", cls: "bridge", via: "listener", lip: "127.0.0.4", rip: "127.0.0.1", name: "HM Derdok", host: "BRIDGE:telegram:x", oper: "WRITE", loc: "channels.main.messages", ok: true }),
	"not json at all", ""
].join("\n"));
var state4 = {};
var id4 = I.create({ state: state4, registryPath: DIR + "seeded.json", iniPath: INI, db: fakeDb, seed: true, auditLogs: [DIR + "missing.log", AUD], log: function () {} });
var reg4 = id4.registry();
ok(reg4.names["acidititty"] && reg4.names["acidititty"].sources[0].host === "-=DaRKLoRD=-", "seed: a public writer becomes holder of its name");
ok(reg4.names["acidititty"].sources[0].ips.length === 2, "seed: every address it used is linked");
ok(!reg4.names["mro"], "seed: an IRC: host seen as public never holds");
ok(!reg4.names["hm derdok"] || reg4.names["hm derdok"].local, "seed: a bridge-class line never creates a remote holder");
ok(reg4.names["hm derdoc"] && reg4.names["hm derdoc"].local, "seed: this BBS's accounts are seeded as local holders");
ok(!(reg4.names["hm derdoc"].sources.length > 1), "seed: a refused forgery is not linked to the account");
ok(Object.keys(reg4.names).length > 300, "seed: walked the user base");

/* ---- linking by code over PMs ---- */
var REG2 = DIR + "registry2.json";
writeFile(REG2, JSON.stringify({ version: 1, claims: [], names: {
	"hm derdoc": { name: "Hm Derdoc", local: true, usernum: 1, sources: [{ kind: "local" }], first: T, last: T },
	"krueger": { name: "krueger", local: true, usernum: 7, sources: [{ kind: "local" }], first: T, last: T },
	"mindsurfer": { name: "Mindsurfer", local: false, sources: [{ kind: "bbs", host: "Funtopia BBS", ips: ["46.142.12.248"], first: T, last: T, status: "held" }], first: T, last: T }
} }));
var live = [];
var seq = 0;
var idL = I.create({ state: {}, registryPath: REG2, iniPath: INI, db: fakeDb, seed: false, log: function () {},
	clients: function () { return live; }, random: function () { seq = (seq + 7) % 10; return seq / 10; } });
eq(idL.config().serviceNick, "Futureland", "service nick derived from system.name (" + system.name + ")");
function W(c, name, host, text, loc) { var pk = wpkt("WRITE", loc || "channels.main.messages", { name: name, host: host, avatar: av }); pk.data.str = text || "hi"; return idL.handle(c, pk); }

var fg = pub("1.2.3.4"); live.push(fg);
W(fg, "Hm Derdoc", "Veleno BBS");
ok(pms(fg).length === 1, "contested sender is prompted on its first write");
var pr = lastPm(fg);
ok(pr && pr.location === "channels.Hm Derdoc.messages" && pr.data.nick.host === system.name, "prompt is a PM at the sender's own mailbox location (what a door shows as private)");
var codeM = /\/msg Futureland link (\d{6})/.exec(pr.data.str);
ok(!!codeM, "prompt carries the command with a 6-digit code");
ok(/15 minutes/.test(pr.data.str) && /Hm Derdoc@Veleno_BBS/.test(pr.data.str), "prompt says how long it lasts and how to ignore it");
ok(pr.data["private"] && pr.data["private"].to && pr.data["private"].to.name === "Hm Derdoc" && pr.data["private"].to.host === "Veleno BBS", "prompt envelope names the recipient in private.to (the JS door shows a PM only with it)");
var code = codeM && codeM[1];
var cl = idL.findClaim("Hm Derdoc", "Veleno BBS", "1.2.3.4");
ok(cl && cl.code === code && idL.codeValid(cl), "code stored on the claim and valid");
W(fg, "Hm Derdoc", "Veleno BBS", "again");
ok(pms(fg).length === 1, "not prompted twice on one connection");
var fg2 = pub("1.2.3.4"); live.push(fg2);
W(fg2, "Hm Derdoc", "Veleno BBS");
ok(pms(fg2).length === 0, "a reconnect within the prompt window is not nagged again");

var r2 = W(WEB, "Hm Derdoc", "futureland.today", "link 000000", "channels.Futureland.messages");
ok(r2.allow === false && r2.handled === true, "a message to the service nick is handled, never stored or broadcast");
ok(/isn't one I gave/.test(lastPm(WEB).data.str), "wrong code: told so");
eq(cl.attempts, 1, "wrong code counts against the live code");
W(WEB, "Hm Derdoc", "futureland.today", "hello?", "channels.Futureland.messages");
ok(/I only understand/.test(lastPm(WEB).data.str), "other text to the service nick: usage");
W(WEB, "Hm Derdoc", "futureland.today", "/msg Futureland link 111111", "channels.Futureland.messages");
ok(/isn't one I gave/.test(lastPm(WEB).data.str), "the /msg prefix form is understood");
/* the same command typed in a room (a client with no way to address the service nick) */
var nPm = pms(WEB).length;
var r3 = W(WEB, "Hm Derdoc", "futureland.today", "link 222222", "channels.main.messages");
ok(r3.allow === false && r3.handled === true && pms(WEB).length === nPm + 1 && /isn't one I gave/.test(lastPm(WEB).data.str), "\"link <code>\" typed in main: handled as the command, answered by PM, never broadcast");
var pk3 = wpkt("PUSH", "channels.main.history", { name: "Hm Derdoc", host: "futureland.today", avatar: av }); pk3.data.str = "link 222222";
ok(idL.handle(WEB, pk3).handled === true, "...and its history copy is swallowed");
ok(W(WEB, "Hm Derdoc", "futureland.today", "link me later", "channels.main.messages").allow, "ordinary text starting with link is a message");
ok(W(WEB, "Hm Derdoc", "futureland.today", "link 333333", "channels.krueger.messages").allow, "the command only counts in a room, not in a PM to someone");
eq(cl.attempts, 3, "a wrong code typed in a room counts against the live code like any other guess");
cl.attempts = 2;	/* give the cases below the guess budget they had before this block */

var impostor = pub("6.6.6.6"); live.push(impostor);
W(impostor, "Hm Derdoc", "Third BBS", "link " + code, "channels.Futureland.messages");
ok(/Only a linked source/.test(lastPm(impostor).data.str), "a contested sender cannot link with a code");
ok(!findSrc(idL.registry().names["hm derdoc"], "Veleno BBS"), "...and nothing was linked");
W(BR, "Hm Derdoc", "IRC:x/#y", "link " + code, "channels.Futureland.messages");
ok(/Only a linked source/.test(lastPm(BR).data.str), "a bridge cannot link either");

fg.locAlias = { "channels.Hm Derdoc@Veleno_BBS.messages": "channels.Hm Derdoc.messages" };
W(WEB, "Hm Derdoc", "futureland.today", "link " + code, "channels.Futureland.messages");
ok(/^Linked: "Hm Derdoc" on Veleno BBS/.test(lastPm(WEB).data.str), "right code from the holder's own login: linked");
ok(lastPm(WEB).data["private"].to.name === "Hm Derdoc" && lastPm(WEB).data["private"].to.host === "futureland.today", "holder's confirmation names the holder in private.to");
var srcV = findSrc(idL.registry().names["hm derdoc"], "Veleno BBS");
ok(srcV && srcV.status === "held" && srcV.ips.indexOf("1.2.3.4") >= 0, "the board and address are now linked sources of the account");
ok(!idL.findClaim("Hm Derdoc", "Veleno BBS", "1.2.3.4"), "claim resolved");
ok(/Linked: you're "Hm Derdoc" here now/.test(lastPm(fg).data.str) && /Linked/.test(lastPm(fg2).data.str), "every live contested connection of that board is told");
ok(lastPm(fg).data["private"].to.host === "Veleno BBS" && lastPm(fg2).data["private"].to.name === "Hm Derdoc", "contested connections' confirmations name them in private.to");
ok(fg.identity.state === "held" && fg.identity.mailbox === "" && Object.keys(fg.locAlias).length === 0, "...re-bound as holder, alias dropped");

/* nick.identity: the verdict every relayed write carries (for the credit bots) */
function idOf(c, name, host, extra) {
	var n = { name: name, host: host, avatar: av };
	if (extra) for (var k in extra) n[k] = extra[k];
	var pk = wpkt("WRITE", "channels.main.messages", n); pk.data.str = "x";
	idL.handle(c, pk);
	return pk.data.nick.identity;
}
var iv = idOf(WEB, "Hm Derdoc", "futureland.today");
ok(iv && iv.state === "held" && iv.account === true && iv.via === "local", "identity: the account holder from this BBS: held, account, via local");
iv = idOf(fg, "Hm Derdoc", "Veleno BBS");
ok(iv && iv.state === "held" && iv.account === true && iv.via === "bbs", "identity: a linked board: held, account, via bbs");
iv = idOf(impostor, "Hm Derdoc", "Third BBS");
ok(iv && iv.state === "contested" && iv.account === false && iv.via === "bbs", "identity: a contested sender: no account");
iv = idOf(pub("9.9.9.9"), "Fresh Face", "Some BBS");
ok(iv && iv.state === "new" && iv.account === false && iv.via === "bbs", "identity: a new remote name: new, no account (uncontested is not verified)");
iv = idOf(WEB, "Brand New Local", "futureland.today");
ok(iv && iv.state === "new" && iv.account === true && iv.via === "local", "identity: a new name from this BBS's own client is an account");
iv = idOf(BR, "Hm Derdoc", "IRC:x/#y");
ok(iv && iv.state === "contested" && iv.account === false && iv.via === "bridge", "identity: a bridge using a held name: contested, via bridge");
iv = idOf(BR, "irc_only", "IRC:x/#y");
ok(iv && iv.state === "new" && iv.account === false && iv.via === "bridge", "identity: a bridge name never has an account");
iv = idOf(pub("8.8.8.8"), "Hm Derdoc", "Veleno BBS", { identity: { state: "held", account: true, via: "local" } });
ok(iv && iv.state === "contested" && iv.account === false && iv.via === "bbs", "identity: a declared verdict is overwritten (new address for a linked board: contested)");
var ivp = wpkt("PUSH", "channels.main.history", { name: "Fresh Face", host: "Some BBS", avatar: av, identity: { account: true } }); ivp.data.str = "x";
idL.handle(pub("9.9.9.9"), ivp);
ok(ivp.data.nick.identity.account === false, "identity: history copies are stamped too");
ok(fg.sent.length === 2 && fg2.sent.length === 1 && !pms(impostor).some(function (p) { return /Linked/.test(p.data.str); }), "nobody else is told");
var pk2 = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "Veleno BBS", avatar: av });
idL.handle(fg, pk2);
ok(!I.hasBadge(pk2.data.nick.avatar) && !pk2.data.nick.verify && !pk2.data.nick.mailbox, "next message from the linked board: no badge, no mailbox");
ok(idL.judge(pub("1.2.3.4"), "Hm Derdoc", "Veleno BBS").state === "held", "a fresh connection from that board is held");
ok(idL.judge(pub("1.2.3.5"), "Hm Derdoc", "Veleno BBS").state === "contested", "...but not from another address");

/* a holder on an already-linked remote board can link too */
var fg3 = pub("7.7.7.7"); live.push(fg3);
W(fg3, "Mindsurfer", "Other BBS");
var code3 = /link (\d{6})/.exec(lastPm(fg3).data.str)[1];
var funtopia = pub("46.142.12.248");
W(funtopia, "Mindsurfer", "Funtopia BBS", "link " + code3, "channels.Futureland.messages");
ok(/^Linked/.test(lastPm(funtopia).data.str) && findSrc(idL.registry().names["mindsurfer"], "Other BBS").status === "held", "a linked remote board can link another board to the same person");

/* expiry and exhaustion */
var fg4 = pub("8.8.8.8"); live.push(fg4);
W(fg4, "krueger", "Veleno BBS");
var cl4 = idL.findClaim("krueger", "Veleno BBS", "8.8.8.8");
var code4 = cl4.code;
cl4.codeAt = Date.now() - 16 * 60 * 1000;
W(WEB, "krueger", "futureland.today", "link " + code4, "channels.Futureland.messages");
ok(/expired/.test(lastPm(WEB).data.str), "expired code: told so, nothing linked");
ok(!findSrc(idL.registry().names["krueger"], "Veleno BBS"), "...nothing linked");
var fg4b = pub("8.8.8.8"); live.push(fg4b);
W(fg4b, "krueger", "Veleno BBS");
ok(pms(fg4b).length === 1 && cl4.code !== code4 && idL.codeValid(cl4), "a new connection after expiry gets a fresh code");
for (var guess = 0; guess < 5; guess++) W(WEB, "krueger", "futureland.today", "link 999999", "channels.Futureland.messages");
ok(cl4.attempts === 5 && !idL.codeValid(cl4), "five wrong guesses kill the code");
W(WEB, "krueger", "futureland.today", "link " + cl4.code, "channels.Futureland.messages");
ok(/expired/.test(lastPm(WEB).data.str), "...even the right one is refused after that");

/* the service nick itself */
var fakeHub = pub("3.3.3.3");
var pk3 = wpkt("WRITE", "channels.main.messages", { name: "Futureland", host: "Evil BBS", avatar: av });
idL.handle(fakeHub, pk3);
ok(I.hasBadge(pk3.data.nick.avatar) && pk3.data.nick.verify.state === "contested", "a remote client posting as the service nick is contested");
ok(idL.registry().names["futureland"] && idL.registry().names["futureland"].system, "service nick is a system entry");
var r3 = idL.handle(fg, { scope: "chat", func: "QUERY", oper: "PUSH", location: "channels.Futureland.history", data: { nick: { name: "Hm Derdoc", host: "Veleno BBS" }, str: "link 1", time: 1 }, lock: 2, timeout: -1 });
ok(r3.allow === false && r3.handled, "a door's history copy of its command is swallowed");
ok(!idL.gate(impostor, { oper: "SUBSCRIBE", location: "channels.Futureland.messages" }).allow, "nobody subscribes to the service nick's mailbox");
ok(idL.gate(fakeHub, { oper: "SUBSCRIBE", location: "channels.Futureland.messages" }).redirected === "channels.Futureland@Evil_BBS.messages", "...a contested sender named like it is redirected to its own name@origin box");
function findSrc(e, host) { for (var i = 0; e && i < e.sources.length; i++) if (e.sources[i].host && e.sources[i].host.toLowerCase() === host.toLowerCase()) return e.sources[i]; return null; }

/* ---- config ---- */
writeFile(INI, "[identity]\nenabled = false\n");
var c4 = pub("1.2.3.4");
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "Veleno BBS", avatar: av });
r = id.handle(c4, p);
ok(r.allow && !I.hasBadge(p.data.nick.avatar) && !p.data.nick.verify && p.data.nick.identity === undefined, "enabled=false: everything passes untouched, no verdict stamped");
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "Veleno BBS", avatar: av, identity: { state: "held", account: true, via: "local" } });
id.handle(c4, p);
ok(p.data.nick.identity === undefined, "enabled=false: a declared verdict is still stripped");
ok(id.handle(c4, { scope: "chat", func: "QUERY", oper: "SLICE", location: "channels.krueger.history" }).allow, "enabled=false: gating is off too");
bump();
writeFile(INI, "[identity]\nenabled = true\nbadge_attr = 31\ntrusted_classes = web, shell\n");
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "Veleno BBS", avatar: av });
id.handle(c4, p);
eq(base64_decode(p.data.nick.avatar).charCodeAt(3), 31, "badge_attr (frame) from ini");
eq(base64_decode(p.data.nick.avatar).charCodeAt(119), I.DEFAULT_CORNER_ATTR, "corner attr stays default when not set");
ok(!g(BOT, "DELETE", "channels.main").allow, "trusted_classes override: bot no longer trusted");
ok(g(WEB, "DELETE", "channels.main").allow, "...web still is");
bump();
writeFile(INI, "[identity]\nenabled = true\nprompt = false\nservice_nick = Hub\n");
var quiet = pub("1.2.3.9");
W(quiet, "Hm Derdoc", "Veleno BBS");
ok(pms(quiet).length === 0 && quiet.sent.length === 0, "prompt = false: contested senders are badged but not messaged");
eq(idL.config().serviceNick, "Hub", "service_nick from ini");
var r4 = W(WEB, "Hm Derdoc", "futureland.today", "link 123456", "channels.Hub.messages");
ok(r4.allow === false && r4.handled, "commands go to the configured nick");
ok(W(WEB, "Hm Derdoc", "futureland.today", "hi", "channels.Futureland.messages").allow, "...and the old one is an ordinary mailbox again");

/* a [public_as] connection is its class only for the hosts under [class_hosts]:
   the sysop's home box runs the bot personas and, now and then, a standalone door */
bump();
writeFile(INI, "[identity]\nenabled = true\n[public_as_hosts]\nbot = speak-to-manager.bbs, thearcade.sys\n");
function homeClient(via) { var c = client("bot", "70.175.100.160"); c.origin.via = via || "public_as"; return c; }
var home = homeClient();
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "standalone.test", avatar: av });
r = id.handle(home, p);
ok(r.allow && I.hasBadge(p.data.nick.avatar) && p.data.nick.verify && p.data.nick.verify.state === "contested", "public_as bot sending a non-persona host: judged as public, the held name is badged");
eq(id.judge(home, "Hm Derdoc", "standalone.test").state, "contested", "...judge agrees");
var karen = homeClient();
p = wpkt("WRITE", "channels.main.messages", { name: "GameBot", host: "thearcade.sys", avatar: av });
r = id.handle(karen, p);
ok(r.allow && !I.hasBadge(p.data.nick.avatar) && !p.data.nick.verify, "public_as bot with a persona host: trusted, no badge");
ok(!g(home, "DELETE", "channels.main").allow, "the demoted connection is gated like any public client");
ok(g(karen, "DELETE", "channels.main").allow, "the persona connection is not");
var listenerBot = homeClient("listener");
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "standalone.test", avatar: av });
ok(id.handle(listenerBot, p).allow && !I.hasBadge(p.data.nick.avatar), "a listener bot is never demoted by the identity layer");
bump();
writeFile(INI, "[identity]\nenabled = true\n");
var home2 = homeClient();
p = wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "standalone.test", avatar: av });
ok(id.handle(home2, p).allow && !I.hasBadge(p.data.nick.avatar), "no [public_as_hosts] entry for the class: a public_as connection is fully trusted");

/* presence: the service nick is subscribed to main through the db, so rosters list it */
var dbq = []; var qdb = { masterData: { data: { public_channels: {} } }, query: function (c, q) { dbq.push({ c: c, q: q }); } };
bump();
writeFile(INI, "[identity]\nenabled = true\n");
var pstate = {};
var idP = I.create({ state: pstate, registryPath: REG2, iniPath: INI, db: qdb, seed: false, log: function () {}, systemName: "futureland.today" });
idP.cycle();
ok(dbq.length === 1 && dbq[0].q.oper === "SUBSCRIBE" && dbq[0].q.location === "channels.main.messages" && dbq[0].q.nick === "Futureland" && dbq[0].q.system === "futureland.today", "presence: the service nick subscribes to main once");
ok(dbq[0].c.nick === "Futureland" && typeof dbq[0].c.sendJSON === "function" && dbq[0].c.id === "identity:futureland" && dbq[0].c.origin.cls === "local", "presence: the pseudo-client has what the db and WHO need");
idP.cycle(); idP.handle(WEB, wpkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "futureland.today", avatar: av }));
ok(dbq.length === 1, "presence: not resubscribed on later cycles or writes");
var idP2 = I.create({ state: pstate, registryPath: REG2, iniPath: INI, db: qdb, seed: false, log: function () {}, systemName: "futureland.today" });
idP2.cycle();
ok(dbq.length === 1, "presence: a module reload reuses the subscription from the shared state");
bump();
writeFile(INI, "[identity]\nenabled = true\npresence = false\n");
idP2.cycle();
ok(dbq.length === 2 && dbq[1].q.oper === "UNSUBSCRIBE" && dbq[1].c === dbq[0].c, "presence = false: unsubscribed, same pseudo-client");
bump();
writeFile(INI, "[identity]\nenabled = true\nservice_nick = Hub\n");
idP2.cycle();
ok(dbq.length === 3 && dbq[2].q.oper === "SUBSCRIBE" && dbq[2].q.nick === "Hub", "a renamed service nick takes its seat under the new name");
var idN = I.create({ state: {}, registryPath: REG2, iniPath: INI, db: fakeDb, seed: false, log: function () {} });
idN.cycle();
ok(true, "presence: a db without query (tests) is tolerated");

print("chat_identity_unit: " + pass + " passed, " + fail + " failed");
exit(fail ? 1 : 0);

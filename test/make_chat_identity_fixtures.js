/* make_chat_identity_fixtures.js - example packets as the hub relays them,
 * one per verdict, for consumers (the credit bots) to test against.
 *
 *   jsexec -c /sbbs/ctrl /sbbs/mods/test/make_chat_identity_fixtures.js [out.json]
 *
 * Default output: mods/load/chat_identity_fixtures.json (next to the
 * contract, mods/load/chat_identity_fields.md). Generated from the real
 * module against a small registry, so the shapes cannot drift from the code.
 */
"use strict";

var I = load({}, system.mods_dir + "load/chat_identity.js");
var OUT = argv[0] ? String(argv[0]) : system.mods_dir + "load/chat_identity_fixtures.json";
var DIR = system.temp_dir + "chat_identity_fixtures/";
if (!file_isdir(DIR)) mkdir(DIR);
var REG = DIR + "registry.json", INI = DIR + "rules.ini";

function writeFile(path, text) { var f = new File(path); if (!f.open("w")) throw new Error("cannot write " + path); f.write(text); f.close(); }
function fakeAvatar() { var s = ""; for (var i = 0; i < 60; i++) s += String.fromCharCode(0x41 + (i % 26)) + String.fromCharCode(0x1F); return base64_encode(s); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }

var T = 1793563273230;	/* fixed times so the file is reproducible */
writeFile(REG, JSON.stringify({ version: 1, claims: [], names: {
	"hm derdoc": { name: "Hm Derdoc", local: true, usernum: 1, sources: [{ kind: "local" }, { kind: "bbs", host: "Veleno BBS", ips: ["203.0.113.7"], first: T, last: T, status: "held" }], first: T, last: T },
	"krueger": { name: "krueger", local: true, usernum: 7, sources: [{ kind: "local" }], first: T, last: T },
	"mindsurfer": { name: "Mindsurfer", local: false, sources: [{ kind: "bbs", host: "Funtopia BBS", ips: ["198.51.100.4"], first: T, last: T, status: "held" }], first: T, last: T },
	"darksix": { name: "darksix", local: true, usernum: 132, sources: [{ kind: "local" }, { kind: "bbs", host: "DaRKLoRD", ips: ["192.0.2.9"], first: T, last: T, status: "separate" }], first: T, last: T }
} }));
writeFile(INI, "[identity]\nenabled = true\n[public_as_hosts]\nbot = thearcade.sys\n");

var fakeDb = { masterData: { data: { public_channels: { main: {}, GameBot: {} }, web_rooms: {} } } };
var seq = 0;
var id = I.create({ state: {}, registryPath: REG, iniPath: INI, db: fakeDb, seed: false, log: function () {},
	systemName: "futureland.today", now: function () { return T + 1000; }, random: function () { seq = (seq + 7) % 10; return seq / 10; },
	avatarLookup: function () { return ""; }, clients: function () { return []; } });

function client(cls, ip, via) { return { origin: { cls: cls, via: via || (cls === "public" ? "public" : "listener") }, remote_ip_address: ip, sent: [], sendJSON: function (p) { this.sent.push(p); } }; }
function pkt(oper, loc, nick, str) { return { scope: "chat", func: "QUERY", oper: oper, location: loc, data: { nick: nick, str: str || "hello", time: T + 1000 }, lock: 2, timeout: -1 }; }
var av = fakeAvatar();

var cases = [];
function add(name, about, c, p) {
	var r = id.handle(c, p);
	cases.push({ name: name, about: about, sender_class: c.origin.cls, allowed: r.allow !== false, handled: !!r.handled,
		packet: { scope: "CHAT", func: "UPDATE", oper: p.oper, location: p.location, data: clone(p.data) } });
	return r;
}

add("account_local", "the futureland account's own login (shell, site, a bot): the only kind that may spend or earn",
	client("web", "127.0.0.1"), pkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "futureland.today", avatar: av }));
add("account_linked_board", "a door on another board that the holder linked by code: still the account",
	client("public", "203.0.113.7"), pkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "Veleno BBS", avatar: av }));
add("new_local", "a brand-new name from this BBS's own client (a fresh futureland user): an account",
	client("shell", "127.0.0.1"), pkt("WRITE", "channels.main.messages", { name: "Newcomer", host: "futureland.today", avatar: av }));
add("held_remote", "a remote user who holds their name on their own board only: not an account",
	client("public", "198.51.100.4"), pkt("WRITE", "channels.main.messages", { name: "Mindsurfer", host: "Funtopia BBS", avatar: av }));
add("new_remote", "first sighting of a name from another board: uncontested, not verified, not an account",
	client("public", "198.51.100.77"), pkt("WRITE", "channels.main.messages", { name: "Fresh Face", host: "Some BBS", avatar: av }));
var fg = client("public", "198.51.100.200");
add("contested", "someone else's name (held by an account here) from an unlinked board: framed avatar, verify, mailbox; replies go to nick.mailbox",
	fg, pkt("WRITE", "channels.main.messages", { name: "krueger", host: "Other BBS", avatar: av }));
add("contested_no_avatar", "the same without an avatar to frame: verify and mailbox only",
	client("public", "198.51.100.201"), pkt("WRITE", "channels.main.messages", { name: "krueger", host: "Other BBS" }));
add("separate", "the sysop marked this board's user as a different person with the same name",
	client("public", "192.0.2.9"), pkt("WRITE", "channels.main.messages", { name: "darksix", host: "DaRKLoRD", avatar: av }));
add("bridge_new", "a bridged network nick (IRC, Telegram, Discord): never an account",
	client("bridge", "127.0.0.1"), pkt("WRITE", "channels.main.messages", { name: "ircperson", host: "IRC:irc.bbses.info/#futureland", avatar: av }));
add("bridge_contested", "a bridged nick using a name held by an account here",
	client("bridge", "127.0.0.1"), pkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "BRIDGE:telegram:telegram/-1003897197850" }));
add("declared_verdict_overwritten", "a sender that set identity/verify/mailbox itself: the hub replaces them (here a contested write)",
	client("public", "198.51.100.202"), pkt("WRITE", "channels.main.messages", { name: "krueger", host: "Other BBS", avatar: av, identity: { state: "held", account: true, via: "local" }, verify: null, mailbox: "" }));
add("history_push", "the history copy of a message is stamped the same way",
	client("public", "198.51.100.4"), pkt("PUSH", "channels.main.history", { name: "Mindsurfer", host: "Funtopia BBS", avatar: av }));
add("public_as_persona", "a bot persona from the sysop's trusted home address: via local, an account when the persona is a BBS account",
	client("bot", "70.175.100.160", "public_as"), pkt("WRITE", "channels.main.messages", { name: "GameBot", host: "thearcade.sys", avatar: av }));
add("public_as_other_host", "any other host from that address is judged as a public sender",
	client("bot", "70.175.100.160", "public_as"), pkt("WRITE", "channels.main.messages", { name: "Hm Derdoc", host: "standalone.test", avatar: av }));

/* the hub's own PM: the link prompt the contested sender above received */
var prompt = fg.sent.filter(function (p) { return p.func === "UPDATE" && p.data && p.data.nick && p.data.nick.name === "Futureland"; })[0] || null;

/* a history entry from before this layer: no identity field at all */
var preStamp = { nick: { name: "oldtimer", host: "Elsewhere BBS", avatar: av }, str: "written in 2025", time: T - 86400000 };

var out = {
	about: "Packets as the futureland chat hub relays them, one per verdict. See chat_identity_fields.md. Generated by mods/test/make_chat_identity_fixtures.js; do not edit by hand.",
	system: "futureland.today",
	service_nick: "Futureland",
	states: ["held", "new", "contested", "separate"],
	cases: cases,
	hub_pm_link_prompt: prompt,
	pre_stamp_history_entry: preStamp,
	ini_public_as_hosts_example: "[public_as_hosts]\n; class = comma-separated host globs; '*' matches any run of characters\nbot = speak-to-manager.bbs, thearcade.sys, akashic.records\n"
};
writeFile(OUT, JSON.stringify(out, null, 2) + "\n");
print("wrote " + OUT + " (" + cases.length + " cases)");

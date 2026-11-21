/* chat_identity_admin.js - manage who holds a chat name
 *
 *   jsexec -c /sbbs/ctrl /sbbs/mods/chat_identity_admin.js <command> [args]
 *
 *   list [name]                 entries (all, or one), with sources and addresses
 *   claims                      contested sightings waiting for a decision
 *   hold <name> <host> [ip]     this board (and address) is the holder's: link it
 *   separate <name> <host> [ip] a different person with the same name on that
 *                               board: no badge, keeps its own mailbox
 *   addip <name> <host> <ip>    a known board moved: trust its new address
 *   drop <name> <host>          unlink a board from the name
 *   release <name>              free the name entirely
 *
 * Edits data/chat_identity.json; the hub re-reads it within seconds (it
 * keeps its own unsaved changes for up to 2 s, so run `list` afterwards to
 * confirm). Names and hosts compare case-insensitively.
 */
"use strict";
var REG = system.data_dir + "chat_identity.json";
var args = argv.slice(0);
if (args[0] === "-f" && args.length > 1) { args.shift(); REG = String(args.shift()); }	/* another registry (tests) */
var cmd = (args.shift() || "list").toLowerCase();

function lower(s) { return String(s === undefined ? "" : s).replace(/^\s+|\s+$/g, "").toLowerCase(); }
function load() {
	var f = new File(REG);
	if (!f.open("r")) { print("no registry at " + REG + " (the hub creates it on first use)"); exit(1); }
	try { return JSON.parse(f.read()); } finally { f.close(); }
}
function save(reg) {
	var f = new File(REG + ".tmp");
	if (!f.open("w")) throw new Error("cannot write " + REG + ".tmp");
	try { f.write(JSON.stringify(reg)); } finally { f.close(); }
	if (file_exists(REG)) file_remove(REG);
	if (!file_rename(REG + ".tmp", REG)) throw new Error("cannot replace " + REG);
}
function when(t) { return t ? strftime("%Y-%m-%d %H:%M", Math.floor(t / 1000)) : "-"; }
function findBbs(e, host) {
	for (var i = 0; i < e.sources.length; i++)
		if (e.sources[i].kind === "bbs" && lower(e.sources[i].host) === lower(host)) return e.sources[i];
	return null;
}
function showEntry(e) {
	print(e.name + (e.local ? "  [account #" + (e.usernum || "?") + "]" : "") + "  first " + when(e.first) + "  last " + when(e.last));
	for (var i = 0; i < e.sources.length; i++) {
		var s = e.sources[i];
		if (s.kind === "local") print("    this BBS");
		else print("    " + s.host + "  [" + (s.ips || []).join(", ") + "]  " + (s.status || "held") + "  last " + when(s.last));
	}
}
function dropClaims(reg, name, host) {
	reg.claims = (reg.claims || []).filter(function (c) {
		return !(lower(c.name) === lower(name) && (host === undefined || lower(c.host) === lower(host)));
	});
}
function need(n, usage) { if (args.length < n) { print("usage: " + usage); exit(2); } }

var reg = load();
reg.names = reg.names || {};
reg.claims = reg.claims || [];
var name, host, ip, key, e, src;

switch (cmd) {
case "list":
	if (args.length) {
		e = reg.names[lower(args[0])];
		if (!e) { print("no entry for " + args[0]); exit(1); }
		showEntry(e);
	} else {
		var keys = Object.keys(reg.names).sort();
		print(keys.length + " names, " + reg.claims.length + " open claims");
		for (var k = 0; k < keys.length; k++) showEntry(reg.names[keys[k]]);
	}
	break;
case "claims":
	if (!reg.claims.length) { print("no open claims"); break; }
	reg.claims.sort(function (a, b) { return b.last - a.last; });
	for (var c = 0; c < reg.claims.length; c++) {
		var cl = reg.claims[c];
		print(cl.name + "  from " + cl.host + " [" + cl.ip + "] (" + cl.cls + ")  x" + cl.count + "  last " + when(cl.last) + "  " + cl.reason);
	}
	print("\nresolve with: hold | separate | addip <name> <host> [ip]");
	break;
case "hold":
case "separate":
	need(2, cmd + " <name> <host> [ip]");
	name = args[0]; host = args[1]; ip = args[2]; key = lower(name);
	e = reg.names[key];
	if (!e) { e = reg.names[key] = { name: name, local: false, sources: [], first: Date.now(), last: Date.now() }; }
	src = findBbs(e, host);
	if (!src) { src = { kind: "bbs", host: host, ips: [], first: Date.now(), last: Date.now() }; e.sources.push(src); }
	src.status = cmd === "hold" ? "held" : "separate";
	if (ip && src.ips.indexOf(ip) < 0) src.ips.push(ip);
	dropClaims(reg, name, host);
	save(reg);
	print((cmd === "hold" ? "linked" : "marked separate") + ": " + e.name + " on " + host + (ip ? " from " + ip : ""));
	break;
case "addip":
	need(3, "addip <name> <host> <ip>");
	name = args[0]; host = args[1]; ip = args[2];
	e = reg.names[lower(name)];
	src = e && findBbs(e, host);
	if (!src) { print("no source " + host + " under " + name + " (use hold to create it)"); exit(1); }
	if (src.ips.indexOf(ip) < 0) src.ips.push(ip);
	dropClaims(reg, name, host);
	save(reg);
	print(e.name + " on " + host + " now also from " + ip);
	break;
case "drop":
	need(2, "drop <name> <host>");
	name = args[0]; host = args[1];
	e = reg.names[lower(name)];
	if (!e) { print("no entry for " + name); exit(1); }
	e.sources = e.sources.filter(function (s) { return !(s.kind === "bbs" && lower(s.host) === lower(host)); });
	if (!e.sources.length) delete reg.names[lower(name)];
	save(reg);
	print("dropped " + host + " from " + name + (reg.names[lower(name)] ? "" : " (entry removed)"));
	break;
case "release":
	need(1, "release <name>");
	name = args[0];
	if (!reg.names[lower(name)]) { print("no entry for " + name); exit(1); }
	delete reg.names[lower(name)];
	dropClaims(reg, name);
	save(reg);
	print("released " + name);
	break;
default:
	print("unknown command " + cmd + "; see the header of this file");
	exit(2);
}

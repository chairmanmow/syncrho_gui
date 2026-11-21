/* chat_identity.js - who holds a chat name, and what a sender who doesn't
 * hold it gets.
 *
 * The hub (mods/my-json-service.js) re-reads this file whenever it changes,
 * so rules never need a restart. The registry lives in opts.state (an object
 * the hub owns) and so survives reloads; on disk it is
 * data/chat_identity.json, re-read whenever something else (the admin CLI,
 * the website) rewrites it.
 *
 * Model
 *   A name is held by one account. An account has sources it is linked to:
 *     {kind:"local"}                       this BBS's own clients (web, shell)
 *     {kind:"bbs", host, ips:[...]}        a remote board's door, by the host
 *                                          string it sends and the addresses
 *                                          it has been seen from
 *   A write is judged by (name, host) against the connection's class
 *   (mods/load/chat_origin.js) and address:
 *     new        name unheld: the sender becomes its holder (no prompt, no badge)
 *     held       sender is a linked source: untouched
 *     contested  name held by someone else, or a known board from a new
 *                address: the avatar gets a "?" cell, nick.verify explains
 *                it, and nick.mailbox = name@origin(host) so every existing
 *                client keeps this sender apart from the holder and routes
 *                PMs to the right place
 *     separate   the sysop marked this source as a different person with the
 *                same name: no badge, but the mailbox suffix stays
 *   Bridge-class senders (IRC, Telegram...) never hold names: unheld names
 *   pass untouched, held ones are contested.
 *
 * Gating (public and bridge classes only; our own classes are exempt):
 *   channels.<name>.messages  WRITE by anyone (that is sending a PM);
 *                             SUBSCRIBE/READ/WHO only by the holder
 *   channels.<name>.history   PUSH by anyone (the PM sender appends);
 *                             SLICE/READ only by the holder; never rewritten
 *   channels.<room>.history   PUSH/SLICE/READ only (never rewritten/deleted)
 *   public_channels, web_pm, web_rooms, quarantine: read only
 *   A contested sender's own mailbox requests are redirected to its
 *   name@origin mailbox and deliveries are aliased back to the location the
 *   client asked for, so an unmodified door works unchanged.
 *
 * Loaded with load(scope, ...): scope.ChatIdentity.
 */

var ChatIdentity = (function () {
	var AV_W = 10, AV_H = 6, AV_SIZE = AV_W * AV_H * 2;
	var DEFAULT_BADGE_ATTR = 0x04;		/* frame: red on black */
	var DEFAULT_CORNER_ATTR = 0x4F;		/* corners: white on red */
	var SAVE_DEBOUNCE_MS = 2000;
	var TOUCH_MS = 60000;
	var MAX_CLAIMS = 500;
	var CODE_TTL_MS = 15 * 60 * 1000;		/* a link code is good this long */
	var CODE_ATTEMPTS = 5;					/* wrong guesses before it dies */
	var PROMPT_EVERY_MS = 6 * 60 * 60 * 1000;	/* re-prompt a contested sender at most this often */
	var LINK_RE = /^\s*(?:\/msg\s+\S+\s+)?link\s+(\d{4,8})\s*$/i;	/* the holder's command, as a PM or typed in a room */
	var WRITE_OPERS = { WRITE: 1, PUSH: 1, UNSHIFT: 1, SPLICE: 1 };
	var MUTATING = { WRITE: 1, PUSH: 1, UNSHIFT: 1, SPLICE: 1, POP: 1, SHIFT: 1, DELETE: 1 };
	var READ_ONLY_ROOTS = { public_channels: 1, web_pm: 1, web_rooms: 1, quarantine: 1 };
	var BUILTIN_ROOMS = { main: 1, lobby: 1, motd: 1, tv: 1 };

	function str(v) { return v === undefined || v === null ? "" : String(v); }
	function trim(s) { return str(s).replace(/^\s+|\s+$/g, ""); }
	function lower(s) { return trim(s).toLowerCase(); }
	function now() { return Date.now(); }

	/* a host as it appears in a mailbox: anything outside [A-Za-z0-9_-]
	   becomes '_' (matches the door's Origin() and the website's) */
	function origin(host) { return str(host).replace(/[^A-Za-z0-9_\-]/g, "_"); }
	function mailboxFor(name, host) { return str(name) + "@" + origin(host); }

	var BADGE_CHAR = "?";
	/* the corners of the 10x6 avatar: cell index = row * 10 + col */
	var BADGE_CELLS = [0, AV_W - 1, (AV_H - 1) * AV_W, AV_H * AV_W - 1];
	/* CP437 half blocks on the outer half of each edge cell */
	var HALF_TOP = "\xDF", HALF_BOTTOM = "\xDC", HALF_LEFT = "\xDD", HALF_RIGHT = "\xDE";

	function decodeAvatar(b64) {
		var bin = "";
		try { bin = b64 ? base64_decode(str(b64)) : ""; } catch (e) { bin = ""; }
		return bin && bin.length == AV_SIZE ? bin : "";
	}
	/* the avatar framed by half blocks along its edges (outer halves) with
	   a "?" in each corner; "" when b64 is not a valid avatar (the caller
	   then finds the sender's real one, or stamps nothing: a made-up avatar
	   would hide the one clients look up by name) */
	function stampAvatar(b64, attr, cornerAttr) {
		var bin = decodeAvatar(b64);
		if (!bin) return "";
		var frame = String.fromCharCode(attr === undefined ? DEFAULT_BADGE_ATTR : attr);
		var corner = String.fromCharCode(cornerAttr === undefined ? DEFAULT_CORNER_ATTR : cornerAttr);
		var cells = bin.split("");
		function put(row, col, ch, a) { var at = (row * AV_W + col) * 2; cells[at] = ch; cells[at + 1] = a; }
		for (var c = 1; c < AV_W - 1; c++) { put(0, c, HALF_TOP, frame); put(AV_H - 1, c, HALF_BOTTOM, frame); }
		for (var r = 1; r < AV_H - 1; r++) { put(r, 0, HALF_LEFT, frame); put(r, AV_W - 1, HALF_RIGHT, frame); }
		put(0, 0, BADGE_CHAR, corner); put(0, AV_W - 1, BADGE_CHAR, corner);
		put(AV_H - 1, 0, BADGE_CHAR, corner); put(AV_H - 1, AV_W - 1, BADGE_CHAR, corner);
		return base64_encode(cells.join(""));
	}
	function hasBadge(b64) {
		var bin = decodeAvatar(b64);
		if (!bin) return false;
		for (var i = 0; i < BADGE_CELLS.length; i++) if (bin.charAt(BADGE_CELLS[i] * 2) != BADGE_CHAR) return false;
		return true;
	}

	function readJson(path) {
		var f = new File(path);
		if (!f.open("r")) return null;
		try { return JSON.parse(f.read()); } catch (e) { return null; } finally { f.close(); }
	}
	function writeJson(path, obj) {
		var tmp = path + ".tmp";
		var f = new File(tmp);
		if (!f.open("w")) throw new Error("cannot write " + tmp);
		try { f.write(JSON.stringify(obj)); } finally { f.close(); }
		if (file_exists(path)) file_remove(path);
		if (!file_rename(tmp, path)) throw new Error("cannot rename " + tmp);
	}

	function create(opts) {
		opts = opts || {};
		var state = opts.state || {};
		var path = str(opts.registryPath);
		var logf = typeof opts.log === "function" ? opts.log : function () {};
		var db = opts.db || null;
		var iniPath = str(opts.iniPath);
		var cfgCache = { date: -2, cfg: null };
		/* every live connection, for telling a contested sender it was linked */
		var clients = typeof opts.clients === "function" ? opts.clients : function () { return []; };
		var systemName = str(opts.systemName || (typeof system !== "undefined" ? system.name : "")) || "this BBS";
		var rnd = typeof opts.random === "function" ? opts.random : function () { return Math.random(); };
		/* the avatar a client would show for a sender that sent none: the
		   same lookup the doors and the site do (avatar_lib by account, then
		   by name and network address) */
		var avatarLib = null;
		function lookupAvatar(name, host) {
			if (typeof opts.avatarLookup === "function") return str(opts.avatarLookup(name, host));
			try {
				if (avatarLib === null) avatarLib = load({}, "avatar_lib.js") || false;
				if (!avatarLib || typeof avatarLib.read !== "function") return "";
				var usernum = typeof system !== "undefined" && system.matchuser ? system.matchuser(name) : 0;
				var o = usernum > 0 ? avatarLib.read(usernum, name) : null;
				if (!(o && o.data) && host) o = avatarLib.read(0, name, host);
				if (!(o && o.data)) o = avatarLib.read(0, name);
				return o && o.data && !o.disabled && decodeAvatar(o.data) ? str(o.data) : "";
			} catch (e) { logf(LOG_WARNING, "chat identity: avatar lookup: " + e); return ""; }
		}

		/* ---- config: [identity] in the origins ini, re-read on change ---- */
		function config() {
			var date = iniPath && file_exists(iniPath) ? file_date(iniPath) : -1;
			if (cfgCache.cfg && cfgCache.date === date) return cfgCache.cfg;
			var cfg = { enabled: true, badgeAttr: DEFAULT_BADGE_ATTR, cornerAttr: DEFAULT_CORNER_ATTR, trusted: { web: 1, shell: 1, local: 1, bot: 1 },
				serviceNick: defaultServiceNick(), prompt: true, presence: true, publicAsHosts: {} };
			if (date >= 0) {
				var f = new File(iniPath);
				if (f.open("r")) {
					try {
						/* [public_as_hosts] as chat_origin.js reads it: the hosts a
						   [public_as] connection's class is trusted for (see clsOf) */
						var ch = f.iniGetObject("public_as_hosts") || {};
						for (var ck in ch) {
							var globs = String(ch[ck]).split(",").map(trim).filter(function (g) { return g.length; });
							if (globs.length) cfg.publicAsHosts[lower(ck)] = globs;
						}
						var o = f.iniGetObject("identity") || {};
						if (o.enabled !== undefined) cfg.enabled = !(String(o.enabled).toLowerCase() === "false" || String(o.enabled) === "0");
						if (o.badge_attr !== undefined && !isNaN(parseInt(o.badge_attr))) cfg.badgeAttr = parseInt(o.badge_attr) & 0xFF;
						if (o.corner_attr !== undefined && !isNaN(parseInt(o.corner_attr))) cfg.cornerAttr = parseInt(o.corner_attr) & 0xFF;
						if (o.service_nick !== undefined && trim(o.service_nick) && trim(o.service_nick).indexOf(".") < 0) cfg.serviceNick = trim(o.service_nick);
						if (o.prompt !== undefined) cfg.prompt = !(String(o.prompt).toLowerCase() === "false" || String(o.prompt) === "0");
						if (o.presence !== undefined) cfg.presence = !(String(o.presence).toLowerCase() === "false" || String(o.presence) === "0");
						if (o.trusted_classes !== undefined) {
							cfg.trusted = {};
							String(o.trusted_classes).split(",").forEach(function (c) { c = lower(c); if (c) cfg.trusted[c] = 1; });
						}
					} finally { f.close(); }
				}
			}
			cfgCache = { date: date, cfg: cfg };
			return cfg;
		}
		/* "futureland.today" -> "Futureland": a nick without dots (a dot would
		   split a mailbox location) that a door shows as the PM's sender */
		function defaultServiceNick() {
			var first = systemName.split(".")[0].replace(/[^A-Za-z0-9_\-]/g, "");
			if (!first) return "Chat";
			return first.charAt(0).toUpperCase() + first.substr(1);
		}

		/* ---- registry ---- */
		function empty() { return { version: 1, names: {}, claims: [] }; }
		function registry() {
			var date = path && file_exists(path) ? file_date(path) : -1;
			if (!state.registry || (date >= 0 && date !== state.fileDate && !state.dirty)) {
				var r = date >= 0 ? readJson(path) : null;
				if (r && r.names) {
					state.registry = r;
					if (!state.registry.claims) state.registry.claims = [];
				} else if (!state.registry) {
					state.registry = empty();
					if (opts.seed !== false) seed(state.registry);
					state.dirty = true;
				}
				state.fileDate = date;
			}
			return state.registry;
		}
		function markDirty() { state.dirty = true; if (!state.dirtyAt) state.dirtyAt = now(); }
		function save(force) {
			if (!path || !state.registry) return false;
			if (!state.dirty && !force) return false;
			if (!force && now() - (state.dirtyAt || 0) < SAVE_DEBOUNCE_MS) return false;
			writeJson(path, state.registry);
			state.dirty = false;
			state.dirtyAt = 0;
			state.fileDate = file_date(path);
			return true;
		}

		/* first run: this BBS's accounts hold their names; the origin audit
		   log says which remote names were already in use and from where */
		function seed(reg) {
			var t = now();
			try {
				if (typeof system !== "undefined" && system.lastuser && typeof User === "function") {
					if (typeof USER_DELETED === "undefined") load("sbbsdefs.js");
					for (var i = 1; i <= system.lastuser; i++) {
						var u = null;
						try { u = new User(i); } catch (e) { u = null; }
						if (!u || !u.alias || (u.settings & USER_DELETED)) continue;
						var k = lower(u.alias);
						if (!reg.names[k]) reg.names[k] = { name: u.alias, local: true, usernum: i, sources: [{ kind: "local" }], first: t, last: t };
					}
				}
			} catch (e) { logf(LOG_WARNING, "chat identity: seeding accounts: " + e); }
			var logs = opts.auditLogs || [];
			for (var li = 0; li < logs.length; li++) {
				if (!file_exists(logs[li])) continue;
				var f = new File(logs[li]);
				if (!f.open("r")) continue;
				try {
					var line;
					while ((line = f.readln(65535)) !== null) {
						var e2 = null;
						try { e2 = JSON.parse(line); } catch (x) { continue; }
						if (!e2 || !e2.ok || e2.cls !== "public" || !e2.name || !e2.host) continue;
						/* a bridge seen as public (one running on another box)
						   carries a network's names, which never hold */
						if (/^(IRC|BRIDGE):/i.test(trim(e2.host))) continue;
						var key = lower(e2.name);
						var ent = reg.names[key];
						if (!ent) { ent = reg.names[key] = { name: trim(e2.name), local: false, sources: [], first: t, last: t }; }
						if (ent.local) continue;
						var src = findBbs(ent, e2.host);
						if (!src) { src = { kind: "bbs", host: trim(e2.host), ips: [], first: t, last: t, status: "held" }; ent.sources.push(src); }
						if (e2.rip && src.ips.indexOf(e2.rip) < 0) src.ips.push(e2.rip);
					}
				} finally { f.close(); }
			}
		}

		function findBbs(ent, host) {
			var h = lower(host);
			for (var i = 0; i < ent.sources.length; i++)
				if (ent.sources[i].kind === "bbs" && lower(ent.sources[i].host) === h) return ent.sources[i];
			return null;
		}
		function hasLocal(ent) {
			for (var i = 0; i < ent.sources.length; i++) if (ent.sources[i].kind === "local") return true;
			return false;
		}
		function holderDesc(ent) {
			var parts = [];
			if (hasLocal(ent)) parts.push("an account on this BBS");
			for (var i = 0; i < ent.sources.length; i++)
				if (ent.sources[i].kind === "bbs" && ent.sources[i].status !== "separate") parts.push("a user of " + ent.sources[i].host);
			return parts.length ? parts.join(" and ") : "someone else";
		}
		function touch(ent, src) {
			var t = now();
			if (t - (ent.last || 0) > TOUCH_MS) { ent.last = t; if (src) src.last = t; markDirty(); }
		}
		function findClaim(name, host, ip) {
			var reg = registry();
			for (var i = 0; i < reg.claims.length; i++) {
				var c = reg.claims[i];
				if (lower(c.name) === lower(name) && lower(c.host) === lower(host) && c.ip === ip) return c;
			}
			return null;
		}
		function claim(name, host, ip, cls, reason) {
			var reg = registry();
			var t = now();
			var c = findClaim(name, host, ip);
			if (c) {
				c.last = t; c.count++; c.reason = reason;
				if (t - (c.saved || 0) > TOUCH_MS) { c.saved = t; markDirty(); }
				return c;
			}
			c = { name: name, host: host, ip: ip, cls: cls, reason: reason, first: t, last: t, count: 1, saved: t };
			reg.claims.push(c);
			if (reg.claims.length > MAX_CLAIMS) reg.claims.splice(0, reg.claims.length - MAX_CLAIMS);
			markDirty();
			return c;
		}
		function removeClaim(c) {
			var reg = registry();
			var i = reg.claims.indexOf(c);
			if (i >= 0) { reg.claims.splice(i, 1); markDirty(); }
		}

		/* ---- linking by code, over PMs an unmodified door already shows ----
		   The contested sender is told, on its own connection only, a one-time
		   code. Whoever holds the name sends "link <code>" to the service nick
		   from any linked source (this BBS's shell or site, or a door already
		   linked); the hub links the contested board+address to the account,
		   confirms to both sides, and the next message carries no badge. */
		function newCode() {
			var s = "";
			for (var i = 0; i < 6; i++) s += String(Math.floor(rnd() * 10));
			return s;
		}
		function codeValid(c) { return !!(c && c.code && now() - (c.codeAt || 0) < CODE_TTL_MS && (c.attempts || 0) < CODE_ATTEMPTS); }
		/* The envelope carries private.to as well: the Synchronet JS door
		   (xtrn/avatar_chat) shows a mailbox packet only when that names the
		   recipient; the Go door and the site ignore the extra field. */
		function pm(client, name, text, host) {
			if (!client || typeof client.sendJSON !== "function") return;
			var to = { name: name };
			host = trim(host || (client.identity && client.identity.host) || "");
			if (host) to.host = host;
			try {
				client.sendJSON({ scope: "CHAT", func: "UPDATE", oper: "WRITE", location: "channels." + name + ".messages",
					data: { nick: { name: config().serviceNick, host: systemName, avatar: "" }, str: text, time: now(), private: { to: to } } });
			} catch (e) { logf(LOG_WARNING, "chat identity: pm: " + e); }
		}
		/* tell a contested sender how to link; once per connection, with a
		   fresh code when the old one is gone, not more often than PROMPT_EVERY_MS */
		function prompt(client, name, host) {
			if (!config().prompt || client.identityPrompted) return;
			var rip = str(client.remote_ip_address);
			var c = findClaim(name, host, rip);
			if (!c) return;
			var t = now();
			if (codeValid(c) && t - (c.promptedAt || 0) < PROMPT_EVERY_MS) { client.identityPrompted = true; return; }
			if (!codeValid(c)) { c.code = newCode(); c.codeAt = t; c.attempts = 0; }
			c.promptedAt = t;
			markDirty();
			client.identityPrompted = true;
			pm(client, name, "Someone else holds the name \"" + name + "\" here, so your messages show a ? until it's linked. "
				+ "If that's you too, send me this from where you hold it (your " + systemName + " login, or a board already linked):  "
				+ "/msg " + config().serviceNick + " link " + c.code
				+ "   (or just type  link " + c.code + "  in the chat there; I'm in the main room as " + config().serviceNick + "). "
				+ "The code works for 15 minutes. If it's not you, just keep chatting as " + mailboxFor(name, host) + ".", host);
		}
		/* a write to the service nick's mailbox: "link <code>" from a holder */
		function serviceMessage(client, nick, text) {
			var m = LINK_RE.exec(str(text));
			var sender = trim(nick && nick.name);
			var senderHost = trim(nick && nick.host);
			if (!m) {
				pm(client, sender, "I only understand:  link <code>   (the code a ? sender was given)", senderHost);
				return;
			}
			var code = m[1];
			var reg = registry();
			var t = now();
			var c = null;
			for (var i = 0; i < reg.claims.length; i++) if (reg.claims[i].code === code && lower(reg.claims[i].name) === lower(sender)) { c = reg.claims[i]; break; }
			if (!c) {
				/* a code for someone else's name, or none: count the guess against every live code for this name */
				var tries = 0;
				for (var j = 0; j < reg.claims.length; j++) if (lower(reg.claims[j].name) === lower(sender) && codeValid(reg.claims[j])) { reg.claims[j].attempts = (reg.claims[j].attempts || 0) + 1; tries++; }
				if (tries) markDirty();
				pm(client, sender, "That code isn't one I gave for \"" + sender + "\".", senderHost);
				return;
			}
			if (!codeValid(c)) { pm(client, sender, "That code has expired; the ? sender gets a new one with their next message.", senderHost); return; }
			var v = judge(client, sender, nick && nick.host);
			if (v.state !== "held" && v.state !== "new") {
				c.attempts = (c.attempts || 0) + 1; markDirty();
				pm(client, sender, "Only a linked source can link another: send that from your " + systemName + " login or a board already linked to \"" + sender + "\".", senderHost);
				return;
			}
			var ent = reg.names[lower(sender)];
			var src = findBbs(ent, c.host);
			if (!src) { src = { kind: "bbs", host: c.host, ips: [], first: t, last: t, status: "held" }; ent.sources.push(src); }
			src.status = "held";
			if (c.ip && src.ips.indexOf(c.ip) < 0) src.ips.push(c.ip);
			src.last = t;
			removeClaim(c);
			markDirty();
			pm(client, sender, "Linked: \"" + sender + "\" on " + c.host + " is you now.", senderHost);
			/* the contested connections: no badge from here, mail at the plain name */
			var all = clients() || [];
			for (var k = 0; k < all.length; k++) {
				var other = all[k];
				var id = other && other.identity;
				if (!id || lower(id.name) !== lower(sender) || lower(id.host) !== lower(c.host) || str(other.remote_ip_address) !== c.ip) continue;
				id.state = "held"; id.mailbox = "";
				if (other.locAlias) {
					var mailLoc = "channels." + mailboxFor(sender, c.host) + ".messages";
					if (other.locAlias[mailLoc] && db && typeof db.query === "function") {
						try { db.query(other, { scope: "chat", func: "QUERY", oper: "SUBSCRIBE", location: "channels." + sender + ".messages", timeout: -1 }); } catch (e) {}
					}
					other.locAlias = {};
				}
				pm(other, sender, "Linked: you're \"" + sender + "\" here now. The ? is gone and your mail comes to this name.", c.host);
			}
		}

		/* ---- judgement ---- */
		function globMatch(pattern, value) {
			pattern = lower(pattern); value = lower(value);
			if (!pattern.length) return false;
			return new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(value);
		}
		/* the class this connection counts as for the host it sends. A
		   [public_as] address is its class only for the hosts listed for that
		   class under [public_as_hosts]; with any other host it is a public
		   client: the sysop's home box runs the bot personas and, now and
		   then, a standalone door. (chat_origin.js applies the same rule to
		   admission; this keeps the judgement right regardless.) Without a
		   host the one this connection last identified with is used. */
		function clsOf(client, host) {
			var o = client && client.origin;
			var cls = o && o.cls ? lower(o.cls) : "public";
			if (cls === "public" || !o || lower(o.via) !== "public_as") return cls;
			var globs = config().publicAsHosts[cls];
			if (!globs) return cls;
			if (host === undefined) host = client.identity ? client.identity.host : "";
			host = trim(host);
			for (var i = 0; i < globs.length; i++) if (globMatch(globs[i], host)) return cls;
			return "public";
		}
		function isTrusted(client, host) { return !!config().trusted[clsOf(client, host)]; }
		function isBridge(client, host) { return clsOf(client, host) === "bridge"; }

		/* judge (name, host) from this connection: {state, text, mailbox} */
		function judge(client, name, host) {
			name = trim(name); host = trim(host);
			if (!name) return { state: "new" };
			var reg = registry();
			var key = lower(name);
			var ent = reg.names[key];
			var rip = str(client && client.remote_ip_address);
			var t = now();
			var cls = clsOf(client, host);
			var trusted = !!config().trusted[cls], bridge = cls === "bridge";
			if (!ent && key === lower(config().serviceNick)) {
				/* the service nick is this BBS's own: anyone else using it is contested */
				ent = reg.names[key] = { name: config().serviceNick, local: true, system: true, sources: [{ kind: "local" }], first: t, last: t };
				markDirty();
			}
			if (!ent) {
				if (bridge) return { state: "new" };
				ent = reg.names[key] = { name: name, local: trusted, sources: [], first: t, last: t };
				if (trusted) ent.sources.push({ kind: "local" });
				else ent.sources.push({ kind: "bbs", host: host || rip, ips: rip ? [rip] : [], first: t, last: t, status: "held" });
				markDirty();
				return { state: "new" };
			}
			if (trusted) {
				if (hasLocal(ent)) { touch(ent, null); return { state: "held" }; }
				claim(name, host || "local", rip, cls, "held by " + holderDesc(ent));
				return contested(name, host, "\"" + name + "\" is held by " + holderDesc(ent) + "; this sender has not linked to it");
			}
			if (bridge) {
				claim(name, host, rip, "bridge", "held by " + holderDesc(ent));
				return contested(name, host, "\"" + name + "\" is held by " + holderDesc(ent) + "; this one is from a bridged network");
			}
			var src = findBbs(ent, host);
			if (src && src.status === "separate")
				return { state: "separate", mailbox: mailboxFor(name, host), text: "a different \"" + name + "\" (on " + host + ") than the one held elsewhere" };
			if (src && (!rip || src.ips.indexOf(rip) >= 0)) { touch(ent, src); return { state: "held" }; }
			if (src) {
				claim(name, host, rip, cls, host + " now connects from " + rip);
				return contested(name, host, "\"" + name + "\" on " + host + " is connecting from a new address and has not been confirmed");
			}
			claim(name, host, rip, cls, "held by " + holderDesc(ent));
			return contested(name, host, "\"" + name + "\" is held by " + holderDesc(ent) + "; this sender (on " + (host || rip) + ") has not linked to it");
		}
		function contested(name, host, text) { return { state: "contested", mailbox: mailboxFor(name, host), text: text }; }

		/* ---- the hub's entry point: judge or gate one chat QUERY ----
		   returns { allow: true } (packet possibly rewritten) or
		           { allow: false, reason } */
		function handle(client, packet) {
			if (!packet || str(packet.func).toUpperCase() !== "QUERY") return { allow: true };
			var oper = str(packet.oper).toUpperCase();
			var loc = str(packet.location);
			var parts = loc.split(".");
			var data = packet.data;
			var nick = data && typeof data === "object" && data.nick && typeof data.nick === "object" ? data.nick : null;
			if (!config().enabled) {
				/* off: nothing is judged, and nobody gets to claim a verdict */
				if (WRITE_OPERS[oper] && nick && nick.identity !== undefined) delete nick.identity;
				return { allow: true };
			}

			/* a nick on the packet itself (SUBSCRIBE/WHO carry nick+system)
			   or in a written message binds this connection's identity */
			if (packet.nick !== undefined && trim(packet.nick)) bind(client, packet.nick, packet.system);
			if (WRITE_OPERS[oper] && nick && trim(nick.name)) {
				if (!trim(nick.host) && !isTrusted(client) && !isBridge(client)) nick.host = str(client.remote_ip_address);
				/* a PM to the service nick is a command, never stored or broadcast */
				if (oper === "WRITE" && parts.length === 3 && parts[0] === "channels" && lower(parts[1]) === lower(config().serviceNick) && lower(parts[2]) === "messages") {
					bind(client, nick.name, nick.host);
					serviceMessage(client, nick, data.str);
					return { allow: false, handled: true, reason: "handled by " + config().serviceNick };
				}
				/* "link <code>" typed in a room is the same command (a client whose
				   roster can't address the service nick): swallowed, never shown */
				if (oper === "WRITE" && parts.length === 3 && parts[0] === "channels" && lower(parts[2]) === "messages" && isRoom(parts[1]) && LINK_RE.test(str(data.str))) {
					bind(client, nick.name, nick.host);
					serviceMessage(client, nick, data.str);
					return { allow: false, handled: true, reason: "handled by " + config().serviceNick };
				}
				var v = bind(client, nick.name, nick.host);
				applyToNick(nick, v, client);
				if (v.state === "contested") prompt(client, trim(nick.name), trim(nick.host));
			}
			if (oper === "PUSH" && parts.length === 3 && parts[0] === "channels" && lower(parts[1]) === lower(config().serviceNick))
				return { allow: false, handled: true, reason: "handled" };	/* the door's history copy of its command */
			if (oper === "PUSH" && parts.length === 3 && parts[0] === "channels" && lower(parts[2]) === "history" && isRoom(parts[1])
				&& data && typeof data === "object" && LINK_RE.test(str(data.str)))
				return { allow: false, handled: true, reason: "handled" };	/* ...and of a room-typed one */
			presence();
			return gate(client, oper, parts, loc, packet);
		}

		/* ---- presence: the service nick sits in the main room ----
		   A hub-side pseudo-client subscribed to channels.main.messages, so
		   every roster (doors, shell, site) lists the service nick and a
		   holder can /msg it the way the prompt says. Nothing is ever sent
		   to it; the hub answers from serviceMessage(). Kept in the shared
		   state so a module reload reuses the same subscription. */
		function presence() {
			if (!db || typeof db.query !== "function") return;
			var want = config().enabled && config().presence ? config().serviceNick : "";
			var cur = state.presence || null;
			if (cur && cur.nick === want) return;
			try {
				if (cur) {
					db.query(cur.client, { scope: "chat", func: "QUERY", oper: "UNSUBSCRIBE", location: "channels.main.messages", timeout: -1 });
					state.presence = null;
				}
				if (!want) return;
				var pc = { id: "identity:" + lower(want), nick: want, system: systemName, is_connected: true,
					remote_ip_address: "127.0.0.1", local_ip_address: "127.0.0.1", origin: { cls: "local", via: "service" },
					sendJSON: function () {} };
				db.query(pc, { scope: "chat", func: "QUERY", oper: "SUBSCRIBE", location: "channels.main.messages", nick: want, system: systemName, timeout: -1 });
				state.presence = { nick: want, client: pc };
			} catch (e) { logf(LOG_WARNING, "chat identity: presence: " + e); }
		}
		function bind(client, name, host) {
			var v = judge(client, name, host);
			client.identity = { name: trim(name), host: trim(host), state: v.state, mailbox: v.mailbox || "" };
			return v;
		}
		/* nick.identity: the hub's verdict, on every relayed write, for
		   consumers that act on who a sender is (the credit bots). Always
		   overwritten here, so a sender cannot declare its own standing.
		     state   held | new | contested | separate
		     account true only when the name is a futureland account's and
		             this connection is linked to it
		     via     local (this BBS's own clients) | bbs (a door elsewhere)
		             | bridge (IRC, Telegram, ...: never an account)
		   Documented in mods/load/chat_identity_fields.md. */
		function applyToNick(nick, v, client) {
			var ent = registry().names[lower(nick.name)];
			var via = isBridge(client) ? "bridge" : isTrusted(client) ? "local" : "bbs";
			nick.identity = {
				state: v.state,
				account: via !== "bridge" && (v.state === "held" || v.state === "new") && !!ent && hasLocal(ent),
				via: via
			};
			if (v.state === "contested") {
				/* badge the sender's own avatar: the one it sent, else the one
				   every client would look up for the name; none -> no stamp
				   (the site still shows its own badge from nick.verify) */
				var base = decodeAvatar(nick.avatar) ? nick.avatar : lookupAvatar(nick.name, nick.host);
				var stamped = base ? stampAvatar(base, config().badgeAttr, config().cornerAttr) : "";
				if (stamped) nick.avatar = stamped;
				else if (nick.avatar !== undefined) delete nick.avatar;
				nick.mailbox = v.mailbox;
				nick.verify = { state: "contested", text: v.text };
			} else if (v.state === "separate") {
				nick.mailbox = v.mailbox;
				nick.verify = { state: "separate", text: v.text };
			} else {
				/* nobody declares their own standing */
				if (nick.verify !== undefined) delete nick.verify;
				if (!isTrusted(client) && !isBridge(client) && nick.mailbox !== undefined) delete nick.mailbox;
			}
		}

		/* The built-in rooms and the registered public channels are rooms
		   whatever the registry says (a user may not take "main"). A web room
		   is one only when no registered name matches: the website refuses
		   to create a room named like a user, but old data carries one. */
		/* the hub's live chat tree: json-db keeps it at masterData.data
		   (a plain {data} object is accepted too, for tests) */
		function dbRoot() {
			if (!db) return null;
			if (db.masterData && db.masterData.data) return db.masterData.data;
			return db.data || null;
		}
		function isRoom(x) {
			var k = lower(x);
			if (BUILTIN_ROOMS[k]) return true;
			try {
				var root = dbRoot();
				var pub = root && root.public_channels;
				if (pub) for (var p in pub) if (lower(p) === k) return true;
				if (!registry().names[k]) {
					var rooms = root && root.web_rooms;
					if (rooms) for (var r in rooms) if (lower(r) === k) return true;
				}
			} catch (e) {}
			return false;
		}
		function isProtectedName(x) {
			if (!x || isRoom(x)) return false;
			var reg = registry();
			var k = lower(x);
			if (k === lower(config().serviceNick)) return true;
			if (reg.names[k]) return true;
			/* a contested sender's own mailbox (name@origin) is protected too */
			var at = k.indexOf("@");
			return at > 0 && !!reg.names[k.substr(0, at)];
		}
		function ownsName(client, x) {
			var id = client.identity;
			if (!id || !id.name) return false;
			var k = lower(x);
			if (lower(id.name) === k) return id.state === "held" || id.state === "new";
			return !!id.mailbox && lower(id.mailbox) === k;
		}
		function redirect(client, parts, loc, packet) {
			/* this connection's own name while contested: use its mailbox */
			var id = client.identity;
			var target = "channels." + id.mailbox + (parts.length > 2 ? "." + parts.slice(2).join(".") : "");
			packet.location = target;
			if (!client.locAlias) client.locAlias = {};
			client.locAlias[target] = loc;
			return { allow: true, redirected: target };
		}
		function deny(reason) { return { allow: false, reason: reason }; }

		function gate(client, oper, parts, loc, packet) {
			if (isTrusted(client)) return { allow: true };
			var root = parts[0] || "";
			if (READ_ONLY_ROOTS[root]) {
				if (MUTATING[oper]) return deny("that record is managed by the website");
				return { allow: true };
			}
			if (root !== "channels") {
				if (MUTATING[oper]) return deny("writes outside channels are not accepted from a remote client");
				return { allow: true };
			}
			var x = parts[1] || "";
			var sub = lower(parts[2] || "");
			if (parts.length < 2 || !x) return MUTATING[oper] ? deny("writes to the channel list are not accepted") : { allow: true };
			if (isRoom(x)) {
				if (parts.length === 2 && MUTATING[oper]) return deny("a room cannot be rewritten or removed by a remote client");
				if (sub === "history" && MUTATING[oper] && oper !== "PUSH") return deny("history is append-only");
				return { allow: true };
			}
			if (!isProtectedName(x)) return { allow: true };	/* a new room or unknown key: as before */
			var id = client.identity;
			var own = lower(id && id.name) === lower(x);
			if (own && (id.state === "contested" || id.state === "separate")) {
				if (sub === "messages" || sub === "history") return redirect(client, parts, loc, packet);
				return deny("that mailbox belongs to the holder of \"" + x + "\"");
			}
			if (ownsName(client, x)) return { allow: true };
			if (parts.length === 2) return deny("that mailbox belongs to someone else");
			if (sub === "messages") {
				if (oper === "WRITE") return { allow: true };		/* sending a PM */
				return deny("only the holder of \"" + x + "\" may read that mailbox");
			}
			if (sub === "history") {
				if (oper === "PUSH") return { allow: true };		/* the PM sender appends */
				return deny("only the holder of \"" + x + "\" may read that history");
			}
			if (MUTATING[oper]) return deny("that record belongs to the holder of \"" + x + "\"");
			return { allow: true };
		}

		function cycle() {
			try { presence(); } catch (e) { logf(LOG_WARNING, "chat identity: presence: " + e); }
			try { save(false); } catch (e) { logf(LOG_WARNING, "chat identity: save: " + e); }
		}

		return {
			handle: handle,
			judge: judge,
			gate: function (client, packet) {
				return gate(client, str(packet.oper).toUpperCase(), str(packet.location).split("."), str(packet.location), packet);
			},
			registry: registry,
			save: save,
			cycle: cycle,
			config: config,
			findClaim: findClaim,
			codeValid: codeValid,
			isRoom: isRoom,
			isProtectedName: isProtectedName
		};
	}

	return {
		create: create,
		origin: origin,
		mailboxFor: mailboxFor,
		stampAvatar: stampAvatar,
		hasBadge: hasBadge,
		decodeAvatar: decodeAvatar,
		AV_SIZE: AV_SIZE,
		AV_W: AV_W,
		AV_H: AV_H,
		BADGE_CELLS: BADGE_CELLS,
		DEFAULT_CORNER_ATTR: DEFAULT_CORNER_ATTR,
		DEFAULT_BADGE_ATTR: DEFAULT_BADGE_ATTR
	};
})();

ChatIdentity;

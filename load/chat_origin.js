/* chat_origin.js - which listener a JSON chat client arrived on, and what
 * sender identity a write from it may carry.
 *
 * The hub (mods/my-json-service.js) listens on every address of this box.
 * Our own clients are pointed at distinct loopback addresses (Linux routes
 * all of 127.0.0.0/8 to loopback), so the address a connection was accepted
 * on says what kind of client it is without any handshake:
 *
 *   ctrl/chat_origins.ini
 *     [listeners]      accepted-on address -> class   (127.0.0.2 = web ...)
 *     [public_as]      remote address      -> class   (a trusted client that
 *                                                      can't reach loopback)
 *     [public_as_hosts] class = comma list of host globs a [public_as]
 *                      address is trusted for; a write with any other host
 *                      turns that connection into an ordinary public one
 *                      (the same box may run the bots and a standalone
 *                      door). No entry = trusted for every host.
 *     [local_hosts]    nick.host strings only our own classes may use; a
 *                      write from the public listener claiming one is
 *                      refused (host = class, the value is a note)
 *     [class_hosts]    class = comma list of host globs that class may use;
 *                      no entry = unrestricted
 *
 * Any connection accepted on a loopback address with no [listeners] entry is
 * class "local" (legacy 127.0.0.1 clients). Anything else is "public".
 *
 * The ini is re-read whenever its modification time changes, so adding a
 * listener, a reserved host or a trusted address never needs a restart.
 *
 * Loaded with load(scope, ...): scope.ChatOrigin.
 */

var ChatOrigin = (function () {
	var PUBLIC = "public";
	var LOCAL = "local";
	var cache = {};	/* ini path -> { date, cfg } */

	function str(v) {
		if (v === undefined || v === null) return "";
		return String(v);
	}
	function trim(s) { return str(s).replace(/^\s+|\s+$/g, ""); }
	function lower(s) { return trim(s).toLowerCase(); }

	function isLoopback(ip) {
		ip = lower(ip);
		if (ip.indexOf("::ffff:") === 0) ip = ip.substr(7);
		return ip.indexOf("127.") === 0 || ip === "::1";
	}

	/* case-insensitive glob: '*' matches any run of characters */
	function globMatch(pattern, value) {
		pattern = lower(pattern);
		value = lower(value);
		if (!pattern.length) return false;
		var re = "^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
		return new RegExp(re).test(value);
	}

	function splitList(s) {
		var out = [];
		var parts = str(s).split(",");
		for (var i = 0; i < parts.length; i++) {
			var p = trim(parts[i]);
			if (p.length) out.push(p);
		}
		return out;
	}

	function emptyConfig() {
		return { listeners: {}, publicAs: {}, localHosts: {}, classHosts: {}, publicAsHosts: {} };
	}

	function readIni(path) {
		var cfg = emptyConfig();
		var f = new File(path);
		if (!f.open("r")) throw new Error("cannot open " + path);
		try {
			var k, obj;
			obj = f.iniGetObject("listeners") || {};
			for (k in obj) if (lower(obj[k]).length) cfg.listeners[lower(k)] = lower(obj[k]);
			obj = f.iniGetObject("public_as") || {};
			for (k in obj) if (lower(obj[k]).length) cfg.publicAs[lower(k)] = lower(obj[k]);
			obj = f.iniGetObject("local_hosts") || {};
			for (k in obj) if (lower(k).length) cfg.localHosts[lower(k)] = lower(obj[k]) || LOCAL;
			obj = f.iniGetObject("class_hosts") || {};
			for (k in obj) {
				var list = splitList(obj[k]);
				if (list.length) cfg.classHosts[lower(k)] = list;
			}
			obj = f.iniGetObject("public_as_hosts") || {};
			for (k in obj) {
				var plist = splitList(obj[k]);
				if (plist.length) cfg.publicAsHosts[lower(k)] = plist;
			}
		} finally {
			f.close();
		}
		return cfg;
	}

	/* current config for path; re-read when the file changes, kept on error */
	function load(path) {
		path = str(path);
		var entry = cache[path];
		var date = file_exists(path) ? file_date(path) : -1;
		if (entry && entry.date === date) return entry.cfg;
		var cfg = entry ? entry.cfg : emptyConfig();
		if (date >= 0) {
			try {
				cfg = readIni(path);
			} catch (e) {
				if (typeof log === "function") log(LOG_WARNING, "chat origin: " + path + ": " + e + " (keeping previous rules)");
			}
		}
		else if (typeof log === "function" && !entry)
			log(LOG_WARNING, "chat origin: " + path + " missing: every loopback client is 'local', nothing is reserved");
		cache[path] = { date: date, cfg: cfg };
		return cfg;
	}

	/* classify an accepted connection: { cls, via } */
	function classify(localIp, remoteIp, iniPath) {
		var cfg = load(iniPath);
		var l = lower(localIp), r = lower(remoteIp);
		if (l.indexOf("::ffff:") === 0) l = l.substr(7);
		if (r.indexOf("::ffff:") === 0) r = r.substr(7);
		if (r.length && cfg.publicAs[r]) return { cls: cfg.publicAs[r], via: "public_as" };
		if (l.length && cfg.listeners[l]) return { cls: cfg.listeners[l], via: "listener" };
		if (isLoopback(l) || (!l.length && isLoopback(r))) return { cls: LOCAL, via: "loopback" };
		return { cls: PUBLIC, via: "public" };
	}

	/* the sender host a chat write carries, or null when the packet isn't a
	   write with a sender identity */
	function senderOf(packet) {
		if (!packet || str(packet.func).toUpperCase() !== "QUERY") return null;
		var oper = str(packet.oper).toUpperCase();
		if (oper !== "WRITE" && oper !== "PUSH" && oper !== "UNSHIFT" && oper !== "SPLICE") return null;
		var data = packet.data;
		if (!data || typeof data !== "object") return null;
		var nick = data.nick;
		if (!nick || typeof nick !== "object") return null;
		return { name: trim(nick.name), host: trim(nick.host), oper: oper, location: str(packet.location) };
	}

	function matchesAny(globs, host) {
		for (var i = 0; i < globs.length; i++)
			if (globMatch(globs[i], host)) return true;
		return false;
	}

	/* judge a chat packet from a classified connection:
	     { allow: true,  sender: null }            not a write with identity
	     { allow: true,  sender: {...} }           write admitted
	     { allow: false, sender: {...}, reason }   write refused
	   plus origin: { cls: "public", via: "public_as:<class>" } when a
	   [public_as] connection sent a host outside its class's
	   [public_as_hosts]: the caller should keep the connection as public
	   from then on */
	function check(origin, packet, iniPath) {
		var sender = senderOf(packet);
		if (!sender) return { allow: true, sender: null };
		var cfg = load(iniPath);
		var cls = origin && origin.cls ? lower(origin.cls) : PUBLIC;
		var host = lower(sender.host);
		var demoted;
		if (cls !== PUBLIC && origin && lower(origin.via) === "public_as" && cfg.publicAsHosts[cls] && !matchesAny(cfg.publicAsHosts[cls], host)) {
			demoted = { cls: PUBLIC, via: "public_as:" + cls };
			cls = PUBLIC;
		}
		if (cls === PUBLIC) {
			if (host.length && cfg.localHosts[host])
				return { allow: false, sender: sender, origin: demoted, reason: "host \"" + sender.host
					+ "\" is reserved for this BBS's own clients; a door must send its own BBS as bbs_id (avatar_chat.ini)" };
			return { allow: true, sender: sender, origin: demoted };
		}
		var allowed = cfg.classHosts[cls];
		if (allowed) {
			if (matchesAny(allowed, host)) return { allow: true, sender: sender };
			return { allow: false, sender: sender, reason: "host \"" + sender.host
				+ "\" is not one a " + cls + " client may send" };
		}
		return { allow: true, sender: sender };
	}

	return {
		PUBLIC: PUBLIC,
		LOCAL: LOCAL,
		load: load,
		classify: classify,
		check: check,
		senderOf: senderOf,
		isLoopback: isLoopback,
		globMatch: globMatch,
		readIni: readIni
	};
})();

ChatOrigin;

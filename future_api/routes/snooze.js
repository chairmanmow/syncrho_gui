// sbbs/mods/future_api/routes/snooze.js
//
// Board-wide snooze API for FUTURE_API: silence a person for everyone on the
// BBS. Nobody gets notifications from them (bell entries, push, chat
// pop-ups, here and in the terminal); their messages still post and show.
// Meant for a bot that detects hate speech / slurs and calls in; the sysop
// manages the same list on the website (Settings > People) and the avatar
// menu. Storage: data/notify/snoozed.json via mods/load/notify_lib.js.
//
// Endpoints (all take the secret in data; oper is not checked, use what reads best):
//   snooze/list     READ    { secret }                               -> { ok, entries: [...] }
//   snooze/check    READ    { secret, handle, network?, user? }      -> { ok, snoozed, scope, entry? }
//                           user (number or alias): also consult that member's own snoozed/ignored list
//   snooze/add      CREATE  { secret, handle, network?, reason?, by?, expiresIn? | days? | until? }
//                           -> { ok, status: 'added'|'updated', entry }
//                           expiresIn: seconds from now; days: days from now; until: time_t.
//                           None of them = until lifted. Re-adding updates reason/expiry.
//   snooze/remove   DELETE  { secret, handle, network? }             -> { ok, status: 'removed'|'not-listed' }
//
//   handle   the name as it appears (local alias or chat nick); matched case-insensitively
//   network  '' (default) = everywhere; 'local', 'mrc', 'irc' or 'ddial' = that chat network only
//   by       who/what asked (e.g. the bot's name), shown to the sysop
//
// Authorization is optional. The API is normally reached over an SSH tunnel,
// which is the access control. If data/future_api_snooze.json exists with
//   { "secret": "..." }   (8+ characters)
// every call must carry a matching data.secret (for the day the API is
// exposed over HTTPS). With no such file, calls are accepted as they come.

"use strict";

var SNOOZE_ROUTE_NAME = "snooze";
var SNOOZE_SECRET_FILE = system.data_dir + "future_api_snooze.json";
var SNOOZE_MAX_SECONDS = 10 * 365 * 86400;

function snoozeLoadSecret() {
	try {
		var f = new File(SNOOZE_SECRET_FILE);
		if (!f.open("r")) return "";
		var raw = f.read();
		f.close();
		var cfg = JSON.parse(raw);
		return cfg && typeof cfg.secret === "string" ? cfg.secret : "";
	} catch (e) {
		return "";
	}
}

function snoozeAuthorized(data) {
	var secret = snoozeLoadSecret();
	if (!secret) return { ok: true };   /* no secret configured: the tunnel is the gate */
	if (secret.length < 8) return { ok: false, error: "snooze_secret_too_short" };
	if (!data || String(data.secret || "") !== secret) return { ok: false, error: "unauthorized" };
	return { ok: true };
}

function snoozeNotify() {
	if (typeof Notify === "undefined") load(system.mods_dir + "load/notify_lib.js");
	return Notify;
}

function snoozeResolveUser(idValue) {
	var raw = String(idValue == null ? "" : idValue).replace(/^\s+|\s+$/g, "");
	if (!raw.length) return 0;
	if (/^[0-9]+$/.test(raw)) return parseInt(raw, 10);
	return system.matchuser(raw) || 0;
}

function snoozeHandle(ctx, client, packet) {
	var location = String(packet.location || "");
	var data = packet.data && typeof packet.data === "object" ? packet.data : {};
	var auth = snoozeAuthorized(data);
	if (!auth.ok) {
		log(LOG_WARNING, "FUTURE_API snooze: refused " + location + " (" + auth.error + ")");
		ctx.sendResponse(client, packet.oper || "READ", location, auth);
		return;
	}
	var N = snoozeNotify();
	var sub = location.substring("snooze/".length).toLowerCase();
	var handle = String(data.handle || data.name || "").replace(/[\x00-\x1f\x7f]/g, "").replace(/^\s+|\s+$/g, "").substr(0, 60);
	var out;

	if (sub === "list") {
		out = { ok: true, entries: N.globalSnoozeList() };

	} else if (sub === "check") {
		if (!handle.length) out = { ok: false, error: "handle_required" };
		else {
			var who = data.user !== undefined ? snoozeResolveUser(data.user) : 0;
			var r = N.isSnoozed(who, handle, data.network);
			out = { ok: true, handle: handle, snoozed: r.snoozed, scope: r.scope, entry: r.entry || null };
		}

	} else if (sub === "add") {
		if (!handle.length) out = { ok: false, error: "handle_required" };
		else {
			var now = time();
			var until = parseInt(data.until, 10) || 0;
			var seconds = parseFloat(data.expiresIn);
			var days = parseFloat(data.days);
			if (!until && seconds > 0) until = now + Math.round(seconds);
			if (!until && days > 0) until = now + Math.round(days * 86400);
			if (until && until - now > SNOOZE_MAX_SECONDS) out = { ok: false, error: "expiry_too_far" };
			else if (until && until <= now) out = { ok: false, error: "until_in_past" };
			else {
				out = N.setGlobalSnoozed(handle, { on: true, network: data.network, reason: data.reason, by: data.by || "api", until: until });
				if (out.ok) log(LOG_INFO, "FUTURE_API snooze: " + out.status + " " + handle + (until ? " until " + until : " until lifted") + (data.reason ? " (" + String(data.reason).substr(0, 80) + ")" : ""));
			}
		}

	} else if (sub === "remove") {
		if (!handle.length) out = { ok: false, error: "handle_required" };
		else {
			out = N.setGlobalSnoozed(handle, { on: false, network: data.network });
			if (out.ok) log(LOG_INFO, "FUTURE_API snooze: " + out.status + " " + handle);
		}

	} else {
		out = { ok: false, error: "unknown_snooze_call", calls: ["snooze/list", "snooze/check", "snooze/add", "snooze/remove"] };
	}
	ctx.sendResponse(client, packet.oper || "READ", location, out);
}

function make_snooze_route(ctx) {
	return {
		name: SNOOZE_ROUTE_NAME,
		match: function (packet) {
			return String(packet.location || "").toLowerCase().indexOf("snooze/") === 0;
		},
		handle: function (c, client, packet) {
			snoozeHandle(c, client, packet);
		}
	};
}

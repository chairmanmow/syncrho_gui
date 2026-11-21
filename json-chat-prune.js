/* json-chat-prune.js - cap per-channel history in the chat JSON db
 *
 * Every chat writer (avatar_chat.js, future_shell chat, the Go universal
 * door and its Slack/Telegram bridges, MRC) PUSHes onto
 * channels.<name>.history and nobody ever trims it, so chat.json grew
 * without bound. Once the single-line file passed json-db's 512KB
 * readAll() line buffer the parse failed and both JSON services fell
 * into a restart loop (Sep 2026). The service is the one chokepoint all
 * writers share, so the cap lives here and is loaded by
 * my-json-service.js and json-service-private.js.
 *
 * The 512KB loader limit itself is gone (my-json-db.js reads the whole
 * file), so since 2026-11-07 public rooms keep a much longer scrollback
 * than private mailboxes:
 *
 * Caps come from ctrl/json-db.ini:
 *   chat_history_max        = N  every other channel, e.g. the
 *                                per-user private mailboxes (default 100)
 *   chat_history_max_public = N  rooms registered in public_channels,
 *                                plus main (default 2000)
 */

var CHAT_HISTORY_MAX_DEFAULT = 100;
var CHAT_HISTORY_MAX_PUBLIC_DEFAULT = 2000;

/* Returns { other: N, pub: N } */
function chatHistoryMax() {
	var caps = { other: CHAT_HISTORY_MAX_DEFAULT, pub: CHAT_HISTORY_MAX_PUBLIC_DEFAULT };
	var ini = new File(system.ctrl_dir + "json-db.ini");
	if (ini.open("r", true)) {
		var n = Number(ini.iniGetValue(null, "chat_history_max", caps.other));
		var p = Number(ini.iniGetValue(null, "chat_history_max_public", caps.pub));
		ini.close();
		if (n > 0)
			caps.other = Math.floor(n);
		if (p > 0)
			caps.pub = Math.floor(p);
	}
	return caps;
}

function chatHistoryCapLabel(max) {
	if (max && typeof max == "object")
		return max.pub + " per public room, " + max.other + " per other channel";
	return max + " per channel";
}

/* Trim channels.*.history in place; returns number of entries dropped.
 * `max` is a number (one cap for all) or chatHistoryMax()'s object.
 * Only masterData is touched: the shadow's per-index entries carry lock /
 * subscriber info for individual messages, which nothing uses, and push()
 * simply reuses whatever shadow slot exists at the new index. */
function pruneChatHistory(db, max) {
	if (!db || !db.masterData || !db.masterData.data)
		return 0;
	var data = db.masterData.data;
	var channels = data.channels;
	if (!channels || typeof channels != "object")
		return 0;
	var caps = (max && typeof max == "object") ? max : { other: max, pub: max };
	if (!(caps.other > 0))
		caps.other = CHAT_HISTORY_MAX_DEFAULT;
	if (!(caps.pub > 0))
		caps.pub = caps.other;
	var pub = (data.public_channels && typeof data.public_channels == "object") ? data.public_channels : {};
	var dropped = 0;
	for (var name in channels) {
		var ch = channels[name];
		if (!ch || !(ch.history instanceof Array))
			continue;
		var cap = (name == "main" || pub[name] === true) ? caps.pub : caps.other;
		var overflow = ch.history.length - cap;
		if (overflow <= 0)
			continue;
		ch.history.splice(0, overflow);
		dropped += overflow;
	}
	if (dropped > 0)
		db.settings.UPDATES = true;
	return dropped;
}

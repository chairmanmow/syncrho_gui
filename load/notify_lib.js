// notify_lib.js - per-user notifications ("X replied to your message ...")
// and the activity history they leave behind.
//
// Telegrams can't carry this: core's "X posted to you on ..." line has no sub
// or message number, and reading a telegram deletes it. So notifications are
// built from the message bases themselves:
//
//   Notify.indexAll()      scan every sub for messages newer than the last
//                          scan (mods/notify_indexer.js, run each minute by
//                          the NOTIFY timed event in ctrl/xtrn.ini). The first
//                          run backfills BACKFILL_DAYS; a sub added later
//                          starts at its newest message.
//   Notify.indexSub(code)  the same for one sub, right after a local post, so
//                          web and terminal replies show up at once.
//
// A new message notifies:
//   reply    the local author of the message it replies to (thread_back, or
//            reply_id for network replies), whatever its To says
//   to_you   a local user it's addressed to, when it was written here (a
//            network To of "Mike" says nothing about our Mike)
// never the poster themselves, and only someone who can read the sub.
//
// Files, all in data/notify/:
//   scan.json   { subs: { code: last message number scanned }, at }
//   NNNN.json   { unread, entries: [ newest first, at most MAX_ENTRIES ],
//                 seen: { contentId: readAt, ... } (bounded read receipts) }
//   entry       { id, type, t, read, actor, actor_ext, sub, num, thread,
//                 subject, snippet, grp, area }
// Read entries stay: they are the user's activity history.
//
// Preferences, one set per user for every kind of notification and every
// way of delivering one (data/notify/NNNN.prefs.json):
//   { toast: { <kind>: bool }, push: { <kind>: bool }, chat: { <kind>: mode } }
// `chat` is how the web client announces a chat message you aren't looking
// at: 'off', 'web' (in-site toast), 'native' (desktop notification) or
// 'both'; kinds and defaults in CHAT_KINDS. The client decides and delivers
// (webv4 js/chat.js); nothing on the server sends chat-room notifications.
// kinds and per-delivery defaults in PREF_KINDS below. `push` is native
// push (mods/load/push_lib.js), sent only to devices the user enabled.
//
// Muting, who never notifies a user (see the "muting" section):
//   personal   the terminal shell's people list (fshell_ts shell_prefs.json
//              notifications.ignored): snoozed (hideChat false) or ignored
//              (hideChat true). Either drops their notifications here, in the
//              shell and on the site; social_lib.js edits the same list.
//   board-wide data/notify/snoozed.json { entries: [ { handle, label, network,
//              reason, by, added, until } ] }: nobody gets notifications from
//              these people. The sysop sets them on the site; bots through
//              FUTURE_API (mods/future_api/routes/snooze.js). `until` is a
//              time_t, 0 = until lifted; expired entries drop on read.
//   allow      a member's own overrides of board-wide snoozes, in their prefs
//              file: `allow: [ { handle, label, added } ]`. An allowed person
//              notifies that member again, board-wide snooze or not. Their
//              own snoozed/ignored list still wins.
// Journal entries from a muted actor are stored already read (history, never
// a badge or a push) and left out of list() / unread() while the mute holds.

var Notify = (function () {
    var DIR = system.data_dir + 'notify/';
    var SCAN = DIR + 'scan.json';
    var RUN_LOCK = DIR + 'indexer.lock';
    var MAX_ENTRIES = 500;
    var MAX_SEEN = 2000;
    var BACKFILL_DAYS = 30;
    var SNIPPET_LEN = 140;
    var LOCK_WAIT_MS = 3000;

    if (typeof USER_DELETED === 'undefined') load('sbbsdefs.js');

    function userPath(n) { return DIR + format('%04u', n) + '.json'; }
    function prefsPath(n) { return DIR + format('%04u', n) + '.prefs.json'; }

    /* Every notification kind, with its default per delivery. Chat rooms
       on MRC/DDial only ever notify while the user is on that network. */
    var PREF_KINDS = {
        forum:        { toast: false, push: true },   /* replies and messages to you on the boards */
        telegram:     { toast: false, push: true },   /* telegrams and system notices */
        chat_private: { toast: true,  push: true },   /* private chat messages, any network */
        chat_mention: { toast: false, push: true },   /* site closed: your name said in an Avatar Chat room (chat_push.js) */
        chat_local:   { toast: true,  push: true },   /* site closed: Avatar Chat activity, throttled by options.chat_local_every */
        chat_mrc:     { toast: true,  push: false },  /* the MRC room you're in */
        chat_ddial:   { toast: true,  push: false },  /* DDial, while you're on it */
        chat_irc:     { toast: true,  push: false }   /* your IRC channel, while you're on IRC */
    };
    var PREF_DELIVERIES = ['toast', 'push'];
    /* Non-boolean settings: default and the values allowed.
       chat_local_every: minutes between Avatar Chat activity pushes per room
       while the site is closed (0 = every message). */
    var PREF_OPTIONS = {
        chat_local_every: { def: 10, allowed: [0, 10, 30, 60] }
    };

    /* Chat notifications, one delivery mode each (see the header). */
    var CHAT_MODES = ['off', 'web', 'native', 'both'];
    var CHAT_KINDS = {
        chat_private: 'both',   /* private messages, any network */
        chat_mention: 'both',   /* your name said in an Avatar Chat room */
        chat_local:   'web',    /* Avatar Chat rooms */
        chat_mrc:     'web',
        chat_ddial:   'web',
        chat_irc:     'web'
    };

    /* Before `chat` existed, toast and push booleans said the same thing. */
    function legacyChatMode(saved, kind) {
        var t = saved.toast && typeof saved.toast[kind] === 'boolean' ? saved.toast[kind] : null;
        var p = saved.push && typeof saved.push[kind] === 'boolean' ? saved.push[kind] : null;
        if (t === null && p === null) return CHAT_KINDS[kind];
        return t && p ? 'both' : t ? 'web' : p ? 'native' : 'off';
    }

    /* A user's preferences, every kind filled in. */
    function prefs(n) {
        var saved = readJson(prefsPath(n)) || {};
        var out = {};
        PREF_DELIVERIES.forEach(function (d) {
            var have = saved[d] && typeof saved[d] === 'object' ? saved[d] : {};
            out[d] = {};
            for (var kind in PREF_KINDS) {
                out[d][kind] = typeof have[kind] === 'boolean' ? have[kind] : PREF_KINDS[kind][d];
            }
        });
        var opts = saved.options && typeof saved.options === 'object' ? saved.options : {};
        out.options = {};
        for (var o in PREF_OPTIONS) {
            out.options[o] = PREF_OPTIONS[o].allowed.indexOf(opts[o]) !== -1 ? opts[o] : PREF_OPTIONS[o].def;
        }
        var chat = saved.chat && typeof saved.chat === 'object' ? saved.chat : null;
        out.chat = {};
        for (var ck in CHAT_KINDS) {
            out.chat[ck] = chat && CHAT_MODES.indexOf(chat[ck]) !== -1 ? chat[ck] : legacyChatMode(saved, ck);
        }
        /* Board-wide snoozes this member lifted for themselves (setAllowed). */
        out.allow = [];
        (Array.isArray(saved.allow) ? saved.allow : []).forEach(function (a) {
            var key = a && typeof a === 'object' ? handleKey(a.handle || a.label) : '';
            if (key.length && out.allow.length < 200) out.allow.push({ handle: key, label: cleanHandle(a.label || a.handle), network: '', added: parseInt(a.added, 10) || 0 });
        });
        return out;
    }

    /* Lift (on) or restore (off) a board-wide snooze for user n alone. */
    function setAllowed(n, handle, on) {
        var key = handleKey(handle);
        if (!(n > 0) || !key.length) return { ok: false, error: 'name_required' };
        var next = prefs(n), at = -1, i;
        for (i = 0; i < next.allow.length; i++) if (next.allow[i].handle === key) { at = i; break; }
        if (on === false) {
            if (at < 0) return { ok: true, status: 'not-listed' };
            next.allow.splice(at, 1);
        } else {
            if (at >= 0) return { ok: true, status: 'already' };
            if (next.allow.length >= 200) return { ok: false, error: 'list_full' };
            next.allow.push({ handle: key, label: cleanHandle(handle), network: '', added: time() });
        }
        if (!writeJson(prefsPath(n), next)) return { ok: false, error: 'write_failed' };
        return { ok: true, status: on === false ? 'restored' : 'allowed', allow: next.allow };
    }
    function allowList(n) { return n > 0 ? prefs(n).allow : []; }

    /* Change some preferences ({ toast: { chat_mrc: false } }); returns all. */
    function setPrefs(n, patch) {
        var next = prefs(n);
        PREF_DELIVERIES.forEach(function (d) {
            var p = patch && patch[d];
            if (!p || typeof p !== 'object') return;
            for (var kind in PREF_KINDS) {
                if (typeof p[kind] === 'boolean') next[d][kind] = p[kind];
            }
        });
        var po = patch && patch.options;
        if (po && typeof po === 'object') {
            for (var o in PREF_OPTIONS) {
                var v = typeof po[o] === 'string' ? parseInt(po[o], 10) : po[o];
                if (PREF_OPTIONS[o].allowed.indexOf(v) !== -1) next.options[o] = v;
            }
        }
        var pc = patch && patch.chat;
        if (pc && typeof pc === 'object') {
            for (var ck in CHAT_KINDS) {
                if (CHAT_MODES.indexOf(pc[ck]) !== -1) next.chat[ck] = pc[ck];
            }
        }
        writeJson(prefsPath(n), next);
        return next;
    }

    function readJson(path) {
        var f = new File(path);
        if (!f.open('r')) return null;
        try { return JSON.parse(f.read()); } catch (e) { return null; } finally { f.close(); }
    }

    /* Write to a temp name and rename, so a reader never sees half a file. */
    function writeJson(path, value) {
        if (!file_isdir(DIR)) mkdir(DIR);
        var f = new File(path + '.' + random(1e9) + '.tmp');
        if (!f.open('w')) return false;
        f.write(JSON.stringify(value));
        f.close();
        if (!file_rename(f.name, path)) { file_remove(path); return file_rename(f.name, path); }
        return true;
    }

    /* Run fn while holding lock file `path`; false if it stays busy. */
    function withLock(path, waitMs, maxAge, fn) {
        if (!file_isdir(DIR)) mkdir(DIR);
        var until = Date.now() + waitMs;
        while (!file_mutex(path, String(Date.now()), maxAge)) {
            if (Date.now() >= until) return false;
            mswait(50);
        }
        try { fn(); } finally { file_remove(path); }
        return true;
    }

    /* A user's notifications, changed under their lock. */
    function updateUser(n, fn) {
        var result;
        withLock(userPath(n) + '.lock', LOCK_WAIT_MS, 10, function () {
            var data = readJson(userPath(n)) || { unread: 0, entries: [] };
            if (fn(data) === false) return;
            if (data.entries.length > MAX_ENTRIES) data.entries.length = MAX_ENTRIES;
            data.unread = 0;
            data.entries.forEach(function (e) { if (!e.read) data.unread++; });
            writeJson(userPath(n), data);
            result = data;
        });
        return result;
    }

    function load_(n) { return readJson(userPath(n)) || { unread: 0, entries: [] }; }

    /* ---- muting ---- */

    var PEOPLE_PATH = system.mods_dir + 'fshell_ts/data/prefs/shell_prefs.json';
    var GLOBAL_SNOOZE = DIR + 'snoozed.json';
    var GLOBAL_LOCK = GLOBAL_SNOOZE + '.lock';
    var GLOBAL_MAX = 500;
    var NETWORKS = ['', 'local', 'mrc', 'irc', 'ddial'];

    function cleanHandle(v) {
        return String(v === undefined || v === null ? '' : v).replace(/[\x00-\x1f\x7f]/g, '').replace(/^\s+|\s+$/g, '').substr(0, 60);
    }
    function handleKey(v) { return cleanHandle(v).toLowerCase(); }
    /* '' = everywhere; chat networks as the shell names them. */
    function netKey(v) {
        v = String(v || '').toLowerCase();
        return NETWORKS.indexOf(v) > 0 ? v : '';
    }

    /* The user's snoozed and ignored people, as the shell stores them. */
    function personalMutes(n) {
        if (!(n > 0)) return [];
        var data = readJson(PEOPLE_PATH);
        var entry = data && data.users && data.users['user-' + n];
        var list = entry && entry.notifications && Array.isArray(entry.notifications.ignored) ? entry.notifications.ignored : [];
        var out = [];
        list.forEach(function (e) {
            if (!e || typeof e !== 'object') return;
            var key = handleKey(e.handle || e.label);
            if (!key.length) return;
            out.push({ handle: key, label: cleanHandle(e.label || e.handle), network: netKey(e.network),
                tier: e.hideChat === false ? 'snoozed' : 'ignored', added: parseInt(e.added, 10) || 0 });
        });
        return out;
    }

    /* Board-wide snoozes still in force (expired ones are dropped here). */
    function globalSnoozeList() {
        var data = readJson(GLOBAL_SNOOZE) || {};
        var list = Array.isArray(data.entries) ? data.entries : [];
        var now = time(), out = [];
        list.forEach(function (e) {
            if (!e || typeof e !== 'object') return;
            var key = handleKey(e.handle || e.label);
            if (!key.length) return;
            var until = parseInt(e.until, 10) || 0;
            if (until && until <= now) return;
            out.push({ handle: key, label: cleanHandle(e.label || e.handle), network: netKey(e.network),
                reason: String(e.reason || '').substr(0, 200), by: cleanHandle(e.by),
                added: parseInt(e.added, 10) || 0, until: until });
        });
        return out;
    }

    /* Snooze `handle` for everyone (opts.on !== false) or lift it (opts.on === false).
       opts: { on, network, reason, by, until (time_t; 0 = until lifted) }.
       Returns { ok, status: 'added'|'updated'|'removed'|'not-listed', entry? } or { ok: false, error }. */
    function setGlobalSnoozed(handle, opts) {
        opts = opts || {};
        var key = handleKey(handle);
        if (!key.length) return { ok: false, error: 'name_required' };
        var net = netKey(opts.network);
        var result = { ok: false, error: 'busy' };
        withLock(GLOBAL_LOCK, LOCK_WAIT_MS, 10, function () {
            var list = globalSnoozeList(), now = time(), i, at = -1;
            for (i = 0; i < list.length; i++) if (list[i].handle === key && list[i].network === net) { at = i; break; }
            if (opts.on === false) {
                if (at < 0) { result = { ok: true, status: 'not-listed' }; return; }
                list.splice(at, 1);
                result = writeJson(GLOBAL_SNOOZE, { entries: list, updated: now })
                    ? { ok: true, status: 'removed' } : { ok: false, error: 'write_failed' };
                return;
            }
            var until = parseInt(opts.until, 10) || 0;
            if (until && until <= now) { result = { ok: false, error: 'until_in_past' }; return; }
            if (at < 0 && list.length >= GLOBAL_MAX) { result = { ok: false, error: 'list_full' }; return; }
            var e = { handle: key, label: cleanHandle(handle), network: net,
                reason: String(opts.reason || '').replace(/[\x00-\x1f\x7f]/g, ' ').substr(0, 200),
                by: cleanHandle(opts.by), added: at >= 0 ? list[at].added : now, until: until };
            if (at >= 0) list[at] = e; else list.push(e);
            result = writeJson(GLOBAL_SNOOZE, { entries: list, updated: now })
                ? { ok: true, status: at >= 0 ? 'updated' : 'added', entry: e } : { ok: false, error: 'write_failed' };
        });
        return result;
    }

    function matchList(list, key, network) {
        for (var i = 0; i < list.length; i++) {
            if (list[i].handle === key && (list[i].network === '' || list[i].network === network)) return list[i];
        }
        return null;
    }

    /* Whether user n hears from `handle` on `network` ('local', a chat network,
       or '' for a networked forum poster). { snoozed, scope: 'snoozed'|'ignored'|'global'|'', entry? } */
    function isSnoozed(n, handle, network) {
        var key = handleKey(handle);
        if (!key.length) return { snoozed: false, scope: '' };
        var net = netKey(network);
        var p = matchList(personalMutes(n), key, net);
        if (p) return { snoozed: true, scope: p.tier, entry: p };
        var g = matchList(globalSnoozeList(), key, net);
        if (g) {
            if (matchList(allowList(n), key, net)) return { snoozed: false, scope: '', global: g, allowed: true };
            return { snoozed: true, scope: 'global', entry: g };
        }
        return { snoozed: false, scope: '' };
    }

    /* A test for journal entries user n should not hear about, or null when
       nothing is muted. A poster with an account here is 'local'; one from
       another board only matches an everywhere ('') entry, since a chat-
       network or local snooze names a different person. */
    function muter(n) {
        var personal = personalMutes(n), global = globalSnoozeList();
        if (!personal.length && !global.length) return null;
        var allow = global.length ? allowList(n) : [];
        return function (e) {
            if (!e || !e.actor || e.actor === 'Anonymous') return false;
            var key = handleKey(e.actor);
            var net = (e.actor_ext > 0 || !e.actor_net) ? 'local' : 'remote';
            if (matchList(personal, key, net)) return true;
            return !!(matchList(global, key, net) && !matchList(allow, key, net));
        };
    }

    /* Changes whenever a mute list that affects user n may have: for watchers
       that otherwise only look at the journal file. */
    function muteStamp(n) {
        return Math.max(file_date(PEOPLE_PATH) || 0, file_date(GLOBAL_SNOOZE) || 0, file_date(prefsPath(n)) || 0);
    }

    /* ---- reading ---- */

    function unread(n) {
        var data = load_(n), mute = muter(n);
        if (!mute) return data.unread || 0;
        return data.entries.filter(function (e) { return !e.read && !mute(e); }).length;
    }

    /* Page of entries: opts { filter: 'unread'|'read'|'all', offset, limit }. */
    function list(n, opts) {
        opts = opts || {};
        syncMailRead(n);
        var data = load_(n), filter = opts.filter || 'all', mute = muter(n), unreadCount = 0;
        var all = data.entries.filter(function (e) {
            if (mute && mute(e)) return false;
            if (!e.read) unreadCount++;
            return filter === 'unread' ? !e.read : filter === 'read' ? !!e.read : true;
        });
        var offset = Math.max(0, opts.offset | 0), limit = Math.max(1, Math.min(100, opts.limit || 30));
        return { unread: unreadCount, total: all.length, entries: all.slice(offset, offset + limit) };
    }

    /* Mark entries read; ids is an array of entry ids, or 'all'. */
    function markRead(n, ids) {
        var want = {};
        if (ids !== 'all') (ids || []).forEach(function (id) { want[id] = true; });
        updateUser(n, function (d) {
            var changed = false;
            d.entries.forEach(function (e) {
                if (!e.read && (ids === 'all' || want[e.id])) { e.read = true; changed = true; }
            });
            return changed;
        });
        return unread(n);
    }

    /* Exact content read receipts also cover a message read before the next
       indexer run creates its notification. Keep these bounded like the feed. */
    function markSeen(n, ids) {
        var want = {};
        (ids || []).forEach(function (id) { if (typeof id === 'string') want[id] = true; });
        updateUser(n, function (d) {
            var changed = false;
            var seen = d.seen || {};
            Object.keys(want).forEach(function (id) {
                if (!Object.prototype.hasOwnProperty.call(seen, id)) {
                    seen[id] = time();
                    changed = true;
                }
            });
            d.entries.forEach(function (e) {
                if (!e.read && want[e.id]) { e.read = true; changed = true; }
            });
            if (!changed) return false;
            var keys = Object.keys(seen).sort(function (a, b) { return seen[b] - seen[a]; });
            keys.slice(MAX_SEEN).forEach(function (id) { delete seen[id]; });
            d.seen = seen;
        });
        return unread(n);
    }

    /* Mail may also have been read in the terminal or another client. */
    function syncMailRead(n) {
        var pending = load_(n).entries.filter(function (e) { return !e.read && e.type === 'mail'; });
        if (!pending.length) return;
        var mb = new MsgBase('mail');
        if (!mb.open()) return;
        var ids = [];
        try {
            pending.forEach(function (e) {
                var h = mb.get_msg_header(false, e.num, false);
                if (h && parseInt(h.to_ext, 10) === n && (h.attr & (MSG_READ | MSG_DELETE))) ids.push(e.id);
            });
        } finally { mb.close(); }
        if (ids.length) markSeen(n, ids);
    }

    /* Add entries (any type); duplicates by id are skipped. */
    function add(n, entries) {
        if (!entries.length) return;
        updateUser(n, function (d) {
            var have = {};
            d.entries.forEach(function (e) { have[e.id] = true; });
            var fresh = entries.filter(function (e) { return !have[e.id]; });
            if (!fresh.length) return false;
            var mute = muter(n);
            fresh.forEach(function (e) {
                if (d.seen && Object.prototype.hasOwnProperty.call(d.seen, e.id)) e.read = true;
                /* History only: a muted person never raises the badge or pushes. */
                if (mute && mute(e)) e.read = true;
            });
            d.entries = fresh.concat(d.entries);
            d.entries.sort(function (a, b) { return b.t - a.t; });
            pushEntries(n, fresh);
        });
    }

    /* Native push for new entries (push_lib checks the user's prefs and
       devices). Backfill never pushes: only entries from the last hour. */
    function pushEntries(n, fresh) {
        try {
            if (typeof Push === 'undefined') load(system.mods_dir + 'load/push_lib.js');
            var avatars = null;
            try { avatars = load({}, 'avatar_lib.js'); } catch (_avatarLoad) { avatars = null; }
            /* The website's avatar rules first (sysop placeholders, linked
               handles), as the forum page shows the poster. */
            var profiles = null;
            try {
                if (typeof AvatarProfiles === 'undefined') {
                    var web = load({}, 'modopts.js', 'web') || {};
                    var lib = fullpath(system.ctrl_dir + (web.web_directory || '../webv4_custom')) + '/lib/avatar-profiles.js';
                    if (file_exists(lib)) js.global.load(lib);
                }
                profiles = (typeof AvatarProfiles !== 'undefined' && AvatarProfiles) || js.global.AvatarProfiles || null;
            } catch (_profilesLoad) { profiles = null; }
            fresh.forEach(function (e) {
                if (e.read) return;
                if (e.t < time() - 3600) return;
                if (e.type === 'mail') return;   /* the telegram already pushes new mail */
                /* The poster's avatar for the notification icon (local, or
                   networked by address); anonymous posts get none. */
                var avatar = '';
                if (profiles && e.actor !== 'Anonymous') {
                    try { avatar = profiles.avatarData(e.actor, e.actor_ext || 0, ''); } catch (_profileRead) { avatar = ''; }
                }
                if (!avatar && avatars && e.actor !== 'Anonymous') {
                    try {
                        var a = avatars.read(e.actor_ext || 0, e.actor, e.actor_ext ? undefined : (e.actor_net || undefined));
                        if (a && a.data && !a.disabled) avatar = a.data;
                    } catch (_avatarRead) { avatar = ''; }
                }
                var subject = String(e.subject || '').replace(/^(re:\s*)+/i, '') || '(no subject)';
                Push.enqueue(n, 'forum', {
                    title: e.actor + (e.type === 'reply' ? ' replied to your message' : ' posted to you'),
                    body: '\u201c' + subject + '\u201d' + (e.snippet ? ' \u2014 ' + e.snippet : ''),
                    /* By message number: the forum page resolves it to its own
                       (subject-grouped) thread key, which need not equal thread_id. */
                    url: './?page=002-forum.xjs&sub=' + encodeURIComponent(e.sub) + '&message=' + e.num + '#' + e.num,
                    tag: 'forum:' + e.id,
                    avatar: avatar
                });
            });
        } catch (err) {
            log(LOG_WARNING, 'notify: push failed: ' + err);
        }
    }

    /* ---- indexing ---- */

    /* Local accounts by the CRC-16 Synchronet puts in message indexes. */
    function userTable() {
        var web = load({}, 'modopts.js', 'web') || {};
        var guest = (web.guest || 'Guest').toLowerCase();
        var byCrc = {}, users = {};
        function put(name, n) {
            if (!name) return;
            var crc = crc16_calc(name.toLowerCase());
            (byCrc[crc] = byCrc[crc] || []).push(n);
        }
        for (var n = 1; n <= system.lastuser; n++) {
            var u = new User(n);
            if (u.settings & (USER_DELETED | USER_INACTIVE)) continue;
            if (!u.alias || u.alias.toLowerCase() === guest) continue;
            users[n] = { alias: u.alias, name: u.name, user: u };
            put(u.alias, n);
            if (u.name && u.name.toLowerCase() !== u.alias.toLowerCase()) put(u.name, n);
        }
        return { byCrc: byCrc, users: users, access: {} };
    }

    /* Local user number named `name` (alias or real name), or 0. */
    function named(table, name, crc) {
        if (!name) return 0;
        var lower = name.toLowerCase(), list = table.byCrc[crc === undefined ? crc16_calc(lower) : crc];
        if (!list) return 0;
        for (var i = 0; i < list.length; i++) {
            var u = table.users[list[i]];
            if (u.alias.toLowerCase() === lower || (u.name && u.name.toLowerCase() === lower)) return list[i];
        }
        return 0;
    }

    function canRead(table, n, code) {
        var key = n + ':' + code;
        if (table.access[key] === undefined) {
            var s = msg_area.sub[code], u = table.users[n].user;
            table.access[key] = !!(s && u.compare_ars(s.ars) && u.compare_ars(s.read_ars));
        }
        return table.access[key];
    }

    function isLocal(h) { return !h.from_net_type; }

    /* Author of a locally written header, or 0. */
    function localAuthor(table, h) {
        if (!h || !isLocal(h)) return 0;
        var ext = parseInt(h.from_ext, 10);
        if (ext > 0 && table.users[ext]) return ext;
        return named(table, h.from);
    }

    function snippet(mb, num) {
        var body = mb.get_msg_body(false, num, /* strip ctrl-a */ true, /* rfc822 */ false, /* tails */ false) || '';
        var lines = body.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x01./g, '').split(/\r?\n/);
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (/^\s*[A-Za-z]{0,3}>/.test(line)) continue;           /* quoted */
            if (/^(---|\s\*\s+Origin:|SEEN-BY:)/.test(line)) break;  /* tear/origin */
            line = line.replace(/\s+/g, ' ').trim();
            if (line) out.push(line);
            if (out.join(' ').length > SNIPPET_LEN) break;
        }
        var text = out.join(' ');
        return text.length > SNIPPET_LEN ? text.substr(0, SNIPPET_LEN - 1) + '…' : text;
    }

    /* Notifications for the messages in `idx` (index entries) of `code`. */
    function scanMessages(table, mb, code, idx, out) {
        var s = msg_area.sub[code];
        for (var i = 0; i < idx.length; i++) {
            var e = idx[i];
            if (!e || (e.attr & MSG_DELETE)) continue;
            var h = mb.get_msg_header(false, e.number, false);
            if (!h || (h.attr & MSG_DELETE)) continue;
            var poster = localAuthor(table, h);
            var hits = {};

            /* reply: the parent's local author */
            var parent = null;
            if (h.thread_back > 0) {
                var pi = mb.get_msg_index(false, h.thread_back);
                if (pi && table.byCrc[pi.from]) parent = mb.get_msg_header(false, h.thread_back, false);
            } else if (h.reply_id) {
                parent = mb.get_msg_header(String(h.reply_id), false);
            }
            var pAuthor = localAuthor(table, parent);
            if (pAuthor) hits[pAuthor] = 'reply';

            /* to_you: addressed to a local user, written here */
            if (isLocal(h) && h.to && h.to.toLowerCase() !== 'all') {
                var to = parseInt(h.to_ext, 10);
                if (!(to > 0 && table.users[to])) to = named(table, h.to, e.to);
                if (to && !hits[to] && !(h.attr & MSG_ANONYMOUS)) hits[to] = 'to_you';
            }

            for (var key in hits) {
                var n = parseInt(key, 10);
                if (n === poster) continue;
                if (poster === 0 && table.users[n] && h.from &&
                    (h.from.toLowerCase() === table.users[n].alias.toLowerCase())) continue;
                if (!canRead(table, n, code)) continue;
                if ((h.attr & MSG_PRIVATE) && hits[n] !== 'to_you') continue;
                (out[n] = out[n] || []).push({
                    id: code + ':' + h.number,
                    type: hits[n],
                    t: h.when_written_time || e.time,
                    read: false,
                    actor: (h.attr & MSG_ANONYMOUS) ? 'Anonymous' : h.from,
                    actor_ext: (!(h.attr & MSG_ANONYMOUS) && poster) ? poster : 0,
                    actor_net: (!(h.attr & MSG_ANONYMOUS) && h.from_net_addr) ? String(h.from_net_addr) : '',
                    sub: code,
                    num: h.number,
                    thread: h.thread_id || h.number,
                    parent: parent ? parent.number : 0,
                    subject: h.subject || '',
                    snippet: snippet(mb, h.number),
                    grp: s.grp_name,
                    area: s.name
                });
            }
        }
    }

    /* Scan one sub from scan.subs[code]; returns messages looked at. */
    function scanSub(table, scan, code, since, out) {
        var mb = new MsgBase(code);
        if (!mb.open()) return 0;
        try {
            var last = mb.last_msg, from = scan.subs[code];
            if (from === undefined && !since) { scan.subs[code] = last; return 0; }
            if (from !== undefined && last <= from) return 0;
            var idx = (mb.get_index() || []).filter(function (e) {
                return e && (from === undefined ? e.time >= since : e.number > from);
            });
            scanMessages(table, mb, code, idx, out);
            scan.subs[code] = last;
            return idx.length;
        } finally {
            mb.close();
        }
    }

    /* New mail to local users, as feed entries (type 'mail'). Same rules as
       scanSub: the first run only records where the mail base is (no flood
       of old mail), later runs take what arrived since. */
    function scanMail(table, scan, out) {
        var mb = new MsgBase('mail');
        if (!mb.open()) return 0;
        try {
            var last = mb.last_msg, from = scan.mail;
            if (from === undefined) { scan.mail = last; return 0; }
            if (last <= from) return 0;
            var idx = (mb.get_index() || []).filter(function (e) { return e && e.number > from; });
            for (var i = 0; i < idx.length; i++) {
                var e = idx[i];
                if (e.attr & MSG_DELETE) continue;
                var h = mb.get_msg_header(false, e.number, false);
                if (!h || (h.attr & MSG_DELETE)) continue;
                var to = parseInt(h.to_ext, 10);
                if (!(to > 0 && table.users[to])) continue;
                var poster = localAuthor(table, h);
                if (poster === to) continue;
                (out[to] = out[to] || []).push({
                    id: 'mail:' + h.number,
                    type: 'mail',
                    t: h.when_written_time || e.time,
                    read: !!(h.attr & MSG_READ),
                    actor: (h.attr & MSG_ANONYMOUS) ? 'Anonymous' : h.from,
                    actor_ext: (!(h.attr & MSG_ANONYMOUS) && poster) ? poster : 0,
                    actor_net: (!(h.attr & MSG_ANONYMOUS) && h.from_net_addr) ? String(h.from_net_addr) : '',
                    sub: 'mail',
                    num: h.number,
                    thread: 0,
                    parent: 0,
                    subject: h.subject || '',
                    snippet: snippet(mb, h.number),
                    grp: '',
                    area: 'Email'
                });
            }
            scan.mail = last;
            return idx.length;
        } finally {
            mb.close();
        }
    }

    function deliver(out) {
        var users = 0;
        for (var key in out) { add(parseInt(key, 10), out[key]); users++; }
        return users;
    }

    /* Scan every sub; returns a report, or null if another scan is running. */
    function indexAll() {
        var report = null;
        withLock(RUN_LOCK, 0, 600, function () {
            var scan = readJson(SCAN);
            var since = 0;
            if (!scan) { scan = { subs: {} }; since = time() - BACKFILL_DAYS * 86400; }
            var table = userTable(), out = {}, looked = 0;
            for (var code in msg_area.sub) looked += scanSub(table, scan, code, since, out);
            looked += scanMail(table, scan, out);
            scan.at = time();
            writeJson(SCAN, scan);
            report = { messages: looked, users: deliver(out), backfill: !!since };
        });
        return report;
    }

    /* Scan one sub now (after a local post). Skipped if a scan is running:
       that scan, or the next timed one, picks the message up. */
    function indexSub(code) {
        if (!msg_area.sub[code]) return false;
        return withLock(RUN_LOCK, 1500, 600, function () {
            var scan = readJson(SCAN);
            if (!scan) return;              /* first full scan hasn't run yet */
            var table = userTable(), out = {};
            scanSub(table, scan, code, 0, out);
            writeJson(SCAN, scan);
            deliver(out);
        });
    }

    return {
        dir: DIR,
        path: userPath,
        prefKinds: PREF_KINDS,
        chatKinds: CHAT_KINDS,
        prefs: prefs,
        setPrefs: setPrefs,
        personalMutes: personalMutes,
        globalSnoozeList: globalSnoozeList,
        setGlobalSnoozed: setGlobalSnoozed,
        isSnoozed: isSnoozed,
        allowList: allowList,
        setAllowed: setAllowed,
        muteStamp: muteStamp,
        unread: unread,
        list: list,
        markRead: markRead,
        markSeen: markSeen,
        add: add,
        indexAll: indexAll,
        indexSub: indexSub
    };
})();

/* load({}, ...) callers: a top-level var doesn't reliably land on a private
   scope, a function does (same as social_lib.js's getSocial). */
function getNotify() { return Notify; }

/* load({}, file) hands back the value of the last statement; a function
   declaration yields undefined, so end on the scope itself (as social_lib.js). */
this;

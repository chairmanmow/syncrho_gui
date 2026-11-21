/* mods/load/chat_networks_lib.js
 *
 * Which optional chat networks (MRC, DDial, IRC) a user is on. The website
 * reads and writes the same per-user file the terminal shell does:
 *
 *   future_shell/data/chat_networks/<usernum>.json
 *   {"configured": <ms last saved, 0 = never>, "mrc": true, "ddial": true, "irc": false}
 *
 * Shell side: /sbbs/mods/fshell_ts/src/chat/network_choices.ts and
 * src/runtime/chat_network_store.ts. Keep the two formats identical.
 *
 * Off = not connected at all. A user who never saved gets MRC and DDial on
 * and IRC on only if they already have a saved IRC session (IRC is opt-in).
 *
 * Usage: var ChatNetworks = load({}, 'chat_networks_lib.js');
 *        ChatNetworks.read(user.number) / ChatNetworks.save(n, choices)
 *        (not `load`: that would hide Synchronet's load() in here)
 *
 * read() also returns `persisted`: false only for genuine first-use defaults.
 * This is response metadata, not a change to the terminal's on-disk format.
 */

var NETWORKS = ['mrc', 'ddial', 'irc'];

function dataDir() {
    return system.mods_dir + 'future_shell/data/';
}

function choicesPath(userNumber) {
    return dataDir() + 'chat_networks/' + userNumber + '.json';
}

/* The file's text; '' when it does not exist; null when it exists but could
   not be read (the web server occasionally fails an open under load): the
   callers must then NOT fall back to defaults, or a passing failure would
   read as "never set up, IRC off". Retries a few times first. */
var lastReadProblem = '';

function readText(path) {
    var missing = 0;
    lastReadProblem = '';
    for (var attempt = 0; attempt < 4; attempt++) {
        var f = new File(path);
        if (!f.exists && !file_exists(path)) {
            // Seen once on the live server: a file that is there read as
            // missing. Believe "missing" only when it says so twice.
            if (++missing >= 2) return '';
        } else if (f.open('r', true)) {
            var text;
            try { text = f.read(); } finally { f.close(); }
            // An existing empty/partial file is unknown, never "never saved".
            try {
                var value = JSON.parse(text);
                if (value && typeof value === 'object' && !Array.isArray(value)) return text;
            } catch (_parseErr) { }
            lastReadProblem += 'empty or invalid JSON ';
        } else {
            lastReadProblem += 'open failed (' + f.error + ') ';
        }
        if (missing) lastReadProblem += 'not found ';
        if (typeof mswait === 'function') mswait(10);
    }
    return null;
}

/* What went wrong on the last failed read (diagnostics). */
function readProblem() { return lastReadProblem; }

/* The user's saved IRC network + channels (the shell's auto-connect file). */
function ircSession(userNumber) {
    try {
        var raw = readText(dataDir() + 'irc_session/' + userNumber + '.json');
        if (raw === null) return undefined;   // unreadable just now: unknown
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        var server = String(parsed && parsed.server || '').replace(/^\s+|\s+$/g, '');
        if (!server.length) return undefined;
        if (!Array.isArray(parsed.channels)) return undefined;
        var channels = [];
        if (parsed.channels && parsed.channels.length) {
            for (var i = 0; i < parsed.channels.length && channels.length < 16; i++) {
                var name = String(parsed.channels[i] || '').replace(/^\s+|\s+$/g, '');
                if (name.length) channels.push(name.substr(0, 60));
            }
        }
        return { server: server.substr(0, 120), channels: channels };
    } catch (e) {
        return undefined;
    }
}

function defaults(userNumber) {
    var session = ircSession(userNumber);
    if (session === undefined) return null;
    return { configured: 0, mrc: true, ddial: true, irc: !!session, persisted: false };
}

/* The user's choices, or null when they could not be read just now (unknown:
   leave everything as it is). */
function read(userNumber) {
    if (!userNumber) return { configured: 0, mrc: true, ddial: true, irc: false };
    var raw = readText(choicesPath(userNumber));
    if (raw === null) return null;
    // Saved booleans do not depend on a second, possibly busy IRC file read.
    var out = raw ? { configured: 0, mrc: true, ddial: true, irc: false, persisted: true } : defaults(userNumber);
    if (!out) return null;
    try {
        if (!raw) return out;
        var parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        for (var n = 0; n < NETWORKS.length; n++) {
            if (typeof parsed[NETWORKS[n]] !== 'boolean') return null;
        }
        var configured = Number(parsed.configured);
        if (configured > 0 && isFinite(configured)) out.configured = Math.floor(configured);
        for (var i = 0; i < NETWORKS.length; i++) {
            if (typeof parsed[NETWORKS[i]] === 'boolean') out[NETWORKS[i]] = parsed[NETWORKS[i]];
        }
    } catch (e) { return null; }
    return out;
}

/* Unique temp files: simultaneous web requests must never truncate each
   other's staging file. POSIX rename replaces atomically; never delete the
   saved destination as a fallback when a rename fails. */
function writeJson(path, value) {
    var temp = path + '.' + Date.now() + '.' + random(0x7fffffff) + '.tmp';
    var f = new File(temp);
    try {
        if (!f.open('w')) return false;
        try { if (f.write(JSON.stringify(value)) === false) return false; }
        finally { f.close(); }
        return file_rename(temp, path);
    } finally {
        if (file_exists(temp)) file_remove(temp);
    }
}

/* Write through a temp file + rename, so the shell never reads half a file. */
function save(userNumber, choices) {
    if (!userNumber) return false;
    var dir = dataDir() + 'chat_networks/';
    if (!file_isdir(dir) && !mkpath(dir)) return false;
    var path = choicesPath(userNumber);
    return writeJson(path, {
        configured: choices.configured > 0 ? Math.floor(choices.configured) : 0,
        mrc: !!choices.mrc,
        ddial: !!choices.ddial,
        irc: !!choices.irc
    });
}

/* Change one network (and optionally stamp the user as set up). */
function set(userNumber, net, on, markConfigured) {
    if (!userNumber) return null;
    var dir = dataDir() + 'chat_networks/';
    if (!file_isdir(dir) && !mkpath(dir)) return null;
    var lock = choicesPath(userNumber) + '.lock';
    var acquired = false;
    for (var attempt = 0; attempt < 25; attempt++) {
        if (file_mutex(lock, 'chat network settings', 30)) { acquired = true; break; }
        mswait(10);
    }
    if (!acquired) return null;
    try {
        var choices = read(userNumber);
        if (!choices) return null;   // never replace an unreadable record with defaults
        if (NETWORKS.indexOf(net) !== -1) choices[net] = !!on;
        if (markConfigured) choices.configured = Date.now();
        if (!save(userNumber, choices)) return null;
        choices.persisted = true;
        return choices;
    } finally { file_remove(lock); }
}

/* The BBS's curated IRC networks (modopts [chat_sec] irc_server, "host port"
   comma list; per-server channel keys; irc_channel for the first): what the
   terminal's picker and the IRC connector offer. With a user number, the
   servers that user typed in themselves follow (custom: true).
   -> [{ label, server: "host:port", channel[, custom] }] */
function ircPresets(userNumber) {
    var out = [];
    var raw = null;
    try {
        raw = load({}, 'modopts.js', 'chat');
        if (!raw || !raw.irc_server) raw = load({}, 'modopts.js', 'chat_sec');
    } catch (e) { raw = null; }
    if (raw) {
        var list = String(raw.irc_server || '').split(',');
        for (var i = 0; i < list.length; i++) {
            var spec = list[i].replace(/^\s+|\s+$/g, '');
            var parts = spec.split(/[\s:]+/);
            if (!parts[0]) continue;
            var port = parseInt(parts[1], 10);
            if (!(port > 0 && port < 65536)) port = 6667;
            var channel = typeof raw[spec] === 'string' && raw[spec].length ? raw[spec].split(',')[0]
                : (!out.length && typeof raw.irc_channel === 'string' ? raw.irc_channel : '');
            out.push({ label: parts[0], server: parts[0] + ':' + port, channel: cleanChannel(channel) });
        }
    }
    if (userNumber) {
        var own = userIrcServers(userNumber);
        for (var k = 0; k < own.length; k++) {
            var dup = false;
            for (var m = 0; m < out.length; m++) if (out[m].server.toLowerCase() === own[k].server.toLowerCase()) dup = true;
            if (!dup) out.push({ label: own[k].server.split(':')[0], server: own[k].server, channel: own[k].channel, custom: true });
        }
    }
    return out;
}

/* ---- Servers a user typed in themselves --------------------------------
   future_shell/data/irc_servers/<usernum>.json
   {"servers":[{"server":"irc.efnet.org:6667","channel":"#chan"}, ...]}
   newest first, at most MAX_OWN_SERVERS. Shell side:
   src/runtime/irc_server_list_store.ts + src/chat/irc_server_spec.ts. */
var MAX_OWN_SERVERS = 8;

/* "host", "host:port" or "host port" -> "host:port" (lowercased), or null.
   Public hostnames or IPv4 only: no localhost, LAN/loopback addresses or
   .local-style names (the connector dials from the BBS itself). */
function cleanIrcServer(text) {
    var m = /^\s*([A-Za-z0-9.-]+)(?:[\s:]+(\d{1,5}))?\s*$/.exec(String(text || ''));
    if (!m) return null;
    var host = m[1].toLowerCase().replace(/\.$/, '');
    var port = m[2] ? parseInt(m[2], 10) : 6667;
    if (!(port >= 1 && port <= 65535)) return null;
    if (host.length > 100 || host.indexOf('.') === -1) return null;
    var labels = host.split('.');
    for (var i = 0; i < labels.length; i++) {
        if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(labels[i])) return null;
    }
    if (/\.(local|localhost|lan|internal|home|arpa|test|invalid)$/.test(host)) return null;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && !publicIpv4(host)) return null;
    if (/^\d+(\.\d+)*$/.test(host) && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
    return host + ':' + port;
}

function publicIpv4(ip) {
    var o = ip.split('.').map(Number);
    for (var i = 0; i < 4; i++) if (!(o[i] >= 0 && o[i] <= 255)) return false;
    if (o[0] === 0 || o[0] === 10 || o[0] === 127 || o[0] >= 224) return false;
    if (o[0] === 169 && o[1] === 254) return false;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return false;
    if (o[0] === 192 && o[1] === 168) return false;
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return false;
    return true;
}

function ownServersPath(userNumber) {
    return dataDir() + 'irc_servers/' + userNumber + '.json';
}

/* The user's own servers, newest first ([] when none or unreadable). */
function userIrcServers(userNumber) {
    if (!userNumber) return [];
    var raw = readText(ownServersPath(userNumber));
    if (!raw) return [];
    var out = [];
    try {
        var parsed = JSON.parse(raw);
        var list = parsed && Array.isArray(parsed.servers) ? parsed.servers : [];
        for (var i = 0; i < list.length && out.length < MAX_OWN_SERVERS; i++) {
            var server = cleanIrcServer(list[i] && list[i].server);
            if (server) out.push({ server: server, channel: cleanChannel(list[i].channel) });
        }
    } catch (e) { return []; }
    return out;
}

/* Put a server at the top of the user's own list (with the channel last used there). */
function rememberIrcServer(userNumber, server, channel) {
    var clean = cleanIrcServer(server);
    if (!userNumber || !clean) return false;
    var dir = dataDir() + 'irc_servers/';
    if (!file_isdir(dir) && !mkpath(dir)) return false;
    var list = [{ server: clean, channel: cleanChannel(channel) }];
    var old = userIrcServers(userNumber);
    for (var i = 0; i < old.length && list.length < MAX_OWN_SERVERS; i++) {
        if (old[i].server !== clean) list.push(old[i]);
    }
    return writeJson(ownServersPath(userNumber), { servers: list });
}

/* An IRC channel name: '#' added when missing, no spaces/commas/bells, 50 max. */
function cleanChannel(raw) {
    var text = String(raw || '').replace(/[\s,\x07]/g, '').substr(0, 50);
    if (!text.length) return '';
    return /^[#&+!]/.test(text) ? text : '#' + text;
}

/* Save the user's IRC network + channel (the shell's auto-connect file).
   `server` is one of ircPresets() or any public "host[:port]" the user typed
   (that one joins their own list). Keeps their other channels on the same
   network. Returns the saved session or null. */
function saveIrcSession(userNumber, server, channel) {
    if (!userNumber) return null;
    var presets = ircPresets();
    var match = null;
    for (var i = 0; i < presets.length; i++) {
        if (presets[i].server.toLowerCase() === String(server || '').toLowerCase()) match = presets[i];
    }
    var typed = match ? null : cleanIrcServer(server);
    if (!match && !typed) return null;
    var target = match ? match.server : typed;
    var wanted = cleanChannel(channel);
    var old = ircSession(userNumber);
    if (old === undefined) return null;
    var channels = wanted ? [wanted] : [];
    if (old && old.server.toLowerCase() === target.toLowerCase()) {
        for (var j = 0; j < old.channels.length; j++) {
            if (old.channels[j].toLowerCase() !== wanted.toLowerCase()) channels.push(old.channels[j]);
        }
    }
    var session = { server: target, channels: channels.slice(0, 16) };
    var dir = dataDir() + 'irc_session/';
    if (!file_isdir(dir) && !mkpath(dir)) return null;
    if (!writeJson(dir + userNumber + '.json', session)) return null;
    if (typed) rememberIrcServer(userNumber, typed, wanted);
    return session;
}

this;

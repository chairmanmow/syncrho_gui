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
 */

var NETWORKS = ['mrc', 'ddial', 'irc'];

function dataDir() {
    return system.mods_dir + 'future_shell/data/';
}

function choicesPath(userNumber) {
    return dataDir() + 'chat_networks/' + userNumber + '.json';
}

function readText(path) {
    var f = new File(path);
    if (!f.exists || !f.open('r', true)) return null;
    try { return f.read(); } finally { f.close(); }
}

/* The user's saved IRC network + channels (the shell's auto-connect file). */
function ircSession(userNumber) {
    try {
        var raw = readText(dataDir() + 'irc_session/' + userNumber + '.json');
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        var server = String(parsed && parsed.server || '').replace(/^\s+|\s+$/g, '');
        if (!server.length) return null;
        var channels = [];
        if (parsed.channels && parsed.channels.length) {
            for (var i = 0; i < parsed.channels.length && channels.length < 16; i++) {
                var name = String(parsed.channels[i] || '').replace(/^\s+|\s+$/g, '');
                if (name.length) channels.push(name.substr(0, 60));
            }
        }
        return { server: server.substr(0, 120), channels: channels };
    } catch (e) {
        return null;
    }
}

function defaults(userNumber) {
    return { configured: 0, mrc: true, ddial: true, irc: !!ircSession(userNumber) };
}

function read(userNumber) {
    var out = defaults(userNumber);
    if (!userNumber) return out;
    try {
        var raw = readText(choicesPath(userNumber));
        if (!raw) return out;
        var parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return out;
        var configured = Number(parsed.configured);
        if (configured > 0 && isFinite(configured)) out.configured = Math.floor(configured);
        for (var i = 0; i < NETWORKS.length; i++) {
            if (typeof parsed[NETWORKS[i]] === 'boolean') out[NETWORKS[i]] = parsed[NETWORKS[i]];
        }
    } catch (e) { /* defaults */ }
    return out;
}

/* Write through a temp file + rename, so the shell never reads half a file. */
function save(userNumber, choices) {
    if (!userNumber) return false;
    var dir = dataDir() + 'chat_networks/';
    if (!file_isdir(dir) && !mkpath(dir)) return false;
    var path = choicesPath(userNumber);
    var temp = path + '.tmp';
    var f = new File(temp);
    if (!f.open('w')) return false;
    try {
        f.write(JSON.stringify({
            configured: choices.configured > 0 ? Math.floor(choices.configured) : 0,
            mrc: !!choices.mrc,
            ddial: !!choices.ddial,
            irc: !!choices.irc
        }));
    } finally {
        f.close();
    }
    if (file_rename(temp, path)) return true;
    if (file_exists(path)) file_remove(path);
    return file_rename(temp, path);
}

/* Change one network (and optionally stamp the user as set up). */
function set(userNumber, net, on, markConfigured) {
    var choices = read(userNumber);
    if (NETWORKS.indexOf(net) !== -1) choices[net] = !!on;
    if (markConfigured) choices.configured = Date.now();
    return save(userNumber, choices) ? choices : null;
}

/* The BBS's curated IRC networks (modopts [chat_sec] irc_server, "host port"
   comma list; per-server channel keys; irc_channel for the first): what the
   terminal's picker and the IRC connector offer.
   -> [{ label, server: "host:port", channel }] */
function ircPresets() {
    var out = [];
    var raw = null;
    try {
        raw = load({}, 'modopts.js', 'chat');
        if (!raw || !raw.irc_server) raw = load({}, 'modopts.js', 'chat_sec');
    } catch (e) { raw = null; }
    if (!raw) return out;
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
    return out;
}

/* An IRC channel name: '#' added when missing, no spaces/commas/bells, 50 max. */
function cleanChannel(raw) {
    var text = String(raw || '').replace(/[\s,\x07]/g, '').substr(0, 50);
    if (!text.length) return '';
    return /^[#&+!]/.test(text) ? text : '#' + text;
}

/* Save the user's IRC network + channel (the shell's auto-connect file).
   `server` must be one of ircPresets(); keeps their other channels on the
   same network. Returns the saved session or null. */
function saveIrcSession(userNumber, server, channel) {
    if (!userNumber) return null;
    var presets = ircPresets();
    var match = null;
    for (var i = 0; i < presets.length; i++) {
        if (presets[i].server.toLowerCase() === String(server || '').toLowerCase()) match = presets[i];
    }
    if (!match) return null;
    var wanted = cleanChannel(channel);
    var old = ircSession(userNumber);
    var channels = wanted ? [wanted] : [];
    if (old && old.server.toLowerCase() === match.server.toLowerCase()) {
        for (var j = 0; j < old.channels.length; j++) {
            if (old.channels[j].toLowerCase() !== wanted.toLowerCase()) channels.push(old.channels[j]);
        }
    }
    var session = { server: match.server, channels: channels.slice(0, 16) };
    var dir = dataDir() + 'irc_session/';
    if (!file_isdir(dir) && !mkpath(dir)) return null;
    var f = new File(dir + userNumber + '.json');
    if (!f.open('w')) return null;
    try { f.write(JSON.stringify(session)); } finally { f.close(); }
    return session;
}

this;

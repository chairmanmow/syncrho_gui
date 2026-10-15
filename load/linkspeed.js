// /sbbs/mods/load/linkspeed.js
// How fast the caller's terminal actually takes in what we send, measured once
// per session and shared through bbs.mods, so every door in the logon chain can
// decide whether to animate without probing again.
//
// The server cannot see a slow link in its own send queue (the backlog sits in
// the client's receive window), so this times cursor-position round trips: the
// terminal only answers once it has processed everything queued ahead of the
// query. Two bare round trips (the first waits out any backlog) give latency;
// one after a burst of invisible filler gives latency + drain, and the
// difference is the rate. Same method as the fshell_ts link meter and the
// Stereo door.
//
// Usage:
//   var linkspeed = load({}, '/sbbs/mods/load/linkspeed.js');
//   linkspeed.tier()       // 'full' | 'lite' | 'static'
//   linkspeed.reading()    // { kbps, source } or null when not measurable
//   linkspeed.roundTrip()  // one cursor round trip in ms, or null
//
// KB/s here is bytes per millisecond (1 KB = 1000 bytes).

"use strict";

var KEY = 'link_speed';                 // bbs.mods slot this session's reading lives in
var SHELL_KEY = 'fshell_link_reading';  // the shell's own first-paint reading, if any
var STATIC_KBPS = 8;    // below this (any modem up to 56k): draw once, never animate
var LITE_KBPS = 40;     // below this: animate at a fraction of the normal rate
var USER_ANSI_FLAG = 1 << 1;            // userdefs.js USER_ANSI
var GETXY_TIMEOUT_MS = 5000;            // Synchronet's ansi_getxy gives up after 5 s
var FILL = '\x1b[s\x1b[u';              // save/restore cursor: harmless, nothing drawn
var STALLED_KBPS = 1;                   // reading for a link still >5 s behind before the probe

function roundTrip() {
    var started = Date.now();
    var pos = null;
    try { pos = console.getxy(); } catch (e) { pos = null; }
    return pos ? Date.now() - started : null;
}

function filler(bytes) {
    var s = '';
    while (s.length < bytes) s += FILL;
    return s;
}

// A small burst first, so a modem-speed caller only waits on ~2 KB (about a
// second at 14.4); a bigger one when the small one drained too fast to judge.
function probe() {
    try { if (!(console.autoterm & USER_ANSI_FLAG)) return null; } catch (e) { return null; }
    // This terminal answered ANSI queries at connect, so a first round trip that
    // runs out the 5 s timeout is a backlog that deep -- a slow link, not a
    // silent terminal.
    if (roundTrip() === null) return STALLED_KBPS;
    var rtt = roundTrip();
    if (rtt === null) return null;
    var sizes = [2048, 16384];
    var kbps = null;
    for (var i = 0; i < sizes.length; i++) {
        var fill = filler(sizes[i]);
        console.write(fill);
        var t = roundTrip();
        if (t === null) return fill.length / GETXY_TIMEOUT_MS;   // slower than this
        var drain = t - rtt;
        kbps = fill.length / Math.max(40, drain);                // under 40 ms is jitter
        if (drain >= 400) break;                                 // long enough to trust
    }
    return kbps;
}

function reading() {
    var mods = null;
    try { mods = bbs.mods; } catch (e) { mods = null; }
    if (mods && mods[KEY] !== undefined) return mods[KEY];
    var result = null;
    var shell = mods && mods[SHELL_KEY];
    if (shell && shell.kind === 'measured' && typeof shell.kbps === 'number') {
        result = { kbps: shell.kbps, source: 'shell' };
    } else {
        var kbps = probe();
        if (kbps !== null) result = { kbps: kbps, source: 'probe' };
    }
    if (mods) mods[KEY] = result;
    try {
        log(LOG_INFO, 'linkspeed: ' + (result ? '~' + result.kbps.toFixed(1) + ' KB/s (' + result.source + ')' : 'not measurable')
            + ', tier ' + tierFor(result));
    } catch (e) { }
    return result;
}

function tierFor(r) {
    if (!r) return 'full';              // unknown fails open, like every other gate here
    if (r.kbps < STATIC_KBPS) return 'static';
    if (r.kbps < LITE_KBPS) return 'lite';
    return 'full';
}

function tier() { return tierFor(reading()); }

this.reading = reading;
this.tier = tier;
this.roundTrip = roundTrip;
this.STATIC_KBPS = STATIC_KBPS;
this.LITE_KBPS = LITE_KBPS;
this;   // load() returns the script's last value: hand back this scope

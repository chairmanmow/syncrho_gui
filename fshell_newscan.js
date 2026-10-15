/* mods/fshell_newscan.js
 * New Scan (and the logon "messages to you" scan) as a door, or as the
 * scansubs loadable module (see src/newscan_entry.ts).
 *
 * CANONICAL COPY: launcher/fshell_newscan.js in the fshell_ts repository.
 * DEPLOYED COPY:  /sbbs/mods/fshell_newscan.js. Keep the two in sync.
 */

"use strict";

try {
    load("/sbbs/mods/fshell_ts/dist/newscan.js");
} catch (e) {
    var msg = "fshell_newscan: bundle failed: " +
        ((e && e.message) ? e.message : String(e)) +
        ((e && e.fileName) ? " (" + e.fileName + ":" + (e.lineNumber || "?") + ")" : "");
    try { log((typeof LOG_ERR === "number") ? LOG_ERR : 3, msg); } catch (_e1) { }
    try { writeln("\r\n\x01n\x01h\x01r" + msg + "\x01n"); } catch (_e2) { }
    // As the scansubs module, never leave the user without a scan: hand the
    // request back to the built-in one (stock code runs inside this module).
    try {
        if (typeof argv !== "undefined" && argv.length >= 2)
            bbs.scan_subs(parseInt(argv[1], 10) || 0, argv[0] === "1");
        else
            bbs.scan_subs(2 /* SCAN_NEW */, true);
    } catch (_e3) { }
}

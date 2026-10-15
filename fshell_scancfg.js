/* mods/fshell_scancfg.js
 * New Scan settings (icon grid) as a door; there is no Synchronet module
 * hook for this screen (see src/scancfg_entry.ts).
 *
 * CANONICAL COPY: launcher/fshell_scancfg.js in the fshell_ts repository.
 * DEPLOYED COPY:  /sbbs/mods/fshell_scancfg.js. Keep the two in sync.
 */

"use strict";

try {
    load("/sbbs/mods/fshell_ts/dist/scancfg.js");
} catch (e) {
    var msg = "fshell_scancfg: bundle failed: " +
        ((e && e.message) ? e.message : String(e)) +
        ((e && e.fileName) ? " (" + e.fileName + ":" + (e.lineNumber || "?") + ")" : "");
    try { log((typeof LOG_ERR === "number") ? LOG_ERR : 3, msg); } catch (_e1) { }
    try { writeln("\r\n\x01n\x01h\x01r" + msg + "\x01n"); } catch (_e2) { }
}

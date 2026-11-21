/* mods/fshell_logon_art.js
 * Post-login art, centred on the terminal: customlogon.js loads this in
 * place of the raw top-left draw (see src/logon_art_entry.ts).
 *
 * CANONICAL COPY: launcher/fshell_logon_art.js in the fshell_ts repository.
 * DEPLOYED COPY:  /sbbs/mods/fshell_logon_art.js. Keep the two in sync.
 *
 * A bundle failure throws so the caller can fall back to its old draw.
 */

"use strict";

try {
    load("/sbbs/mods/fshell_ts/dist/logon_art.js");
} catch (e) {
    try {
        log((typeof LOG_ERR === "number") ? LOG_ERR : 3, "fshell_logon_art: bundle failed: " +
            ((e && e.message) ? e.message : String(e)) +
            ((e && e.fileName) ? " (" + e.fileName + ":" + (e.lineNumber || "?") + ")" : ""));
    } catch (_e1) { }
    throw e;
}

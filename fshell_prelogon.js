/* mods/fshell_prelogon.js
 * Pre-mail logon hook: text/menu/logoninfo.msg runs it via
 * @EXEC:fshell_prelogon@ (see src/prelogon_entry.ts).
 *
 * CANONICAL COPY: launcher/fshell_prelogon.js in the fshell_ts repository.
 * DEPLOYED COPY:  /sbbs/mods/fshell_prelogon.js. Keep the two in sync.
 *
 * A bundle failure only logs: the logon carries on with the stock prompts.
 */

"use strict";

try {
    load("/sbbs/mods/fshell_ts/dist/prelogon.js");
} catch (e) {
    try {
        log((typeof LOG_ERR === "number") ? LOG_ERR : 3, "fshell_prelogon: bundle failed: " +
            ((e && e.message) ? e.message : String(e)) +
            ((e && e.fileName) ? " (" + e.fileName + ":" + (e.lineNumber || "?") + ")" : ""));
    } catch (_e1) { }
}

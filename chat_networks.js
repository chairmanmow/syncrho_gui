/* mods/chat_networks.js
 * Chat network guide + setup, runnable on its own (a menu item, another
 * shell, a sysop running ;EXEC ?chat_networks): src/chat_networks_entry.ts.
 * fshell_ts runs the bundle directly from Settings > Chat Networks and
 * /net setup; the first-time logon run comes from fshell_prelogon.
 *
 * CANONICAL COPY: launcher/chat_networks.js in the fshell_ts repository.
 * DEPLOYED COPY:  /sbbs/mods/chat_networks.js. Keep the two in sync.
 */

"use strict";

try {
    load("/sbbs/mods/fshell_ts/dist/chat_networks.js");
} catch (e) {
    try {
        log((typeof LOG_ERR === "number") ? LOG_ERR : 3, "chat_networks: bundle failed: " +
            ((e && e.message) ? e.message : String(e)) +
            ((e && e.fileName) ? " (" + e.fileName + ":" + (e.lineNumber || "?") + ")" : ""));
    } catch (_e1) { }
}

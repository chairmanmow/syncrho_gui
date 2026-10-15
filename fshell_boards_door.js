/* mods/fshell_boards_door.js
 * Message Boards as a door: the fshell_ts forum browser run outside the
 * shell by StandaloneHost (see src/message_boards_door_entry.ts).
 *
 * CANONICAL COPY: launcher/fshell_boards_door.js in the fshell_ts repository.
 * DEPLOYED COPY:  /sbbs/mods/fshell_boards_door.js. Keep the two in sync.
 */

"use strict";

try {
    load("/sbbs/mods/fshell_ts/dist/message_boards_door.js");
} catch (e) {
    var msg = "fshell_boards_door: bundle failed: " +
        ((e && e.message) ? e.message : String(e)) +
        ((e && e.fileName) ? " (" + e.fileName + ":" + (e.lineNumber || "?") + ")" : "");
    try { log((typeof LOG_ERR === "number") ? LOG_ERR : 3, msg); } catch (_e1) { }
    try { writeln("\r\n\x01n\x01h\x01r" + msg + "\x01n"); } catch (_e2) { }
}

#!/bin/bash
#
# chat-media-purge.sh — expire web-chat drag-and-drop attachments.
#
# Chat uploads are deliberately temporary: api/chat-upload.ssjs files them under
# root/chatmedia/<YYYY-MM-DD>/ so expiry is a whole-directory drop by date
# rather than a stat walk over every attachment ever posted.
#
# Messages keep the original URL in chat history; the embed renderer turns a
# link that no longer resolves into an "attachment expired" card, so nothing
# needs to rewrite the transcript.
#
# Install (runs daily at 04:20):
#   20 4 * * * /sbbs/mods/chat-media-purge.sh >/dev/null 2>&1
#
set -u

MEDIA_DIR="/sbbs/webv4_custom/root/chatmedia"
STAGE_DIR="/sbbs/data/chat-upload"
CTRL_DIR="/sbbs/ctrl"

# retention_days from [chatmedia], found the way exec/load/modopts.js finds it,
# so the purge and the web upload endpoint always agree:
#   1. ctrl/modopts/chatmedia.ini, its root keys (the per-user ARS sections
#      need a logged-in user; a cron job has none);
#   2. else the first of modopts.<fqdn>.ini, modopts.<host>.ini,
#      modopts.<platform>.ini, modopts.local.ini, modopts.ini (xpdev
#      iniFileName order), with any active "!include <glob>" line expanded
#      in place, globbed from the ctrl dir as sbbs does; the first [chatmedia]
#      section and the first retention_days in it win, names case-insensitive.
# The environment wins over both, then the 7-day default.
modopts_file() {
    local host fqdn f
    fqdn="$(hostname -f 2>/dev/null)"; host="$(hostname -s 2>/dev/null)"
    for f in ${fqdn:+"modopts.$fqdn.ini"} ${host:+"modopts.$host.ini"} \
             modopts.linux.ini modopts.local.ini modopts.ini; do
        [ -r "$CTRL_DIR/$f" ] && { printf '%s\n' "$CTRL_DIR/$f"; return; }
    done
}

# Print an INI file with its !include directives expanded in place.
ini_expand() {
    local line pat inc
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        if [[ "${line,,}" == '!include '* ]]; then
            pat="${line:9}"; pat="${pat#"${pat%%[![:space:]]*}"}"; pat="${pat%"${pat##*[![:space:]]}"}"
            ( cd "$CTRL_DIR" && for inc in $pat; do
                  [ -f "$inc" ] && cat -- "$inc" && echo
              done )
        else
            printf '%s\n' "$line"
        fi
    done < "$1"
}

ini_value() {   # ini_value <section or empty for root> <key>, INI on stdin
    awk -v want="$1" -v key="$2" '
        BEGIN { want = tolower(want); key = tolower(key); insec = (want == "") }
        { sub(/\r$/, "") }
        /^[ \t]*\[/ {
            if (want == "") exit
            s = $0; sub(/^[ \t]*\[/, "", s); sub(/\][ \t]*$/, "", s)
            if (found) exit
            insec = (tolower(s) == want); if (insec) found = 1; next
        }
        insec {
            k = $0; sub(/[ \t]*=.*$/, "", k); sub(/^[ \t]*/, "", k)
            if (index($0, "=") && tolower(k) == key) {
                v = $0; sub(/^[^=]*=[ \t]*/, "", v); sub(/[ \t]*[;#].*$/, "", v)
                sub(/[ \t]*$/, "", v); print v; exit
            }
        }'
}

modopts_retain() {
    local f
    if [ -r "$CTRL_DIR/modopts/chatmedia.ini" ]; then
        ini_value "" retention_days < "$CTRL_DIR/modopts/chatmedia.ini"
        return
    fi
    f="$(modopts_file)"
    [ -n "$f" ] || return 0
    ini_expand "$f" | ini_value chatmedia retention_days
}
conf_days="$(modopts_retain)"
case "$conf_days" in
    ''|*[!0-9]*|0) conf_days=7 ;;
esac
RETAIN_DAYS="${CHAT_MEDIA_RETAIN_DAYS:-$conf_days}"

# Abandoned part files: a browser tab closed mid-upload leaves staging behind.
STAGE_STALE_MIN=120

# Encoder slot locks are directories; one held this long lost its request.
LOCK_STALE_MIN=30

log() { printf '%s chat-media-purge: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1"; }

if [ ! -d "$MEDIA_DIR" ]; then
    log "no media directory at $MEDIA_DIR, nothing to do"
    exit 0
fi

cutoff="$(date -d "${RETAIN_DAYS} days ago" +%Y-%m-%d)"
removed=0
freed=0

# Date-named directories only — anything else under chatmedia is not ours.
for dir in "$MEDIA_DIR"/*/; do
    [ -d "$dir" ] || continue
    name="$(basename "$dir")"

    case "$name" in
        [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
        *) continue ;;
    esac

    # String compare is safe and correct for zero-padded ISO dates.
    if [[ "$name" < "$cutoff" ]]; then
        size="$(du -sk "$dir" 2>/dev/null | cut -f1)"
        if rm -rf -- "$dir"; then
            removed=$((removed + 1))
            freed=$((freed + ${size:-0}))
        else
            log "failed to remove $dir"
        fi
    fi
done

if [ "$freed" -ge 1024 ]; then
    freed_text="~$((freed / 1024)) MB"
else
    freed_text="~${freed} KB"
fi
log "removed ${removed} day folder(s), freed ${freed_text} (retain ${RETAIN_DAYS}d, cutoff ${cutoff})"

if [ -d "$STAGE_DIR" ]; then
    find "$STAGE_DIR" -maxdepth 1 -type f \( -name '*.part' -o -name '*.json' -o -name 'exec-*.out' \) \
        -mmin "+${STAGE_STALE_MIN}" -delete 2>/dev/null
    find "$STAGE_DIR/locks" -maxdepth 1 -type d \( -name 'slot*' -o -name 'user-*' \) \
        -mmin "+${LOCK_STALE_MIN}" -exec rmdir {} + 2>/dev/null
fi

exit 0

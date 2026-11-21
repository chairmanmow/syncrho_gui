# Chat hub sender fields (the contract for bots and clients)

The JSON chat hub on port 10088 (`mods/my-json-service.js` with
`mods/load/chat_identity.js`) rewrites the `nick` object of every message it
relays. Consumers decide who a sender is from these fields, never from the
name alone. Senders cannot set them: whatever a client puts in these fields
is deleted or overwritten before anyone else sees the message.

Applies to every `WRITE`, `PUSH`, `UNSHIFT` and `SPLICE` under `channels.*`
(room messages, room history, private mailboxes and their history).

## Fields the hub owns

| field | present | meaning |
|---|---|---|
| `identity.state` | always | `held`, `new`, `contested` or `separate` (below) |
| `identity.account` | always | `true` only when the name belongs to a futureland account **and** this connection is linked to it |
| `identity.via` | always | `local` (this BBS's own clients: shell, site, bots), `bbs` (a door on another board), `bridge` (IRC, Telegram, Discord...) |
| `verify` | contested, separate | `{state, text}`: the reason, for display (hover text, badge) |
| `mailbox` | contested, separate, web guests | `name@origin`: where private replies to this sender must go |
| `avatar` | when known | contested senders get a red frame and `?` corners stamped into the bytes |

States:

- `held`: this connection is a holder of the name. With `account: true` it is
  the futureland account (or a board linked to it by code). With
  `account: false` it is a remote user who holds the name on their own board
  only.
- `new`: first sighting of the name. `account: true` when it came from one of
  this BBS's own clients (a fresh futureland user), `false` otherwise.
  Uncontested is not verified: a stranger with an unused name is `new`.
- `contested`: the name is held by someone else and this sender has not
  linked to it. Never an account.
- `separate`: the sysop marked this board's user as a different person with
  the same name. Never an account.

`via: bridge` senders are never `held` and never an account.

## Rules for consumers

1. Anything that spends, earns or moves credit requires `identity.account === true`.
   Nothing else is sufficient.
2. A missing `identity` field means the message was not judged (written before
   this layer existed, or while `[identity] enabled = false`). Treat it as
   unknown, not as trusted. This matters when reading history.
3. Reply to `mailbox` when present, else to the plain name
   (`channels.<name>.messages`).
4. Do not trust `host` or `ip` for identity. `host` is whatever the sender's
   client was configured to say; `ip` is set by the sender.
5. Do not store the verdict and reuse it later. Judge each message on its own
   fields: a link or a new address changes the verdict between messages.

## Fields the sender owns (unchanged by the hub)

`name`, `host` (the sender's board id), `ip`, `style`, `qwkid`, `str`, `time`
and anything else. The hub only adds `host = <remote address>` when a public
sender left it empty.

## Private messages from the hub itself

The hub speaks as the service nick (`Futureland`, the first label of the
system name, or `[identity] service_nick`) in the main room and by PM.
Its PMs carry `nick.name = Futureland`, `nick.host = futureland.today` and a
`private.to` envelope naming the recipient (the Synchronet JS door and the
shell show a mailbox packet only with it).

Linking: a contested sender is PM'd a 6-digit code (15 minutes, 5 guesses).
The holder sends `link <code>` from a linked source, either as
`/msg Futureland link <code>` or typed into any room. The hub swallows the
command and confirms both sides by PM.

## Fixtures

`mods/load/chat_identity_fixtures.json`, generated from the real module by
`mods/test/make_chat_identity_fixtures.js` (re-run it after any change to
the stamping; the test runner does). One case per verdict, each with the
packet exactly as a subscriber receives it, plus the hub's link-prompt PM
and a pre-stamp history entry that carries no `identity` at all. Consumers
should test against these rather than hand-written packets.

## Connecting as a trusted client

The hub listens on every address of the futureland box. Its own clients are
told apart by the loopback address they connect to (`[listeners]`):
127.0.0.2 the site, 127.0.0.3 the shell and local doors, 127.0.0.4 bridges,
127.0.0.5 bots. A bot elsewhere reaches its listener through an SSH tunnel,
for example `ssh -N -L 10088:127.0.0.5:10088 <user>@futureland.today` and
then a chat connection to `127.0.0.1:10088` on its own side. A connection
that arrives that way is class `bot` by listener, independent of the home
address; `[public_as]` then no longer matters for it, and `[class_hosts]
bot = <persona hosts>` becomes a strict allow list instead of a demotion
rule.

## Configuration (ctrl/chat_origins.ini, hot-reloaded)

- `[identity] enabled`, `prompt`, `presence`, `service_nick`, `badge_attr`,
  `corner_attr`, `trusted_classes`.
- `[listeners]` loopback address -> class; `[public_as]` remote address ->
  class; `[public_as_hosts]` class -> host globs a public_as address is
  trusted for (the bot personas); `[local_hosts]`; `[class_hosts]`.
- The persona host list under `[public_as_hosts] bot` must contain every bot
  persona's `host`, or that persona is judged as a public sender. The bot
  code base is the natural source of truth for that list. Line format: one
  key per class, a comma-separated list of host globs, compared without
  case, `*` matching any run of characters, spaces inside a host allowed:

      [public_as_hosts]
      bot = speak-to-manager.bbs, thearcade.sys, USS Mike Henigan, akashic.records

## Registry

`data/chat_identity.json`, managed with `mods/chat_identity_admin.js`
(`list`, `claims`, `hold`, `separate`, `addip`, `drop`, `release`). Every
judged write is also appended to `data/chat_origin.log` (one JSON object per
line) with class, addresses, name, host and verdict.

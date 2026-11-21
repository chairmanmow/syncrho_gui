# Objective
We are trying to create an API service on synchronet which we can connect to from an external machine to enable bidirection communication from a client to trigger certain synchronet methods and return response data to the client to process.  

As an example of an ideal implementation might be we receive a packet like so from the client:

```
{"scope":"FUTURE_API","func":"QUERY","oper":"READ","location":"system/username?user_number=27","lock":1,"timeout":8000}
```

That would then be able to call system.username(27);

## Server: (synchronet + spidermonkey) `/sbbs/mods/future_api/service.js` & `/sbbs/mods/future_api/routes/*`

Our service.js file should mostly be responsible for loading the routes and delegating the handling of functionality to various files in `future_api/routes` before returning a response to the client.  This file should also be responsible for any logging, we should always log errors (not swallow) and we should be able to turn on a verbose mode logging all external connections, which we want turned on for our initial development.  It would be good if we could try to define things in terms of CRUD in terms of CRUD operations, and prioritize GET/READ implementations for a first wave if complexity kicks in.

## Client: (nodejs) `/sbbs/mods/future_api/connector/` & `/sbbs/mods/future_api/connector/api_definitions/*`

Ultimately, most of the deliverables for the client will be reflected in synchro-api and any submodules we wish to load there... I've also added an api_defintions, at the very least maybe we structure this as json data so we essentially know the expected contract.  It would be good if we could try to define things in terms of CRUD in terms of CRUD operations.

I've included a file that we've gotten working inside `/sbbs/mods/connector/chat-bot-example.mjs` as it does successfully read and write from a JSON-Client based service.js file.  It's just for reference, although it's closer to how this will be used in production once the API works.  I threw some methods from there in to future-api-connector.js.  Really we are using the client program as a testing mechanism while building up it's definitions and abilities to call methods on the API vioa the library code in `synchr-api.js`

---

## CREATE Operations (Message Posting & File Uploads)

The API now supports CREATE operations for whitelisted resources. This provides a sandboxed way to test write functionality before opening it up more broadly.

### Whitelist Configuration

Edit `/sbbs/mods/future_api/lib/whitelist.js` to control which subs and directories allow CREATE operations.

### Message Posting Endpoints

**Discovery:**
```json
{"scope":"FUTURE_API","func":"QUERY","oper":"READ","location":"messages/writable"}
```
Returns list of subs that allow posting.

**Post a message:**
```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "messages/post",
  "data": {
    "subCode": "metatronsmusings",
    "from": "API User",
    "to": "All",
    "subject": "Test Message",
    "body": "This is the message body text.",
    "replyTo": null
  }
}
```

**Alternative endpoint (with subCode in path):**
```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "messages/sub/metatronsmusings/post",
  "data": {
    "from": "API User",
    "subject": "Test Message",
    "body": "Message body here"
  }
}
```

### File Upload Endpoints

**Discovery:**
```json
{"scope":"FUTURE_API","func":"QUERY","oper":"READ","location":"files/writable"}
```
Returns list of directories that allow uploads.

**Preferred staged upload flow (binary or text files):**
```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "files/upload/init",
  "data": {
    "dirCode": "metatronstuff",
    "filename": "myfile.zip",
    "description": "My uploaded file",
    "from": "API User",
    "size": 12345,
    "md5": "optional32charhexchecksum",
    "overwrite": false
  }
}
```
Returns an `uploadId`, `nextOffset`, and upload limits.

```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "files/upload/chunk",
  "data": {
    "uploadId": "upl_...",
    "offset": 0,
    "contentBase64": "base64-encoded-bytes"
  }
}
```
Append chunks sequentially until `bytesWritten === size`.

```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "files/upload/commit",
  "data": {
    "uploadId": "upl_..."
  }
}
```
This moves the staged file into the target directory and indexes it with `FileBase.add()`.

```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "files/upload/abort",
  "data": {
    "uploadId": "upl_..."
  }
}
```
Cancels an in-progress staged upload and removes temp artifacts.

Current staged upload limits:
- Max file size: 16 MiB by default, 64 MiB for `media_staging` (per-directory
  `FILE_DIR_POLICY` in `lib/whitelist.js`; `files/writable` reports each
  directory's `maxSize`)
- Max decoded chunk size: 1 MiB (the JSON service accepts lines up to 2 MiB,
  set in `mods/my-json-service.js`; stock json-sock.js stops at 128 KiB)

### Media staging area (`media_staging`)

A whitelisted directory for files that only need to exist long enough for a
third party to fetch them (TikTok via Buffer, etc.). It is a normal Synchronet
file area (`[dir:Main:MEDIA_STAGING]`, `data/dirs/media_staging/`) but hidden
from members: `ars=LEVEL 100` keeps it out of every terminal and web listing,
and `DIR_NOSCAN` keeps it out of new-file scans. The API service runs without a
user, so it sees the directory regardless.

- Upload with the staged flow above using `"dirCode": "media_staging"`. Use a
  unique filename per video; a reused name risks a CDN serving the old copy.
- `files/upload/init` and `files/upload/commit` return `url`: the file is
  served as a static file at `https://futureland.today/media/<filename>`
  (`webv4_custom/root/media` is a symlink to the staging directory; the web
  server answers HEAD and `Range` requests with `Content-Type: video/mp4`).
  Optional alternative: a Caddy `handle_path /media/*` + `file_server` block
  pointed at the directory, which then has to be readable by the caddy user
  (`data/` is mode 700, so the files would need to live elsewhere).
- Delete when the post is confirmed:
```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "DELETE",
  "location": "files/delete",
  "data": { "dirCode": "media_staging", "filename": "banana-fist-20261031.mp4" }
}
```
  Returns `{ success, removedFromFilebase, removedFromDisk }`; `notFound: true`
  when nothing by that name exists. `files/dir/{code}/delete` with only
  `filename` in data is the same call. Limited to the whitelisted directories;
  a `READ` oper is refused.
- Safety net: `mods/media_staging_purge.js` runs hourly from cron and removes
  staging files (filebase entries and orphans on disk) older than 48 hours
  (`ttlHours` in the policy), plus abandoned `temp/future_api_uploads` parts.
  `jsexec mods/media_staging_purge.js -v --dry-run` shows what it would do.

**Add existing file to filebase:**
```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "files/add",
  "data": {
    "dirCode": "metatronstuff",
    "filename": "myfile.zip",
    "description": "My uploaded file",
    "from": "API User",
    "extDesc": "Extended description here",
    "tags": "utility,archive"
  }
}
```
Note: The file must already exist on disk in the directory's path.
This is mainly for files that arrived through some other transport.

**Create text file and add to filebase:**
```json
{
  "scope": "FUTURE_API",
  "func": "QUERY",
  "oper": "CREATE",
  "location": "files/create",
  "data": {
    "dirCode": "metatronstuff",
    "filename": "readme.txt",
    "content": "This is the content of the text file.",
    "description": "A readme file",
    "from": "API User",
    "overwrite": false
  }
}
```

**Alternative endpoints (with dirCode in path):**
- `files/dir/{code}/add` - Add existing file
- `files/dir/{code}/create` - Create text file
- `files/dir/{code}/delete` - Delete a file (oper `DELETE`)

Notes:
- Synchronet does not auto-index files simply because they were copied into a directory.
- The staged upload commit path indexes the file directly with `FileBase.add()` rather than shelling out to `jsexec addfiles <dircode>`.

---

## Board-wide Snooze (`routes/snooze.js`)

Silence a person for everyone on the BBS: nobody gets notifications from them
(bell entries, push, chat pop-ups, on the site and in the terminal), while their
messages still post and show. Built for a bot that detects hate speech or slurs
and calls in; the sysop sees and edits the same list on the website under
Settings > People, and in the avatar menu. Members never see the list.

Storage: `data/notify/snoozed.json` (via `mods/load/notify_lib.js`). An entry
with an expiry lifts itself; without one it holds until removed. Members can
see the list (names and expiry) and lift any entry for themselves, on the
website (Settings > People) or in the terminal (People > Board); `snooze/check`
with `user` reports that as `snoozed: false, allowed: true`.

**Authorization:** optional. Over the SSH tunnel the tunnel is the gate and no
secret is needed. To require one (e.g. if the API is ever exposed over HTTPS),
create `data/future_api_snooze.json` -> `{ "secret": "..." }` (8+ characters);
every call must then carry a matching `secret` in `data`.

```json
{"scope":"FUTURE_API","func":"QUERY","oper":"CREATE","location":"snooze/add",
 "data":{"handle":"SomeUser","reason":"slur in #main","by":"modbot","days":30}}
```
Expiry, pick one: `expiresIn` (seconds from now), `days`, or `until` (time_t).
None = until lifted. Re-adding the same handle updates its reason and expiry.
Optional `network`: `""` (default, everywhere), `local`, `mrc`, `irc`, `ddial`.

```json
{"scope":"FUTURE_API","func":"QUERY","oper":"READ","location":"snooze/check",
 "data":{"handle":"SomeUser","user":"Derdok"}}
```
-> `{ ok, snoozed, scope: 'global'|'snoozed'|'ignored'|'' , entry }`. With `user`
(number or alias) the member's own snoozed/ignored list is consulted too.

```json
{"scope":"FUTURE_API","func":"QUERY","oper":"READ","location":"snooze/list"}
{"scope":"FUTURE_API","func":"QUERY","oper":"DELETE","location":"snooze/remove","data":{"handle":"SomeUser"}}
```

Responses are `{ ok: true, ... }` or `{ ok: false, error }` with errors
`unauthorized` (secret configured and wrong), `handle_required`, `until_in_past`,
`expiry_too_far`, `list_full`.
The JSON service loads routes once per process: after adding this file, the
FUTURE_API module needs a `RELOAD` (admin packet) or a service restart.

---

## DDial Chat Bridge

The API can put a bot on the linked DDial station (read the room, chat,
send/receive private messages) via `routes/ddial.js`, which attaches a bot
BBS account as a line on the fshell_ts ddial multiplexer. Full endpoint
reference, bot integration guide, and setup steps: **`DDIAL_API.md`**.

---

### Other Considerations
Documenting the API so an agent can know how / when to use it.  This will ultimately be used by an AI chatbot to gain more context in conversations about the system.

A generic approach that can call methods dynamically seems within reach, which would be great because we get all the benefits at once.  Rather than have to take an additive approach, we can subtract what shouldn't be there.  Ultimately we'll want to block some of these methods if we create a sufficiently generic approach for security considerations.

Not every route we are going to include is also going to map to a SynchronetJSOBJ model reference, we are going to have stuff where we can query files, and we sort of started down that route with the /routes/usage.js which is a different type of implementation.  We're not going to conern ourselves with that from the start until we get further along in the plan /testing.

# Plan
1. The first thing we need to accomplish and prove is that our client and server are communicating.  We don't need to prove: a) that we can call methods from synchronet beyond what is needed to send a basic payload or b) do anything besides logging.  We need to try to hit our `ping` route and get a  `pong` response.  The server should be verbose, and the client should throw a big error that saying that it's not working as EXPECTED if it never gets the response it expected.  The server should also log all incoming data.  We need to insure that bi-directional socket communication is working.  
2. After we can prove #1 works, we can either:
    a) work on a generic model for the synchronet javascript object model
    b) work on specific implementations we have in mind like usage.js

In either event we'll try to keep our client library and server implementations in sync.  We'll use `future-api-connector.mjs` for running tests of our implementation, it's not intended to be production code.

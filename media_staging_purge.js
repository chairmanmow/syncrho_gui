// mods/media_staging_purge.js
//
// Safety-net purge for the FUTURE_API staging file areas (whitelist
// FILE_DIR_POLICY entries with staging:true, e.g. media_staging). The bot
// deletes each file itself with files/delete once the post is confirmed; this
// catches anything left behind when it crashes between upload and delete.
//
// For each staging dir: filebase entries older than ttlHours are removed with
// their file, then files on disk with no entry (orphans) older than ttlHours
// are removed. Abandoned staged uploads (temp/future_api_uploads/*.part) older
// than STALE_UPLOAD_HOURS go too.
//
// Run hourly from cron with jsexec:
//   17 * * * * /sbbs/exec/jsexec /sbbs/mods/media_staging_purge.js >/dev/null 2>&1
// Pass -v (or set MEDIA_PURGE_VERBOSE) to print every removal; --dry-run to
// only report.

"use strict";

var STALE_UPLOAD_HOURS = 48;

var verbose = false;
var dryRun = false;
for (var a = 0; a < argc; a++) {
	if (argv[a] === "-v") verbose = true;
	if (argv[a] === "--dry-run") dryRun = true;
}

function modsPath(rel) {
	var base = system.mods_dir;
	if (base && base.slice(-1) !== "/" && base.slice(-1) !== "\\") base += "/";
	return base + rel;
}

load(modsPath("future_api/lib/whitelist.js"));
if (typeof FutureAPIWhitelist === "undefined") {
	log(LOG_ERR, "media_staging_purge: whitelist failed to load");
	exit(1);
}

function say(msg) {
	log(LOG_INFO, "media_staging_purge: " + msg);
	if (verbose) print(msg);
}

function findDir(code) {
	if (file_area.dir[code]) return file_area.dir[code];
	var lower = String(code).toLowerCase();
	for (var k in file_area.dir) {
		if (k.toLowerCase() === lower) return file_area.dir[k];
	}
	return null;
}

function removePath(path) {
	if (dryRun) return true;
	return file_remove(path);
}

var now = time();
var totalRemoved = 0;

var stagingCodes = FutureAPIWhitelist.getStagingDirs();
for (var i = 0; i < stagingCodes.length; i++) {
	var code = stagingCodes[i];
	var policy = FutureAPIWhitelist.getDirPolicy(code);
	var ttl = policy.ttlHours > 0 ? policy.ttlHours : 48;
	var cutoff = now - ttl * 3600;
	var dir = findDir(code);
	if (!dir) {
		say("skip " + code + ": directory not configured");
		continue;
	}
	var removedHere = 0;

	// 1. Filebase entries past their TTL (file deleted with the entry)
	var fb = new FileBase(dir.code);
	if (fb.open()) {
		var list = fb.get_list("*", FileBase.DETAIL.NORM) || [];
		for (var f = 0; f < list.length; f++) {
			var entry = list[f];
			if (!entry || !entry.name) continue;
			var added = entry.added || entry.time || 0;
			if (added > cutoff) continue;
			var onDisk = file_exists(dir.path + entry.name);
			var ok = true;
			if (!dryRun) {
				try {
					ok = fb.remove(entry.name, onDisk);
				} catch (e) {
					ok = false;
					say("error removing " + entry.name + ": " + e);
				}
			}
			if (ok) {
				removedHere++;
				say((dryRun ? "would remove " : "removed ") + dir.code + "/" + entry.name + " (filebase entry, " +
				    Math.floor((now - added) / 3600) + "h old)");
			}
		}
		fb.close();
	} else {
		say("skip " + dir.code + ": filebase open failed: " + fb.last_error);
	}

	// 2. Orphans on disk past their TTL (nothing in the filebase refers to them)
	var files = directory(dir.path + "*") || [];
	for (var d = 0; d < files.length; d++) {
		var path = files[d];
		if (file_isdir(path)) continue;
		var mtime = file_date(path);
		if (mtime > cutoff) continue;
		if (removePath(path)) {
			removedHere++;
			say((dryRun ? "would remove orphan " : "removed orphan ") + path + " (" + Math.floor((now - mtime) / 3600) + "h old)");
		} else {
			say("failed to remove orphan " + path);
		}
	}

	say(dir.code + ": removed " + removedHere + " (ttl " + ttl + "h" + (dryRun ? ", dry run" : "") + ")");
	totalRemoved += removedHere;
}

// 3. Abandoned staged uploads from files/upload/init that never committed
var stageDir = system.temp_dir;
if (stageDir && stageDir.slice(-1) !== "/" && stageDir.slice(-1) !== "\\") stageDir += "/";
stageDir += "future_api_uploads/";
if (file_isdir(stageDir)) {
	var staleCutoff = now - STALE_UPLOAD_HOURS * 3600;
	var parts = directory(stageDir + "*") || [];
	var staleRemoved = 0;
	for (var s = 0; s < parts.length; s++) {
		if (file_isdir(parts[s])) continue;
		if (!/\.(part|json)$/i.test(parts[s])) continue;
		if (file_date(parts[s]) > staleCutoff) continue;
		if (removePath(parts[s])) staleRemoved++;
	}
	if (staleRemoved) say((dryRun ? "would remove " : "removed ") + staleRemoved + " abandoned upload artifact(s) from " + stageDir);
}

if (totalRemoved || verbose) say("done, removed " + totalRemoved + " staging file(s)");
exit(0);

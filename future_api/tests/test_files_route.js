// Unit test for the staging/delete parts of mods/future_api/routes/files.js
// under jsexec. Uses the real MEDIA_STAGING directory (hidden from users),
// writes one small file through init/chunk/commit, checks the public URL,
// deletes it with files/delete and checks disk + filebase are clean.
//
//   /sbbs/exec/jsexec /sbbs/mods/future_api/tests/test_files_route.js

load(system.mods_dir + "future_api/routes/files.js");

var failures = 0;
function expect(cond, label) {
	print((cond ? "PASS " : "FAIL ") + label);
	if (!cond) failures++;
}

var last = null;
var ctx = {
	dlog: function (m) { },
	sendResponse: function (client, oper, location, data) {
		last = { oper: oper, location: location, data: data };
	},
	sendError: function (client, location, message, extra) {
		last = { location: location, error: String(message), data: { error: String(message) } };
	}
};
var client = {};
var route = make_files_route(ctx);
var STAGING = "media_staging";
var NAME = "unit-test-" + time() + ".mp4";

// --- matcher ---
expect(route.match({ location: "files/delete", oper: "DELETE" }), "match files/delete DELETE");
expect(route.match({ location: "files/dir/media_staging/delete", oper: "DELETE" }), "match files/dir/{code}/delete DELETE");
expect(route.match({ location: "files/delete", oper: "WRITE" }), "match files/delete WRITE");
expect(route.match({ location: "files/delete", oper: "READ" }), "match files/delete READ (for the error)");
expect(!route.match({ location: "files/nothing", oper: "DELETE" }), "no match unknown DELETE loc");

// --- READ delete refused ---
route.handle(ctx, client, { location: "files/delete", oper: "READ", data: { dirCode: STAGING, filename: "x" } });
expect(last.error && /requires oper DELETE/.test(last.error), "READ on files/delete is refused");

// --- writable listing carries the policy ---
route.handle(ctx, client, { location: "files/writable", oper: "READ" });
var staged = (last.data.dirs || []).filter(function (d) { return d.code.toLowerCase() === STAGING; })[0];
expect(!!staged, "files/writable lists media_staging");
expect(staged && staged.maxSize === 64 * 1024 * 1024, "media_staging maxSize 64 MiB");
expect(staged && staged.staging === true && staged.ttlHours === 48, "media_staging staging/ttl");
expect(staged && staged.publicUrl === "https://futureland.today/media/", "media_staging publicUrl");
var meta = (last.data.dirs || []).filter(function (d) { return d.code.toLowerCase() === "metatronstuff"; })[0];
expect(meta && meta.maxSize === 16 * 1024 * 1024 && meta.staging === false, "metatronstuff keeps 16 MiB, not staging");

// --- size caps per dir ---
route.handle(ctx, client, { location: "files/upload/init", oper: "CREATE", data: {
	dirCode: "metatronstuff", filename: "cap-" + NAME, description: "cap test", from: "unit test", size: 20 * 1024 * 1024 } });
expect(last.data.success === false && last.data.maxSize === 16 * 1024 * 1024, "20 MiB to metatronstuff refused");
route.handle(ctx, client, { location: "files/upload/init", oper: "CREATE", data: {
	dirCode: STAGING, filename: "cap-" + NAME, description: "cap test", from: "unit test", size: 40 * 1024 * 1024 } });
expect(last.data.success === true && last.data.limits.maxSize === 64 * 1024 * 1024, "40 MiB to media_staging accepted");
expect(last.data.limits.maxChunkBytes === 1024 * 1024, "chunk limit 1 MiB");
expect(last.data.url === "https://futureland.today/media/cap-" + NAME, "init reports public url");
route.handle(ctx, client, { location: "files/upload/abort", oper: "CREATE", data: { uploadId: last.data.upload.uploadId } });
expect(last.data.success === true, "abort of cap test upload");
route.handle(ctx, client, { location: "files/upload/init", oper: "CREATE", data: {
	dirCode: STAGING, filename: "cap-" + NAME, description: "cap test", from: "unit test", size: 65 * 1024 * 1024 } });
expect(last.data.success === false, "65 MiB to media_staging refused");

// --- real small upload ---
var payload = "";
for (var i = 0; i < 3000; i++) payload += String.fromCharCode(i % 256);
route.handle(ctx, client, { location: "files/upload/init", oper: "CREATE", data: {
	dirCode: STAGING, filename: NAME, description: "unit test clip", from: "unit test", size: payload.length } });
expect(last.data.success === true, "init real upload");
var uploadId = last.data.upload.uploadId;
route.handle(ctx, client, { location: "files/upload/chunk", oper: "CREATE", data: {
	uploadId: uploadId, offset: 0, contentBase64: base64_encode(payload) } });
expect(last.data.success === true && last.data.upload.complete === true, "chunk written, complete");
route.handle(ctx, client, { location: "files/upload/commit", oper: "CREATE", data: { uploadId: uploadId } });
expect(last.data.success === true, "commit");
expect(last.data.url === "https://futureland.today/media/" + NAME, "commit reports public url");

var dir = file_area.dir[STAGING];
expect(!!dir, "MEDIA_STAGING dir exists in file_area");
var onDisk = dir && file_exists(dir.path + NAME);
expect(onDisk, "file on disk after commit");
var fb = new FileBase(dir.code);
expect(fb.open(), "filebase opens");
expect(!!fb.get(NAME), "filebase has entry after commit");
fb.close();
expect((dir.settings & (1 << 12)) !== 0, "dir has DIR_NOSCAN");
expect(dir.ars === "LEVEL 100", "dir ars hides it from users");

// --- delete ---
route.handle(ctx, client, { location: "files/delete", oper: "DELETE", data: { dirCode: STAGING, filename: NAME } });
expect(last.oper === "DELETE" && last.data.success === true, "files/delete success");
expect(last.data.removedFromFilebase === true && last.data.removedFromDisk === true, "removed from filebase and disk");
expect(!file_exists(dir.path + NAME), "file gone from disk");
fb = new FileBase(dir.code);
fb.open();
expect(!fb.get(NAME), "filebase entry gone");
fb.close();

// --- delete again: not found ---
route.handle(ctx, client, { location: "files/delete", oper: "DELETE", data: { dirCode: STAGING, filename: NAME } });
expect(last.data.success === false && last.data.notFound === true, "second delete reports not found");

// --- orphan on disk (no filebase entry) is removed too ---
var orphan = dir.path + "orphan-" + NAME;
var of = new File(orphan);
of.open("w+b"); of.write("abc"); of.close();
route.handle(ctx, client, { location: "files/dir/" + STAGING + "/delete", oper: "DELETE", data: { filename: "orphan-" + NAME } });
expect(last.data.success === true && last.data.removedFromDisk === true && last.data.removedFromFilebase === false, "orphan removed via path form");
expect(!file_exists(orphan), "orphan gone");

// --- guards ---
route.handle(ctx, client, { location: "files/delete", oper: "DELETE", data: { dirCode: STAGING, filename: "../etc" } });
expect(last.data.success === false && /invalid filename/.test(last.data.error), "path traversal refused");
route.handle(ctx, client, { location: "files/delete", oper: "DELETE", data: { dirCode: "games", filename: "x.zip" } });
expect(last.data.success === false && /not whitelisted/.test(last.data.error), "non-whitelisted dir refused");

print(failures ? (failures + " FAILURE(S)") : "ALL PASS");
exit(failures ? 1 : 0);

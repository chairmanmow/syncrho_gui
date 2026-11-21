// cheesenet_hatch.js - CheeseNet (zone 3323) nodelist / info pack file echo hatcher
//
// usage: jsexec cheesenet_hatch.js nodelist [-nohatch] [-date=YYYY-MM-DD] [-dryrun]
//        jsexec cheesenet_hatch.js info [-dryrun]
//
// nodelist: stamps the published nodelist (webv4_custom/.../pack/NODELIST)
//   with the release date, day number and FTS-0005 CRC, rebuilds
//   cheesenet.zip, writes CHEESE.nnn + CHEESE.Znn and hatches the .Znn
//   into the CHEESE_NODE file echo.  Runs weekly (Friday) as timed event
//   CHSNLIST; also run by hand with -nohatch after editing node lines.
// info: rebuilds cheesenet.zip and hatches it as CHEESINF.ZIP into
//   CHEESE_INFO.  Run by hand when anything in pack/ changes.
//
// Downlinks come from /sbbs/ctrl/tickit.ini, e.g.  [CHEESE_NODE] Links=3323:1/8
//
// Not stock hatchit.js: hatchit builds the outbound path from the default
// outbound + zone (fido/outbound.cfb), but CheeseNet's domain OutboundRoot
// is fido/outbound.cheese, so BinkIT never finds hatchit's flow files.

require("sbbsdefs.js", "LOG_INFO");
load("fidocfg.js");	// FIDO, SBBSEchoCfg, TickITCfg

var PACK_DIR = "/sbbs/webv4_custom/root/cheesenet/pack/";
var INFO_ZIP = "/sbbs/webv4_custom/root/cheesenet/cheesenet.zip";
var PACK_FILES = ["AREAS.TXT", "HUB.TXT", "JOIN.TXT", "POLICY.TXT", "README.TXT",
	"CHEESE.NA", "CHEESENET.NA", "NODELIST"];
var HATCH_DIR = "/sbbs/fido/hatch.cheese/";
var KEEP_WEEKS = 4;
var ORIGIN = "3323:1/100";
var AREAS = {
	CHEESE_NODE: "CheeseNet nodelist (weekly)",
	CHEESE_INFO: "CheeseNet info pack"
};

var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
var MONTHS = ["January", "February", "March", "April", "May", "June", "July",
	"August", "September", "October", "November", "December"];

var dryrun = argv.indexOf("-dryrun") >= 0;

function die(msg)
{
	log(LOG_ERR, msg);
	writeln("ERROR: " + msg);
	exit(1);
}

function note(msg)
{
	log(LOG_INFO, msg);
	writeln(msg);
}

function read_text(path)
{
	var f = new File(path);
	if (!f.open("rb"))
		die("Unable to read " + path);
	var text = f.read();
	f.close();
	return text;
}

function write_bytes(path, text)
{
	if (dryrun) {
		note("[dryrun] would write " + path + " (" + text.length + " bytes)");
		return;
	}
	var f = new File(path);
	if (!f.open("wb"))
		die("Unable to write " + path);
	f.write(text);
	f.close();
}

function day_of_year(d)
{
	return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
		- Date.UTC(d.getFullYear(), 0, 1)) / 86400000) + 1;
}

function pad(n, width)
{
	return ("00000" + n).slice(-width);
}

// FTS-0005: line 1 carries the release date, day number and the CRC-16
// (XMODEM) of every byte after line 1's CRLF, up to but not including ^Z.
function stamp_nodelist(text, d)
{
	var lines = text.replace(/\x1a/g, "").replace(/\r/g, "").replace(/\n+$/, "").split("\n");
	var dayno = day_of_year(d);
	var shortdate = DAYS[d.getDay()].substr(0, 3) + ", " + MONTHS[d.getMonth()].substr(0, 3)
		+ " " + pad(d.getDate(), 2) + ", " + d.getFullYear();
	var iso = d.getFullYear() + "-" + pad(d.getMonth() + 1, 2) + "-" + pad(d.getDate(), 2);

	for (var i = 1; i < lines.length; i++) {
		if (/^;Day number/.test(lines[i]))
			lines[i] = ";Day number " + pad(dayno, 3) + " : " + shortdate;
		else if (/^;Released/.test(lines[i]))
			lines[i] = ";Released     : " + iso;
	}
	var body = lines.slice(1).join("\r\n") + "\r\n";
	lines[0] = ";A CheeseNet Nodelist for " + DAYS[d.getDay()] + ", " + MONTHS[d.getMonth()]
		+ " " + d.getDate() + ", " + d.getFullYear() + " -- Day number " + pad(dayno, 3)
		+ " : " + pad(crc16_calc(body), 5);
	return { text: lines[0] + "\r\n" + body + "\x1a", dayno: dayno };
}

function run(cmd)
{
	if (dryrun) {
		note("[dryrun] would run: " + cmd);
		return;
	}
	var rc = system.exec(cmd);
	if (rc != 0)
		die("Command failed (" + rc + "): " + cmd);
}

function rebuild_info_zip()
{
	run("cd " + PACK_DIR + " && rm -f " + INFO_ZIP + " && zip -q -j " + INFO_ZIP + " "
		+ PACK_FILES.join(" "));
}

function node_flavor(sbbsecho_ini, addr)
{
	var f = new File(sbbsecho_ini);
	if (!f.open("r"))
		return "f";
	var status = f.iniGetValue("node:" + addr, "Status", "Normal");
	f.close();
	switch (String(status).toLowerCase()) {
		case "hold":	return "h";
		case "crash":	return "c";
		default:	return "f";
	}
}

function lock_flow(flobase)
{
	var bsy = new File(flobase + ".bsy");
	for (var tries = 0; tries < 120; tries++) {
		if (bsy.open("wxb+"))
			return bsy;
		mswait(1000);
	}
	return null;
}

// Hatch one file to every downlink listed for the area in tickit.ini.
// The file itself stays put (shared by every link); each TIC is ^-deleted
// after sending.
function hatch(path, area, desc, replaces)
{
	var tickit = new TickITCfg();
	var sbbsecho = new SBBSEchoCfg();
	var acfg = tickit.acfg[area.toLowerCase()];
	if (!acfg || !acfg.links) {
		note("No downlinks configured for " + area + " in tickit.ini; nothing hatched");
		return 0;
	}
	var links = String(acfg.links).split(/\s*,\s*/).filter(function(l) { return l.length; });
	var fname = file_getname(path);
	var size = file_size(path);
	var crc = (dryrun && !file_exists(path)) ? "<dryrun>" : format("%08lX", crc32_calc(read_text(path)));
	var now = time();
	var hatched = 0;

	links.forEach(function(link) {
		var addr = FIDO.parse_addr(link, 3323, "cheese");
		var root = FIDO.FTNDomains.outboundMap[addr.domain];
		if (root === undefined)
			root = sbbsecho.outbound.replace(/[\\\/]+$/, "");
		var flobase = fullpath(root) + addr.flo_outbound(system.fido_addr_list[0].split(":")[0] | 0, "fidonet");
		flobase = flobase.replace(/\.$/, "");
		var outdir = flobase.replace(/[^\/]+$/, "");
		var pw = sbbsecho.get_ticpw(addr.toString()) || "";
		var flavor = node_flavor(system.ctrl_dir + "sbbsecho.ini", link);
		var ticname = tickit.get_next_tic_filename();

		var tic = [
			"Area " + area,
			"Areadesc " + AREAS[area],
			"Origin " + ORIGIN,
			"From " + ORIGIN,
			"To " + link,
			"File " + fname,
			"Replaces " + (replaces || fname),
			"Desc " + desc,
			"Size " + size,
			"Crc " + crc,
			"Created by cheesenet_hatch.js",
			"Path " + ORIGIN + " " + now + " " + new Date(now * 1000).toUTCString(),
			"Seenby " + ORIGIN,
			"Seenby " + link,
			"Pw " + pw
		].join("\r\n") + "\r\n";

		if (dryrun) {
			note("[dryrun] " + link + " -> " + outdir + ticname + " + " + flobase + "." + flavor
				+ "lo\n" + tic.replace(/^Pw .*$/m, "Pw <redacted>"));
			hatched++;
			return;
		}
		if (!file_isdir(outdir))
			mkpath(outdir);
		write_bytes(outdir + ticname, tic);
		var bsy = lock_flow(flobase);
		if (!bsy) {
			log(LOG_ERR, "Outbound busy for " + link + "; " + fname + " not hatched to it");
			file_remove(outdir + ticname);
			return;
		}
		var flo = new File(flobase + "." + flavor + "lo");
		if (flo.open("ab+")) {
			flo.writeln(path);
			flo.writeln("^" + outdir + ticname);
			flo.close();
			hatched++;
			note("Hatched " + fname + " into " + area + " for " + link + " (" + flavor + "lo)");
		} else
			log(LOG_ERR, "Unable to append " + flo.name);
		bsy.close();
		bsy.remove();
	});
	if (hatched && !dryrun)
		file_touch(system.data_dir + "binkout.now");
	return hatched;
}

function prune_hatch_dir()
{
	var cutoff = time() - KEEP_WEEKS * 7 * 86400;
	directory(HATCH_DIR + "CHEESE.*").forEach(function(p) {
		if (file_date(p) < cutoff && !dryrun)
			file_remove(p);
	});
}

function cmd_nodelist()
{
	var d = new Date();
	argv.forEach(function(a) {
		var m = a.match(/^-date=(\d{4})-(\d\d)-(\d\d)$/);
		if (m)
			d = new Date(+m[1], +m[2] - 1, +m[3]);
	});
	var stamped = stamp_nodelist(read_text(PACK_DIR + "NODELIST"), d);
	var base = HATCH_DIR + "CHEESE.";
	var raw = base + pad(stamped.dayno, 3);
	var zipped = base + "Z" + pad(stamped.dayno % 100, 2);

	write_bytes(PACK_DIR + "NODELIST", stamped.text);
	note("Stamped NODELIST: " + stamped.text.split("\r\n")[0]);
	rebuild_info_zip();
	if (argv.indexOf("-nohatch") >= 0)
		return;

	if (!dryrun && !file_isdir(HATCH_DIR))
		mkpath(HATCH_DIR);
	prune_hatch_dir();
	write_bytes(raw, stamped.text);
	run("cd " + HATCH_DIR + " && rm -f " + zipped + " && zip -q -j " + zipped + " " + raw);
	hatch(zipped, "CHEESE_NODE",
		"CheeseNet (zone 3323) nodelist, day " + pad(stamped.dayno, 3), "CHEESE.Z*");
}

function cmd_info()
{
	rebuild_info_zip();
	if (!dryrun && !file_isdir(HATCH_DIR))
		mkpath(HATCH_DIR);
	var dest = HATCH_DIR + "CHEESINF.ZIP";
	if (!dryrun && !file_copy(INFO_ZIP, dest))
		die("Unable to copy " + INFO_ZIP + " to " + dest);
	hatch(dryrun ? INFO_ZIP : dest, "CHEESE_INFO", "CheeseNet info pack (policy, areas, join form, nodelist)",
		"CHEESINF.ZIP");
}

switch (argv[0]) {
	case "nodelist":	cmd_nodelist(); break;
	case "info":		cmd_info(); break;
	default:
		writeln("usage: cheesenet_hatch.js nodelist [-nohatch] [-date=YYYY-MM-DD] [-dryrun]");
		writeln("       cheesenet_hatch.js info [-dryrun]");
		exit(1);
}

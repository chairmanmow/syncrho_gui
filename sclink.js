// sclink.js -- bring a Synchronet caller into Skull Crash over SCLink.
//
// Design: the game's Vault, "Remote BBS Door Design 2026-10". The board proves
// itself with an HMAC over a one-time challenge and gets a single-use ticket,
// then hands the caller over with Synchronet's own RLOGIN gate:
//
//   1. GET https://<host>:<auth_port>/sclink/v1/challenge?board=<TAG>
//   2. GET https://<host>:<auth_port>/sclink/v1/ticket   (X-SC-* headers)
//   3. bbs.rlogin_gate("<host>:<play_port>", <user number>, <ticket>, "ansi")
//
// INSTALL
//   - Copy this file to your mods/ directory.
//   - SCFG > External Programs > Online Programs (Doors) > add:
//       Command Line      ?sclink.js
//       Multiple Users    Yes
//       (no drop file; native and I/O settings do not apply to a JS module)
//   - Add the values the game's owner issued you to ctrl/modopts.ini:
//
//       [sclink]
//       board     = DMB
//       secret    = <the 64 hex characters issued for this board>
//       host      = game.example.org
//       auth_port = 4443
//       play_port = 4513
//       level     = tls-auth     ; tls-auth (HTTPS + plain RLOGIN) or plain
//
//   - Check this copy on your board:   jsexec sclink.js --selftest
//
// The secret is a password: keep modopts.ini private. Never use rlogin.js's
// -p / -h / -H options toward Skull Crash -- they send the caller's password.
//
// LEVEL. Synchronet's RLOGIN gate does not do TLS, so the play connection is
// plain TCP: level "tls-auth" (the challenge and ticket over HTTPS) is the
// best a stock Synchronet can do, and the default. Level "plain" is for a
// build with no TLS sockets; the game must have issued the board that floor.
//
// Written in plain ES5 for Synchronet's SpiderMonkey. The core (SHA-256, HMAC,
// the signed string, the reply line) has no Synchronet dependencies, so the
// game's test suite runs THIS file under Node against SCLink.vectors.json.

/* global Socket, SOCK_STREAM, argv, writeln, exit, load, log, LOG_ERR, LOG_WARNING, user, client, bbs */
// ^ Synchronet's JS runtime globals; under Node only the exported core is used.

'use strict';

var SCLINK_CLIENT = 'synchronet-js/1';

// One of SCLink.vectors.json: every optional field empty, sha256.
var SCLINK_VECTOR = {
    secret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    fields: {
        alg: 'sha256',
        board: 'DMB',
        user: '1234',
        challenge: '00112233445566778899aabbccddeeff',
        rows: '',
        cols: '',
        term: '',
        caller: '',
    },
    mac: 'f33b142e92a2f05c5dea0a5c8e47c1783d9c9a8a86af5172946298949d668a9d',
};

// ---------------------------------------------------------------------------
//  SHA-256 and HMAC-SHA256 over a byte string (each char 0-255)
// ---------------------------------------------------------------------------

var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
    0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
    0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
    0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
    0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
    0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
    0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2,
];

function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
}

// @returns {string} the 32-byte digest as a byte string
function sha256(bytes) {
    var h = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
        0x1f83d9ab, 0x5be0cd19,
    ];
    var bitLength = bytes.length * 8;
    var padded = bytes + String.fromCharCode(0x80);
    while (padded.length % 64 !== 56) {
        padded += String.fromCharCode(0);
    }
    // 64-bit big-endian length; inputs here are far below 2^32 bits.
    padded += String.fromCharCode(0, 0, 0, 0);
    padded += String.fromCharCode(
        (bitLength >>> 24) & 0xff,
        (bitLength >>> 16) & 0xff,
        (bitLength >>> 8) & 0xff,
        bitLength & 0xff
    );

    var w = new Array(64);
    for (var block = 0; block < padded.length; block += 64) {
        var i;
        for (i = 0; i < 16; i++) {
            var o = block + i * 4;
            w[i] =
                (padded.charCodeAt(o) << 24) |
                (padded.charCodeAt(o + 1) << 16) |
                (padded.charCodeAt(o + 2) << 8) |
                padded.charCodeAt(o + 3) |
                0;
        }
        for (i = 16; i < 64; i++) {
            var s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            var s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
        }

        var a = h[0],
            b = h[1],
            c = h[2],
            d = h[3],
            e = h[4],
            f = h[5],
            g = h[6],
            hh = h[7];
        for (i = 0; i < 64; i++) {
            var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            var ch = (e & f) ^ (~e & g);
            var t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) | 0;
            var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            var maj = (a & b) ^ (a & c) ^ (b & c);
            var t2 = (S0 + maj) | 0;
            hh = g;
            g = f;
            f = e;
            e = (d + t1) | 0;
            d = c;
            c = b;
            b = a;
            a = (t1 + t2) | 0;
        }
        h[0] = (h[0] + a) | 0;
        h[1] = (h[1] + b) | 0;
        h[2] = (h[2] + c) | 0;
        h[3] = (h[3] + d) | 0;
        h[4] = (h[4] + e) | 0;
        h[5] = (h[5] + f) | 0;
        h[6] = (h[6] + g) | 0;
        h[7] = (h[7] + hh) | 0;
    }

    var out = '';
    for (var j = 0; j < 8; j++) {
        out += String.fromCharCode(
            (h[j] >>> 24) & 0xff,
            (h[j] >>> 16) & 0xff,
            (h[j] >>> 8) & 0xff,
            h[j] & 0xff
        );
    }
    return out;
}

function toHex(bytes) {
    var hex = '';
    for (var i = 0; i < bytes.length; i++) {
        var b = bytes.charCodeAt(i).toString(16);
        hex += b.length < 2 ? '0' + b : b;
    }
    return hex;
}

// The key is the ASCII TEXT of the 64-hex secret, not the bytes it encodes.
function hmacSha256Hex(key, message) {
    if (key.length > 64) {
        key = sha256(key);
    }
    while (key.length < 64) {
        key += String.fromCharCode(0);
    }
    var inner = '';
    var outer = '';
    for (var i = 0; i < 64; i++) {
        inner += String.fromCharCode(key.charCodeAt(i) ^ 0x36);
        outer += String.fromCharCode(key.charCodeAt(i) ^ 0x5c);
    }
    return toHex(sha256(outer + sha256(inner + message)));
}

// ---------------------------------------------------------------------------
//  SCLink
// ---------------------------------------------------------------------------

var SIGNED = ['alg', 'board', 'user', 'challenge', 'rows', 'cols', 'term', 'caller'];

// The lines, in order, joined with "\n", ending in END: never a trailing newline.
function signedString(fields) {
    var parts = ['SCLINK1'];
    for (var i = 0; i < SIGNED.length; i++) {
        var v = fields[SIGNED[i]];
        parts.push(v === undefined || v === null ? '' : String(v));
    }
    parts.push('END');
    return parts.join('\n');
}

function sclinkMac(secret, fields) {
    return hmacSha256Hex(String(secret), signedString(fields));
}

function selfTest() {
    return sclinkMac(SCLINK_VECTOR.secret, SCLINK_VECTOR.fields) === SCLINK_VECTOR.mac;
}

// What the caller may be shown: printable ASCII, at most 60 characters.
function sanitise(text) {
    return String(text === undefined || text === null ? '' : text)
        .replace(/[^\x20-\x7E]/g, '')
        .substr(0, 60);
}

// "OK <value>" or "ERR <code> <text>" -> { ok, value } or { ok: false, text }.
function parseReply(body) {
    var line = String(body || '').split(/\r?\n/)[0];
    if (line.indexOf('OK ') === 0) {
        return { ok: true, value: line.substr(3).replace(/\s+$/, '') };
    }
    var m = /^ERR \S+ (.*)$/.exec(line);
    return {
        ok: false,
        text: sanitise(m ? m[1] : 'Skull Crash refused the connection.'),
    };
}

// An optional field that does not fit its syntax is sent empty.
function optional(value, pattern) {
    var text = String(value === undefined || value === null ? '' : value);
    return pattern.test(text) ? text : '';
}

function dimension(n) {
    n = Number(n);
    return n >= 10 && n <= 255 && Math.floor(n) === n ? String(n) : '';
}

function ticketFields(opts, caller, challenge) {
    var fields = {
        alg: 'sha256',
        board: String(opts.board),
        user: String(caller.number),
        challenge: challenge,
        rows: dimension(caller.rows),
        cols: dimension(caller.cols),
        term: optional(String(caller.term || '').toLowerCase(), /^[a-z0-9-]{1,16}$/),
        // The caller's address only ever travels encrypted.
        caller:
            opts.level === 'plain' ? '' : optional(caller.ip, /^[0-9a-fA-F:.]{2,45}$/),
    };
    return fields;
}

function ticketHeaders(opts, fields) {
    var headers = [
        ['X-SC-Board', fields.board],
        ['X-SC-User', fields.user],
        ['X-SC-Challenge', fields.challenge],
        ['X-SC-Alg', fields.alg],
        ['X-SC-Mac', sclinkMac(opts.secret, fields)],
        ['X-SC-Client', SCLINK_CLIENT],
    ];
    if (fields.rows) headers.push(['X-SC-Rows', fields.rows]);
    if (fields.cols) headers.push(['X-SC-Cols', fields.cols]);
    if (fields.term) headers.push(['X-SC-Term', fields.term]);
    if (fields.caller) headers.push(['X-SC-Caller', fields.caller]);
    return headers;
}

// The [sclink] options, checked. @returns {string|null} what is wrong
function configProblem(opts) {
    if (!/^[A-Z0-9]{2,6}$/.test(String(opts.board)))
        return 'board must be 2-6 of A-Z / 0-9';
    if (!/^[0-9a-f]{64}$/.test(String(opts.secret)))
        return 'secret must be the 64 hex characters issued';
    if (!opts.host) return 'host is required';
    if (!(Number(opts.auth_port) > 0) || !(Number(opts.play_port) > 0)) {
        return 'auth_port and play_port are required';
    }
    if (opts.level !== 'tls-auth' && opts.level !== 'plain') {
        return "level must be tls-auth or plain (Synchronet's RLOGIN gate has no TLS)";
    }
    return null;
}

// ---------------------------------------------------------------------------
//  Synchronet
// ---------------------------------------------------------------------------

// One HTTP/1.0 GET over our own Socket, so TLS can check the host NAME as well
// as the chain (http.js leaves tls_nameverify off). @returns {string} body
function httpGet(opts, path, headers) {
    var secure = opts.level !== 'plain';
    var timeout = Number(opts.timeout) || 10;
    var sock = new Socket(SOCK_STREAM, 'sclink');
    try {
        if (!sock.connect(opts.host, Number(opts.auth_port), timeout)) {
            throw new Error('cannot reach ' + opts.host + ':' + opts.auth_port);
        }
        if (secure) {
            sock.tls_nameverify = opts.verify !== false && opts.verify !== 'false';
            sock.ssl_session = true;
        }
        var request = 'GET ' + path + ' HTTP/1.0\r\nHost: ' + opts.host + '\r\n';
        for (var i = 0; i < headers.length; i++) {
            request += headers[i][0] + ': ' + headers[i][1] + '\r\n';
        }
        sock.send(request + 'Connection: close\r\n\r\n');

        var status = sock.recvline(256, timeout);
        if (!status) throw new Error('no reply from ' + opts.host);
        var length = 0;
        var line;
        while ((line = sock.recvline(1024, timeout)) !== null && line !== '') {
            var m = /^content-length:\s*(\d+)/i.exec(line);
            if (m) length = Math.min(Number(m[1]), 1024);
        }
        var body = '';
        while (body.length < length) {
            var chunk = sock.recv(length - body.length, timeout);
            if (!chunk) break;
            body += chunk;
        }
        return body;
    } finally {
        sock.close();
    }
}

function refuse(text) {
    // Ctrl-A n: Synchronet's "normal attribute" code.
    console.print('\r\n\x01n' + sanitise(text) + '\r\n');
    console.pause();
}

function main() {
    if (typeof argv !== 'undefined' && argv[0] === '--selftest') {
        var ok = selfTest();
        writeln('sclink.js self-test: ' + (ok ? 'PASS' : 'FAIL'));
        exit(ok ? 0 : 1);
    }

    var opts = load({}, 'modopts.js', 'sclink') || {};
    opts.level = opts.level || 'tls-auth';
    var problem = configProblem(opts);
    if (problem) {
        log(LOG_ERR, 'sclink.js: ' + problem + ' (ctrl/modopts.ini [sclink])');
        return refuse('Skull Crash is not set up on this board yet. Tell your sysop.');
    }
    if (!selfTest()) {
        log(LOG_ERR, 'sclink.js: the built-in MAC self-test failed');
        return refuse('Skull Crash is not set up on this board yet. Tell your sysop.');
    }

    var caller = {
        number: user.number,
        rows: console.screen_rows,
        cols: console.screen_columns,
        term: console.terminal,
        ip: client.ip_address,
    };

    try {
        var challenge = parseReply(
            httpGet(opts, '/sclink/v1/challenge?board=' + opts.board, [])
        );
        if (!challenge.ok) return refuse(challenge.text);

        var fields = ticketFields(opts, caller, challenge.value);
        var ticket = parseReply(
            httpGet(opts, '/sclink/v1/ticket', ticketHeaders(opts, fields))
        );
        if (!ticket.ok) return refuse(ticket.text);
        if (!/^[0-9a-f]{32}$/.test(ticket.value))
            return refuse('Connection error. Tell your sysop.');

        bbs.rlogin_gate(
            opts.host + ':' + opts.play_port,
            String(user.number),
            ticket.value,
            'ansi'
        );
    } catch (err) {
        log(LOG_WARNING, 'sclink.js: ' + err);
        refuse('Skull Crash is unreachable right now.');
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        SCLINK_VECTOR: SCLINK_VECTOR,
        sha256: sha256,
        toHex: toHex,
        hmacSha256Hex: hmacSha256Hex,
        signedString: signedString,
        sclinkMac: sclinkMac,
        selfTest: selfTest,
        sanitise: sanitise,
        parseReply: parseReply,
        ticketFields: ticketFields,
        ticketHeaders: ticketHeaders,
        configProblem: configProblem,
    };
} else {
    main();
}

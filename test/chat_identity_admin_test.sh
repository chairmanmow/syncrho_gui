#!/bin/bash
# Drives mods/chat_identity_admin.js against a scratch registry.
set -u
W=/sbbs/temp/chat_identity_admin
rm -rf "$W"; mkdir -p "$W"
R="$W/registry.json"
T=$(date +%s000)
cat > "$R" <<EOF
{"version":1,"claims":[
  {"name":"Hm Derdoc","host":"Veleno BBS","ip":"1.2.3.4","cls":"public","reason":"held by an account on this BBS","first":$T,"last":$T,"count":3},
  {"name":"Mindsurfer","host":"Funtopia BBS","ip":"9.9.9.9","cls":"public","reason":"Funtopia BBS now connects from 9.9.9.9","first":$T,"last":$T,"count":1}
],"names":{
  "hm derdoc":{"name":"Hm Derdoc","local":true,"usernum":1,"sources":[{"kind":"local"}],"first":$T,"last":$T},
  "mindsurfer":{"name":"Mindsurfer","local":false,"sources":[{"kind":"bbs","host":"Funtopia BBS","ips":["46.142.12.248"],"first":$T,"last":$T,"status":"held"}],"first":$T,"last":$T}
}}
EOF
pass=0; fail=0
ok() { if [ "$1" -eq 0 ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL: $2"; fi; }
run() { (cd /sbbs/exec && ./jsexec -c /sbbs/ctrl /sbbs/mods/chat_identity_admin.js -f "$R" "$@" 2>&1 | grep -v -E '^(JSexec|Compiling|$)'); }
has() { python3 -I -c "
import json,sys; r=json.load(open('$R')); sys.exit(0 if eval(sys.argv[1]) else 1)" "$1"; }

out=$(run list); echo "$out" | grep -q '2 names, 2 open claims'; ok $? "list: counts"
echo "$out" | grep -q 'Funtopia BBS  \[46.142.12.248\]  held'; ok $? "list: source line"
out=$(run claims); echo "$out" | grep -q 'Hm Derdoc  from Veleno BBS \[1.2.3.4\]'; ok $? "claims: lists sightings"
out=$(run addip Mindsurfer "Funtopia BBS" 9.9.9.9); has "'9.9.9.9' in r['names']['mindsurfer']['sources'][0]['ips']"; ok $? "addip: address added"
has "not [c for c in r['claims'] if c['name']=='Mindsurfer']"; ok $? "addip: its claim resolved"
out=$(run separate "Hm Derdoc" "Veleno BBS" 1.2.3.4); has "[s for s in r['names']['hm derdoc']['sources'] if s.get('host')=='Veleno BBS' and s['status']=='separate' and '1.2.3.4' in s['ips']]"; ok $? "separate: source marked, address kept"
has "not r['claims']"; ok $? "separate: claim resolved"
out=$(run hold "krueger" "Veleno BBS" 5.5.5.5); has "r['names']['krueger']['sources'][0]['status']=='held' and r['names']['krueger']['sources'][0]['ips']==['5.5.5.5']"; ok $? "hold: new entry created as holder"
out=$(run hold "Hm Derdoc" "Veleno BBS"); has "[s for s in r['names']['hm derdoc']['sources'] if s.get('host')=='Veleno BBS' and s['status']=='held']"; ok $? "hold: flips separate to held"
out=$(run drop "Hm Derdoc" "veleno bbs"); has "not [s for s in r['names']['hm derdoc']['sources'] if s.get('host')=='Veleno BBS']"; ok $? "drop: host compare case-insensitive"
has "r['names']['hm derdoc']['local']"; ok $? "drop: local source untouched"
out=$(run release krueger); has "'krueger' not in r['names']"; ok $? "release: entry gone"
out=$(run addip Nobody "X BBS" 1.1.1.1); echo "$out" | grep -q 'no source'; ok $? "addip: unknown source refused"
out=$(run bogus); echo "$out" | grep -q 'unknown command'; ok $? "unknown command refused"
has "'tmp' not in ' '.join(__import__('os').listdir('$W'))"; ok $? "no temp file left behind"
echo "chat_identity_admin: $pass passed, $fail failed"
[ "$fail" -eq 0 ]

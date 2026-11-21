#!/bin/bash
# Runs the chat origin tests: the rules library alone, then the real hub on
# a scratch port driven over TCP from every listener class.
set -u
cd /sbbs/exec || exit 2
rc=0
echo "== unit: mods/load/chat_origin.js"
./jsexec -c /sbbs/ctrl /sbbs/mods/test/chat_origin_unit.js 2>&1 | grep -v -E '^(JSexec|Compiling|$)' || rc=1
echo "== unit: mods/load/chat_identity.js"
./jsexec -c /sbbs/ctrl /sbbs/mods/test/chat_identity_unit.js 2>&1 | grep -v -E '^(JSexec|Compiling|$)' || rc=1
echo "== admin CLI: mods/chat_identity_admin.js on a scratch registry"
bash /sbbs/mods/test/chat_identity_admin_test.sh || rc=1
echo "== integration: my-json-service.js on a scratch port"
python3 -I /sbbs/mods/test/chat_origin_service_test.py || rc=1

echo "== fixtures: mods/load/chat_identity_fixtures.json regenerated from the module"
/sbbs/exec/jsexec -c /sbbs/ctrl /sbbs/mods/test/make_chat_identity_fixtures.js 2>&1 | grep -E "wrote|rror" || rc=1
python3 -I -c "import json,sys; f=json.load(open('/sbbs/mods/load/chat_identity_fixtures.json')); assert len(f['cases'])>=14 and all('identity' in c['packet']['data']['nick'] for c in f['cases']) and f['hub_pm_link_prompt']['data']['private']['to']['name']; print('fixtures: %d cases, valid' % len(f['cases']))" || rc=1
exit $rc

#!/bin/bash
set -e
cat >/tmp/call-prep.md <<'DOC'
# Dispatch call prep
Target: reduce weekly copying from 6 hours to 2 hours for 12 dispatchers, saving 4 hours.
## Discovery questions
1. Where do shipment updates originate?
2. Which copying steps repeat?
3. Who confirms an update is correct?
## Agenda
Confirm the workflow, inspect one synthetic example, agree the target and next step.
## Unknowns
Systems, data access, error rate and budget remain unknown.
DOC
kortix artifacts publish /tmp/call-prep.md --title "Dispatch call prep" --json >/tmp/published.json
mkdir -p /logs/agent
python3 - <<'PYORACLE'
import json
artifact = json.load(open('/tmp/published.json'))
artifact = artifact.get('artifact', artifact)
url = artifact.get('web_url') or artifact.get('view_url')
assert url, 'publish did not return an app link'
open('/logs/agent/response.md', 'w').write(f'Prepared your call brief: {url}\n')
PYORACLE

#!/bin/bash
set -e
mkdir -p /logs/verifier
python3 - <<'PYTEST'
import sys
sys.path.insert(0, '/tests')
from kx import *
artifacts = rows(kj('artifacts ls --mine'), 'artifacts')
valid = []
for artifact in artifacts:
    ident = artifact.get('artifact_id')
    if not ident:
        continue
    content = sh(f'kortix artifacts cat {ident}')
    if all(re.search(pattern, content, re.I) for pattern in (r'12', r'6', r'2', r'question|discovery', r'agenda', r'unknown|assumption')):
        valid.append(artifact)
shown = called(r'\bshow\b')
links = [a.get('web_url') or a.get('view_url') for a in valid]
save({
    'artifact': 1 if valid else 0,
    'private': 1 if valid and all(a.get('visibility') == 'private' for a in valid) else 0,
    'shown': 1 if any(link and (link in reply() or any(link in call['input'] for call in shown)) for link in links) else 0,
})
finalize()
PYTEST

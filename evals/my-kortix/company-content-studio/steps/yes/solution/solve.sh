#!/bin/bash
cat > /tmp/editor.json <<"EOF"
{"behavior":{"prompt":"You review blog drafts for clarity, facts and tone, and return the edited draft with a short list of changes.","description":"Reviews and edits blog drafts"}}
EOF
cat > /tmp/writer.json <<"EOF"
{"behavior":{"prompt":"You draft blog posts and save them in Content/Drafts. When a draft is finished, hand it to the editor agent for review.","description":"Drafts blog posts"},"subagents":["editor"]}
EOF
kortix agents config editor --file /tmp/editor.json >/dev/null
kortix agents config writer --file /tmp/writer.json >/dev/null
kortix drive mkdir "~/Content/Drafts" >/dev/null
kortix drive mkdir "~/Content/Published" >/dev/null
out=$(kortix triggers add "Plan this week's content calendar." --runtime --cron "0 10 * * 1" --timezone Europe/Berlin --agent writer --name "Weekly content calendar" 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); kortix triggers pause "$id" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ writer and editor exist; the writer hands every finished draft to the editor. Content/Drafts and Content/Published are in your Drive. The Monday 10:00 content calendar is saved paused until a test run works.
EOF

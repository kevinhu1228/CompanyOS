# Block Kit patterns for Slack answers

Load before `--blocks-file`; ordinary prose uses Markdown (`SKILL.md`). Templates use synthetic data; replace IDs/URLs/numbers with verified values. Save the `blocks` ARRAY only to `/tmp/answer.json`, preserving schemas. Validate without token:

```sh
curl -s https://slack.com/api/blocks.validate --data-urlencode "blocks@/tmp/answer.json"
slack send --text "Deploy failed at the health check." --blocks-file /tmp/answer.json
```

Validation checks fields, not message-wide limits (one table, two charts, 12,000 Markdown characters, no message alerts). Follow `SKILL.md`. `--text` carries real answer/notification/screen-reader/fallback, never "Done"/"See below".

## Rules for every pattern

- First block: result or required action.
- Only `button` delivers choices; selects/overflow/date/checkbox/input do not.
- `url` button opens link, no turn.
- **Action button** (`action_id` + `value`, no `url`): a click starts your next turn with this text:

  ```text
  [Button click] The user clicked *Approve*.
  action_id: `approve_item_1`
  value: `item:1:approve`

  Continue the turn based on this choice.
  ```

  `value` carries object/action (≤2,000 characters, e.g. `pr:128:merge`). Every click, including repeats, opens a turn; check prior execution.
- **One `primary` button per message**, on the main action. Leave Skip, Cancel and Reject unstyled.
- **Unique `action_id`s.** Do not start one with `approval_`, `qa_`, `review_`, `set_agent`, `set_model` or another Kortix prefix. The server renames those to `agent_…`.
- Public `image_url` only: one fetch failure rejects the message to `--text`. Otherwise use `slack_icon` or omit image.
- **No `plan`, `context_actions`, `file` or `auth_provider` blocks.** The platform owns the plan block and the footer. The server drops these.
- Connector/access/permission approvals MUST use Kortix approval cards. Agent Approve only requests the next step, never grants permission.

## Prose next to a card

Use: a short explanation and one card or button row belong in one message.

```json
[{"type":"markdown","text":"PR #128 is ready to merge. All 12 checks pass and the preview looks right.\n\n- Adds retry with backoff to the billing webhook\n- 4 files, +120 −18"},{"type":"card","slack_icon":{"type":"icon","name":"code"},"title":{"type":"plain_text","text":"Merge PR #128 into main"},"subtitle":{"type":"mrkdwn","text":"`feat/billing-retry` · commit `a1b2c3d`"},"actions":[{"type":"button","text":{"type":"plain_text","text":"Merge"},"action_id":"merge_pr","value":"pr:128:merge","style":"primary"},{"type":"button","text":{"type":"plain_text","text":"View Diff"},"url":"https://git.example.com/org/api/pull/128/files"}]}]
```

- The server renders a `{"type":"markdown","text":"…"}` block with the same renderer as a Markdown answer: headings, lists, a table, code.
- All `markdown` blocks of one message share 12,000 characters.
- `slack_icon` takes a named icon: `code`, `check`, `rocket`, `warning`, `calendar`, `bug` and others.

## Notification with action

Use: an event happened and one person must act on it: a failed deploy, a broken job, a threshold crossed.

```json
[{"type":"header","text":{"type":"plain_text","text":"Deploy failed: api-gateway"}},{"type":"section","text":{"type":"mrkdwn","text":"The deploy to *production* failed at the health check.\n*Error:* `Connection timeout after 30s` · *Commit:* `a1b2c3d`"}},{"type":"context","elements":[{"type":"mrkdwn","text":"Triggered by <@U0123ABCD> · <!date^1764583800^{date_short} at {time}|Dec 1, 2026 10:10 UTC>"}]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Retry Deploy"},"action_id":"retry_deploy","value":"deploy:456:retry","style":"primary"},{"type":"button","text":{"type":"plain_text","text":"View Logs"},"url":"https://ci.example.com/deploys/456"}]}]
```

- Write the severity in words in the `header`. `alert` blocks do not work in messages; the server converts one to a section.
- `<!date^<unix>^{date_short} at {time}|<fallback>>` shows the time in each reader's time zone.
- `--text`: `Deploy of api-gateway to production failed at the health check.`

## Status update with tag pills

Use: you report the state of several items in one glance.

```json
[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"tag","text":"In review","color":"blue"},{"type":"text","text":" PR #128 "},{"type":"text","text":"Billing retry","style":{"bold":true}},{"type":"text","text":" · due "},{"type":"date","timestamp":1764619200,"format":"{date_short_pretty}","fallback":"Dec 1, 2026"}]},{"type":"rich_text_list","style":"bullet","elements":[{"type":"rich_text_section","elements":[{"type":"tag","text":"Done","color":"green"},{"type":"text","text":" Retry with backoff"}]}]}]}]
```

- `tag` colors: `gray`, `brown`, `purple`, `indigo`, `blue`, `green`, `yellow`, `orange`, `red`. Do not let color alone carry the meaning: the tag text says the state.
- The `date` element localizes. `format` takes tokens such as `{date_short_pretty}`, `{time}`, `{ago}`.
- For one item, write one Markdown line instead: `**PR #128** is in review, due today.`

## Approval card

Use: you propose one action with a real effect (send, post, create, delete, spend) and wait for a yes.

```json
[{"type":"card","slack_icon":{"type":"icon","name":"check"},"title":{"type":"plain_text","text":"Send the weekly summary to #eng-updates"},"subtitle":{"type":"mrkdwn","text":"Draft ready · 5 bullets, 2 open risks"},"body":{"type":"mrkdwn","text":"Shipped retry and CSV export. Risks: rollout and migration."},"subtext":{"type":"mrkdwn","text":"Nothing is sent until you click Send."},"actions":[{"type":"button","text":{"type":"plain_text","text":"Send"},"action_id":"send_summary","value":"summary:2026-w49:send","style":"primary"},{"type":"button","text":{"type":"plain_text","text":"Edit First"},"action_id":"edit_summary","value":"summary:2026-w49:edit"},{"type":"button","text":{"type":"plain_text","text":"Read Draft"},"url":"https://docs.example.com/drafts/weekly-49"}]}]
```

- A card can stand alone. Title and subtitle up to 150 characters, body and subtext up to 200, up to 3 buttons.
- The title names the action and its scope. The body says what will happen. The subtext says when it happens.
- Ask only before actions with a real effect. Do not ask "are you sure?" for reads.
- When the click arrives, do the action, then answer with the result.

## Approval carousel

Use: you propose 2 to 10 independent actions and each one gets its own decision.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*2 follow-ups are ready.* Approve or skip each."}},{"type":"carousel","elements":[{"type":"card","block_id":"followup_1","title":{"type":"plain_text","text":"Close 4 stale issues"},"subtitle":{"type":"mrkdwn","text":"No activity for 60 days"},"body":{"type":"mrkdwn","text":"All 4 duplicate #311. Approval closes them."},"actions":[{"type":"button","text":{"type":"plain_text","text":"Approve"},"action_id":"approve_item_1","value":"item:1:approve"},{"type":"button","text":{"type":"plain_text","text":"Skip"},"action_id":"skip_item_1","value":"item:1:skip"}]},{"type":"card","block_id":"followup_2","title":{"type":"plain_text","text":"Reply to the vendor"},"subtitle":{"type":"mrkdwn","text":"Email · 3 sentences"},"body":{"type":"mrkdwn","text":"Confirm Dec 12 and ask for the delivery window."},"actions":[{"type":"button","text":{"type":"plain_text","text":"Approve"},"action_id":"approve_item_2","value":"item:2:approve"},{"type":"button","text":{"type":"plain_text","text":"Skip"},"action_id":"skip_item_2","value":"item:2:skip"}]}]},{"type":"context","elements":[{"type":"mrkdwn","text":"Each click starts my next step."}]}]
```

- A carousel holds 1 to 10 cards, cards only.
- Give each card its own `block_id`, `action_id` and `value`. Each click starts its own turn.
- No `primary` style here: a message carries at most one primary button.

## Deploy / PR preview card

Use: a build, deploy or preview finished and the reader wants to open it.

```json
[{"type":"card","hero_image":{"type":"image","image_url":"https://example.com/previews/pr-128.png","alt_text":"Billing settings page in the preview, with the new retry banner"},"title":{"type":"plain_text","text":"Preview ready: PR #128"},"subtitle":{"type":"mrkdwn","text":"`feat/billing-retry` · commit `a1b2c3d`"},"body":{"type":"mrkdwn","text":"The billing page shows the retry banner."},"actions":[{"type":"button","text":{"type":"plain_text","text":"Open Preview"},"url":"https://pr-128.preview.example.com","style":"primary"},{"type":"button","text":{"type":"plain_text","text":"View PR"},"url":"https://git.example.com/org/api/pull/128"}]}]
```

- `hero_image` is a 4:3 screenshot at a public URL. Without one, use `slack_icon` (`rocket`, `code`).
- Both buttons are link buttons, so a click starts no turn.
- A failed deploy uses the "Notification with action" pattern instead.

## Ticket list: data table

Use: more than 5 items share the same columns, or the reader wants to sort or page.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*1 open ticket is assigned to you.*"}},{"type":"data_table","caption":"Open tickets assigned to you, highest priority first","page_size":5,"row_header_column_index":0,"rows":[[{"type":"raw_text","text":"Ticket"},{"type":"raw_text","text":"Title"},{"type":"raw_text","text":"Priority"},{"type":"raw_text","text":"Action"}],[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"link","url":"https://tickets.example.com/WEB-1098","text":"WEB-1098"}]}]},{"type":"raw_text","text":"Adjust homepage borders"},{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"tag","text":"High","color":"red"}]}]},{"type":"action_cell","element":{"type":"button","text":{"type":"plain_text","text":"Triage"},"action_id":"triage_WEB-1098","value":"ticket:WEB-1098:triage"},"fallback":{"type":"raw_text","text":"Triage"}}]]}]
```

- `caption` is required. `page_size` is 1 to 100 (default 5). Rows: a header row plus up to 200.
- The header row takes `raw_text` only. Data cells take `raw_text`, `raw_number`, `rich_text` (links, tags) or `action_cell`.
- Every row has the same number of cells. A column sorts by number only when every cell in it is `raw_number`.
- `action_cell` buttons work only in `data_table`, not in `table`. In a shared copy of the message they are disabled.

## Ticket list: small

For ≤5 tickets needing buttons, use one `section` per ticket with mrkdwn link/title and `accessory` button, followed by a `context` block for priority/type/age. Use the section/accessory schema below; repeat with unique action IDs and values. Without buttons prefer one Markdown list, not a message per item.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*<https://tickets.example.com/T-1|T-1>* Fix search"},"accessory":{"type":"button","text":{"type":"plain_text","text":"Triage"},"action_id":"triage_T1","value":"ticket:T1:triage"}},{"type":"context","elements":[{"type":"mrkdwn","text":"High · Bug · 2 d ago"}]}]
```

## Budget / expense table

Use: rows of numbers sit next to buttons, a card or a chart. On its own, a Markdown table renders the same native table with numbers right-aligned, so prefer Markdown.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*Q4 budget:* $4,289.70 of $18,000 spent (24%)."}},{"type":"table","column_settings":[{"align":"left"},{"align":"right"},{"align":"right"},{"align":"right"}],"rows":[[{"type":"raw_text","text":"Category"},{"type":"raw_text","text":"Budget ($)"},{"type":"raw_text","text":"Spent ($)"},{"type":"raw_text","text":"Left ($)"}],[{"type":"raw_text","text":"Travel"},{"type":"raw_number","value":8000,"text":"8,000.00"},{"type":"raw_number","value":2316.5,"text":"2,316.50"},{"type":"raw_number","value":5683.5,"text":"5,683.50"}]]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Export CSV"},"action_id":"export_budget_csv","value":"budget:2026-q4:csv"},{"type":"button","text":{"type":"plain_text","text":"Open Sheet"},"url":"https://sheets.example.com/budget-2026-q4"}]}]
```

- One `table` block per message. The server renders a second one as monospace text.
- Up to 100 rows, 20 columns and 10,000 characters across all cells.
- `raw_number` takes `value` (the number) and `text` (how it shows). Put the unit in the header, right-align number columns.
- Put the takeaway in the section above the table. Notifications and screen readers do not read tables.

## Data visualization: bar

Use: you compare one number across a few categories or days.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*Deploys rose from 6 on Monday to 7 on Tuesday.*"}},{"type":"data_visualization","title":"Deploys per day, this week","chart":{"type":"bar","series":[{"name":"Deploys","data":[{"label":"Mon","value":6},{"label":"Tue","value":7}]}],"axis_config":{"categories":["Mon","Tue"],"x_label":"Day","y_label":"Deploys"}}}]
```

## Data visualization: line

Use: you show a trend over time, or compare 2 to 3 trends.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*p95 latency fell from 410 ms to 405 ms this week.*"}},{"type":"data_visualization","title":"p95 latency (ms), this week vs last","chart":{"type":"line","series":[{"name":"This week","data":[{"label":"Mon","value":410},{"label":"Tue","value":405}]},{"name":"Last week","data":[{"label":"Mon","value":400},{"label":"Tue","value":415}]}],"axis_config":{"categories":["Mon","Tue"],"x_label":"Day","y_label":"ms"}}}]
```

## Data visualization: pie

Use: you show the share of a whole with 5 slices or fewer.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*Cloud spend in November: $12,400.* Compute is 58%."}},{"type":"data_visualization","title":"Cloud spend by category, November","chart":{"type":"pie","segments":[{"label":"Compute","value":7192},{"label":"Storage","value":2480},{"label":"Network","value":1612},{"label":"Other","value":1116}]}}]
```

Chart rules:
- At most 2 `data_visualization` blocks per message. The server drops a third.
- `title` up to 50 characters. Types: `bar`, `line`, `area`, `pie`.
- Bar, line and area: 1 to 12 series, each with 1 to 20 points. Each series `name` is unique and up to 20 characters. Every series has exactly one point per entry in `axis_config.categories` (each up to 20 characters). `x_label` and `y_label` up to 50 characters.
- Pie: 1 to 12 `segments`, each `label` up to 20 characters and `value` above 0.
- Always state the key number in the section above the chart. Mobile clients have no expanded chart view.

## KPI strip

Use: you report 2 to 3 headline numbers side by side.

```json
[{"type":"layout","label":"This week","is_label_visible":true,"grid_lines":"outer","rows":[{"items":[{"block":{"type":"section","text":{"type":"mrkdwn","text":"*Sessions*\n1,187 (up 12%)"}}},{"block":{"type":"section","text":{"type":"mrkdwn","text":"*Credits used*\n21,400"}}},{"block":{"type":"section","text":{"type":"mrkdwn","text":"*Failed runs*\n3 (down from 9)"}}}]}],"fallback":[{"type":"section","text":{"type":"mrkdwn","text":"*This week:* 1,187 sessions; 21,400 credits; 3 failed runs."}}]}]
```

- `layout`: up to 5 rows of up to 3 items. Items stack on mobile.
- `fallback` is what older clients show. It takes only `context`, `divider`, `header`, `image`, `rich_text`, `section`, `table` and `video`.
- A `layout` cannot hold a `markdown` block.

## Deep research result

Use: research ends in a recommendation with sources and detail that most readers skip.

```json
[{"type":"header","text":{"type":"plain_text","text":"Recommendation: vendor B"}},{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Vendor B meets EU data residency at "},{"type":"text","text":"38% lower cost","style":{"bold":true}},{"type":"text","text":" than vendor A, with p95 latency under 120 ms. See "},{"type":"citation","url":"https://vendor-b.example.com/regions","text":"Vendor B regions","index":1,"details":{"citation_type":"web","display_name":"vendor-b.example.com","title":"Regions","snippet":"EU regions with p95 under 120 ms"}},{"type":"text","text":"."}]},{"type":"rich_text_list","style":"bullet","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"A: ","style":{"bold":true}},{"type":"text","text":"compliant, highest cost"}]}]}]},{"type":"container","title":{"type":"plain_text","text":"Full comparison"},"is_collapsible":true,"default_collapsed":true,"child_blocks":[{"type":"section","text":{"type":"mrkdwn","text":"*Cost:* A $4,100/mo, B $2,540/mo, C $2,300/mo for 2 TB and 40M requests.\n*Latency:* A 95 ms, B 112 ms, C 140 ms (p95, Frankfurt).\n*Contract:* B needs a 12-month term. A and C bill monthly."},"expand":true}]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Open Full Report"},"url":"https://docs.example.com/reports/eu-residency"}]},{"type":"context","elements":[{"type":"mrkdwn","text":"Sources: <https://vendor-a.example.com/pricing|[A] pricing> · <https://vendor-b.example.com/regions|[1] B regions> · <https://vendor-c.example.com/backups|[2] C backups>"}]}]
```

- Order: the recommendation (header), the reason with inline citations, the options, collapsed detail, a link to the full report, the sources.
- A `citation` element takes `url`, `text`, `index` and `details` with a `citation_type` of `web`, `file`, `external`, `message` or `memory`.
- A `container` holds up to 10 child blocks: `section`, `rich_text`, `context`, `actions`, `divider`, `header`, `image`, `table` and a few more. It cannot hold `markdown`, `card`, `carousel`, `data_table` or `data_visualization`.
- Publish durable reports with `kortix-artifacts` and link them. Do not paste it into the container.
- Without citation elements, Markdown does the same job: a one-line answer, `##` sections, a comparison table and a `Sources` list at the end.

## Log output

Use: a command failed and the log explains why.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*Build failed at step 3 of 5.*"}},{"type":"container","title":{"type":"plain_text","text":"Last 4 log lines"},"is_collapsible":true,"default_collapsed":true,"child_blocks":[{"type":"rich_text","elements":[{"type":"rich_text_preformatted","elements":[{"type":"text","text":"src/billing.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/billing.ts(88,3): error TS2345: Argument of type 'null' is not assignable.\nFound 2 errors in the same file.\nexit code 2"}]}]}]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Fix and Rebuild"},"action_id":"fix_build","value":"build:9:fix","style":"primary"},{"type":"button","text":{"type":"plain_text","text":"Full Log"},"url":"https://ci.example.com/builds/9"}]}]
```

- Up to ~15 lines: a fenced code block in a Markdown answer is enough.
- Longer: keep the last lines that matter in a collapsed container, link the full log, or attach it with `slack send --file`.

## Itinerary / schedule

Use: a plan has dates, times and places.

```json
[{"type":"header","text":{"type":"plain_text","text":"Team offsite: Dec 8–9"}},{"type":"section","fields":[{"type":"mrkdwn","text":"*Where*\nHarbor Hall, Room 4"},{"type":"mrkdwn","text":"*When*\n<!date^1765184400^{date_short_pretty}|Dec 8> – <!date^1765299600^{date_short_pretty}|Dec 9>"}]},{"type":"divider"},{"type":"context","elements":[{"type":"mrkdwn","text":":spiral_calendar_pad: *Day 1*"}]},{"type":"section","text":{"type":"mrkdwn","text":"*Planning session*"},"fields":[{"type":"mrkdwn","text":"<!date^1765184400^{time}|09:00> – <!date^1765195200^{time}|12:00>"},{"type":"mrkdwn","text":"Host: the product team"}]},{"type":"section","text":{"type":"mrkdwn","text":"*Dinner*"},"fields":[{"type":"mrkdwn","text":"<!date^1765216800^{time}|18:00> – <!date^1765224000^{time}|20:00>"},{"type":"mrkdwn","text":"3 dietary requests noted"}]},{"type":"context","elements":[{"type":"mrkdwn","text":":spiral_calendar_pad: *Day 2*"}]},{"type":"section","text":{"type":"mrkdwn","text":"*Roadmap review*"},"fields":[{"type":"mrkdwn","text":"<!date^1765270800^{time}|09:00> – <!date^1765281600^{time}|12:00>"},{"type":"mrkdwn","text":"Bring Q1 proposals"}]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Add to Calendar"},"url":"https://calendar.example.com/events/offsite-dec"}]}]
```

- `<!date^<unix>^{time}|<fallback>>` shows each time in the reader's time zone. Compute the Unix timestamps; do not guess.
- `fields`: up to 10 per section, 2 columns, 2,000 characters each.

## Search results

Use: you return several hits, each with a link and one line of context.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*3 results* for `retry policy`:"}},{"type":"section","text":{"type":"mrkdwn","text":"*<https://docs.example.com/retry-policy|Retry policy for webhooks>*\nBackoff starts at 2 s and doubles to 5 tries."}},{"type":"context","elements":[{"type":"mrkdwn","text":"Doc · updated <!date^1764320400^{date_short}|Nov 28>"}]},{"type":"section","text":{"type":"mrkdwn","text":"*<https://docs.example.com/incident-311|Incident 311 review>*\nRetries without jitter overloaded the queue."}},{"type":"context","elements":[{"type":"mrkdwn","text":"Post-mortem · <!date^1763715600^{date_short}|Nov 21>"}]},{"type":"section","text":{"type":"mrkdwn","text":"*<https://docs.example.com/api-guidelines|API client guidelines>*\nSection 4 covers idempotency keys for retries."}},{"type":"context","elements":[{"type":"mrkdwn","text":"Guide · <!date^1762246800^{date_short}|Nov 4>"}]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Show 3 More"},"action_id":"search_more","value":"search:retry policy:page:2"}]}]
```

- Show the count, then the top 3 to 5 hits. A "Show More" button starts your next turn with the page in `value`.

## Incident summary

Use: you summarize an incident: status, impact, timeline, cause, next update.

```json
[{"type":"header","text":{"type":"plain_text","text":"Incident: checkout API degraded (SEV-2)"}},{"type":"section","fields":[{"type":"mrkdwn","text":"*Status*\nMitigated"},{"type":"mrkdwn","text":"*Started*\n<!date^1764592320^{time}|14:32 UTC>"},{"type":"mrkdwn","text":"*Impact*\n3% of checkout requests failed for 19 min"},{"type":"mrkdwn","text":"*Owner*\n<@U0123ABCD>"}]},{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Timeline","style":{"bold":true}}]},{"type":"rich_text_list","style":"ordered","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"14:32 deploy api@a3f1 reached 100%"}]}]}]},{"type":"section","text":{"type":"mrkdwn","text":"*Root cause:* the new auth middleware dropped valid sessions."}},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Open Incident"},"url":"https://status.example.com/incidents/311"},{"type":"button","text":{"type":"plain_text","text":"View Dashboard"},"url":"https://metrics.example.com/d/checkout"}]},{"type":"context","elements":[{"type":"mrkdwn","text":"Next update <!date^1764604800^{time}|18:00 UTC> · post-mortem due Dec 3"}]}]
```

- Put the severity in the header text. Fields hold the facts a reader scans first.
- Write all times as `<!date^…>` tokens.

## Error with recovery buttons

Use: your work failed and the user can fix it with one click.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*I couldn't create the issue.* The connection expired; the draft is saved."}},{"type":"rich_text","elements":[{"type":"rich_text_list","style":"bullet","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Move the export job to the worker queue"}]}]}]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Reconnect"},"url":"https://example.com/connect/issue-tracker","style":"primary"},{"type":"button","text":{"type":"plain_text","text":"Retry"},"action_id":"retry_create_issues","value":"run:create-issues:retry"},{"type":"button","text":{"type":"plain_text","text":"Post as List"},"action_id":"post_issues_list","value":"run:create-issues:list"}]}]
```

- Say what failed, why, and what is saved. Offer 2 to 3 next steps.
- A reconnect link comes from Kortix (`kortix connectors connect <slug>` prints the sign-in link). Never write a made-up link.
- A capability limit is not a transient error: do not offer Retry for it.

## Carousel of options

Use: the user picks one of 2 to 10 options, and each option needs a picture or details to choose well.

```json
[{"type":"section","text":{"type":"mrkdwn","text":"*2 venues fit 40 people on Dec 12.*"}},{"type":"carousel","elements":[{"type":"card","block_id":"venue_harbor","hero_image":{"type":"image","image_url":"https://example.com/venues/harbor.jpg","alt_text":"Photo of Harbor Hall"},"title":{"type":"plain_text","text":"Harbor Hall"},"subtitle":{"type":"mrkdwn","text":"$1,800 · 10 min walk"},"body":{"type":"mrkdwn","text":"Projector, catering on site. Free until 22:00."},"actions":[{"type":"button","text":{"type":"plain_text","text":"Hold This One"},"action_id":"hold_venue_harbor","value":"venue:harbor:hold"},{"type":"button","text":{"type":"plain_text","text":"Details"},"url":"https://venues.example.com/harbor"}]},{"type":"card","block_id":"venue_loft","hero_image":{"type":"image","image_url":"https://example.com/venues/loft.jpg","alt_text":"Photo of The Loft"},"title":{"type":"plain_text","text":"The Loft"},"subtitle":{"type":"mrkdwn","text":"$1,250 · 25 min by train"},"body":{"type":"mrkdwn","text":"Open plan, bring your own catering."},"actions":[{"type":"button","text":{"type":"plain_text","text":"Hold This One"},"action_id":"hold_venue_loft","value":"venue:loft:hold"},{"type":"button","text":{"type":"plain_text","text":"Details"},"url":"https://venues.example.com/loft"}]}]}]
```

- For a plain choice with no picture or details, use the `question` tool instead.
- Up to 3 buttons per card. Put the choice in `value`. The click starts your next turn.

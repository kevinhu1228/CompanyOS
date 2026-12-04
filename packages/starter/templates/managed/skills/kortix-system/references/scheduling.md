# Scheduling playbook

Read this before you schedule work, after you start something whose result
comes later, and before a long job. Trigger fields: `kortix/kortix-yaml.md`.

## Follow-through

**The rule.** After any action whose result arrives later, set up your own
wake-up before you end the turn, without being asked: an email or message
sent and a reply expected, an order, form or application submitted, a deploy
or a job started, a question put to a person, a page, a
vendor or a status to watch. A turn that ends on "I'll let you know" with no
wake-up is a promise nobody keeps: the session sleeps until someone types.

1. **Pick the signal.** An event that wakes this session, when one exists.
   Every wait is a handler on an event (`kortix-events`):
   - a CR you opened is not a wait: read its outcome line (`SKILL.md`,
     `<change-requests>`). A CR you opened that merges after `kortix cr open`
     answered wakes this session with a `cr-merged` message: report the
     merge, or start the step that needs it, then. Add no trigger and no loop
     for your own CR. For a CR
     another session opened: `kortix triggers add "<text>" --on cr-merged
     --cr <number>` (an Event trigger on `change_request.merged`, subject
     `cr:<number>`);
   - a new email or message, when that app is connected and the workspace has
     the flag `event_triggers` on: `kortix triggers events --connector
     <slug>` lists the event types, then `kortix triggers add "<text>" --on
     event --connector <slug> --event <TYPE>`. It fires on every new item,
     not only the reply you wait for: the woken turn checks the sender and
     ends silently on anything else;
   - a system that can call a URL (CI, a payment provider, your own job):
     `kortix triggers add "<text>" --on webhook --secret-env <NAME>` prints
     the URL to give it;
   - a page, a status, a price or an API that sends nothing ("tell me whenever
     it changes"): a watcher App that posts App events ("Watch 24/7" below),
     then `--on app --app <slug> [--event <name>]` (an Event trigger on
     `app.<slug>.<name>`);
   - another session's turn ending: `--on log --event session.turn.completed
     --subject <session id>`;
   - any other workspace event (a custom one an agent or App emits, a channel
     message, a goal moving): `--on log --event "<type or glob>"`.
2. **Add a fallback loop** whenever the event might not come: a reply may
   never arrive, a webhook may never be called. With no event, the loop is
   the signal.
3. **Pace it to the wait**, and give it an end date: 14 days unless the
   person names one.

   | Waiting on | First check | Then |
   | --- | --- | --- |
   | A reply from a person or a company | 2–4 h, in their working hours | 2–4 times a day: `--cron "0 0 10,14,17 * * 1-5" --timezone <their IANA zone>` |
   | A deploy, a CI run, a build | 10 min | every 10–30 min (`--every 15m`) |
   | A slow vendor, an approval, a delivery | 1 day | daily |
   | A page, a status, a price | — | not a loop: a watcher App ("Watch 24/7"), unless the wait ends within a day |

4. **Write the loop text for the turn that wakes.** That turn has the whole
   conversation, but the text is what it acts on. Name what was sent, to
   whom, when, where the record is, what to check, what to do for each
   outcome, and when to stop:

   > Check replies to `<what>` sent `<date>` to `<who>` (record:
   > `<file>`). For each new reply: `<action>`. No reply after `<n>` days:
   > `<chase once | tell the person>`. Stop and remove this loop when
   > `<condition>` or on `<end date>`.

5. **Tell the person in one plain line**, with no command in it: "I'll check
   for replies every 3 hours until 14 Nov, or until all 12 answer." From a
   Slack or Teams thread, put the channel and thread ids in the loop text.
6. **On each fire:** check, act, record the outcome in the record file.
   Report only what changed: a workspace agent ends silently on an empty
   check; My Kortix and a person's direct session say one short line. After
   3 empty checks in a row, replace the loop with a slower one
   (`kortix loops rm <id>`, then `kortix loop` with the same text and the next
   cadence). The moment the condition holds or the end date passes, remove
   every loop and session trigger you set for it (`kortix loops rm <id>`,
   `kortix triggers rm <id>`, and the watcher App's schedule), then say what
   came of it. A recurring loop left running after the work is done is a bug.

**Set no wake-up** for work that finishes in this turn, for a hand-off, a
teammate or a workflow (each reports back to you by itself), for a question
to the person in this chat (ask it now, then end the turn), or for anything
the person said not to track.

## Long jobs: plan, delegate, set wake-ups, keep state, close out

A job of many parts or many days outlives one turn and one context window:
the session compacts, and a woken turn starts from a summary. Run every such
job the same way.

1. **Plan.** Split the goal into parts that can run at once and parts that
   wait on the outside world. Write the plan into the status file (step 4).
2. **Delegate.** One named background agent per part (`agent` with `name`;
   a follow-up goes to the same name), a `workflow` for many parallel agents,
   a team only when they must share a task list. A hand-off, a teammate and
   a workflow report back by themselves: set no loop for them.
3. **Set wake-ups** for every wait on the outside world ("Follow-through").
4. **Keep the state outside the context.** A woken turn reads it first:
   - the loop text: what is pending, the next step, the stop rule;
   - `out/status.md` in `/workspace` (kept for the life of the session; in
     `/drives` when it must outlive it):
     ```markdown
     # Status: <job> (updated <ISO time>)
     Goal: <outcome>. Stop: <condition> or on <end date>.
     Done: <parts, with links>
     Pending: <part> (waiting on <who or what>, wake-up <id>, next check <time>)
     Next step: <one action>
     Open questions for the person: <list or none>
     ```
   - an outcome over days that needs an independent check that it is done:
     a Goal (the `kortix-goals` skill). It owns the heartbeat loop, the
     questions and the verification; do not add loops beside it.

   On every wake: read the state, advance it, update `out/status.md`, then
   re-arm or remove the wake-ups.
5. **Set Kortix up when the work repeats.** Work that follows from an event
   becomes an Event trigger whose agent emits the next event (`kortix-events`
   → `<chains>`). A check that outlives this job becomes a workspace trigger
   (`kortix triggers add <slug> --cron … --apply`, or a webhook) or a watcher
   App ("Watch 24/7"). A recurring role becomes its
   own agent or skill, landed through a CR. Ask the person once first for
   anything that runs unattended for weeks, spends credits on every run, or
   widens an agent's access. This session's own loops need no question:
   set them and say so in one line.
6. **Close out.** Remove every loop and session trigger you set
   (`kortix loops ls`, then `rm`; `kortix triggers ls`, then `rm`), stop the
   agents you no longer need (`task_stop`), mark the status file done, and
   give the person a short final report with links.

## Where a trigger lives

In `kortix.yaml` `triggers:`, or in a file the root's `imports:` brings in
(`imports: [triggers/]`, then `triggers/reports/weekly.yaml`). Look at the
layout first and put a new trigger next to its siblings. A slug is unique
across every file: a duplicate fails the whole manifest.

A **trigger** is `when <event> → do`. A `kortix.yaml` trigger is `on:` (a
schedule slot, a webhook call, or any workspace event) plus `run:`. A fire
starts a session and prompts its agent as a teammate would, or calls one of
the workspace's Apps (`run: { app, path }`: no session, no model). A **loop**
is a trigger that wakes the session that created it: a runtime trigger,
stored in the database. `kortix triggers ls` lists both.

## React to an outside system

Pick the event source by the ladder in `kortix-events` → `<sources>`: a
connector event, a webhook, a watcher App ("Watch 24/7" below), an emit. A
schedule fits when checking on a cadence is enough ("every hour, look for new
orders"); nothing runs between checks.

## Automations: each event starts the right work, and nothing else

An automation is a trigger that starts a colleague's session on each event
that matters: each new support email, each new issue, each form submission.
Set it up so a run never starts for noise, a follow-up reaches the session
that already knows the thing, and a run with nothing to say says nothing.
My Kortix does this with `kortix_schedules` `automate`; any agent can do it
with the CLI:

```bash
kortix triggers events --connector github --event GITHUB_ISSUE_OPENED   # fields + config
kortix triggers add issue-triage --type event --connector github --event GITHUB_ISSUE_OPENED \
  --config repo=acme/site --agent triage --model kortix/deepseek-v4.1-flash \
  --filter 'event.data.action:in=opened,reopened' --filter 'event.data.sender:not=kortix-bot' \
  --session-key '{{ event.data.number }}' --max-runs-per-day 20 \
  --prompt 'If this is not a real bug report, stop: do nothing and send no message. Otherwise label issue {{ event.data.number }} ({{ event.data.title }}) and reply with what is missing.' \
  --apply
kortix triggers fire issue-triage --dry-run --payload '{"event":{"data":{"action":"opened","number":7}}}'
kortix triggers runs issue-triage
```

Any other workspace event works the same with `--type log --event "<glob>"`
(`kortix-events`).

1. **Filter at the source** (`--filter`): only the actions that matter; skip
   bots and Kortix itself. A filtered event starts nothing.
2. **One session per thing** (`--session-key`: thread, issue, sender).
3. **A prompt that judges first**, and otherwise stops with no message.
4. **Least access and a cap**: narrow agent, fast model, `--max-runs-per-day`.
5. **Ask, then dry-run** one event that should run and one that should not
   (`fire --dry-run --payload`: filter verdict, session key, prompt).
6. **Review `kortix triggers runs <slug>`** after a few days; remove it when
   it is no longer wanted.

## Cron cheat-sheet

Kortix uses croner, 6 fields: `second minute hour day-of-month month
day-of-week`. A 5-field expression works too (seconds = 0). Day-of-week
`0` or `7` is Sunday, `1` Monday; `MON-FRI` works. `@hourly`, `@daily`,
`@weekly`, `@monthly`, `@yearly` work.

| Expression | Fires |
| --- | --- |
| `0 */15 * * * *` | every 15 minutes |
| `0 0 * * * *` | every hour |
| `0 0 9 * * *` | 09:00 every day |
| `0 30 8 * * 1-5` | 08:30 Monday to Friday |
| `0 0 9 * * 1#1` | 09:00 on the first Monday of the month |
| `0 0 17 L * *` | 17:00 on the last day of the month |

- **Day-of-month with day-of-week is OR.** `0 0 12 1-7 * 1` fires every day
  1-7 and every Monday. Use `1#1` for "first Monday", or schedule wide and
  check the date in the prompt.
- **One expression per trigger.** Two schedules need two triggers.
- **No exact-minute checks.** The sweep runs about every 60 s and a fire can
  land minutes late. Never compare the clock to `09:00`; compare to
  `{{ cron.scheduled_for }}`.
- **Set `timezone`** (IANA) for a human schedule. The default is UTC.
- `every` is a fixed period of at least `60s`. `at` fires once.

## Session modes

`run: { session: … }` decides what each fire runs in:

- `fresh` (default): a new session with no memory of this chat, so the
  prompt holds all it needs. Right for digests, checks and posts: judge
  "what is new" from the data.
- `reuse`: the same long-lived session every fire. Use it only when a run
  needs what earlier runs saw.
- `keyed` with `session_key` (`"{{ body.thread_id }}"`): one session per key.
- `pinned` with `session_id`: that one session only. When it failed or was
  deleted, the run fails with the reason and no other session gets the
  prompt: `kortix sessions restart <id>`, or pin the trigger to another one.

## Notify, or stay silent

Nobody watches a scheduled run. It pushes what is new or actionable itself
(`slack send`, the `kortix-slack` skill, or a connector action) and otherwise
ends silently: a daily "nothing new" trains people to ignore it.

## Idempotency

Kortix fires each slot once. It does not dedupe your work: two runs can find
the same item.

- Scope by time: only data newer than `{{ cron.last_scheduled_for }}` (empty
  on the first fire: fall back to the last 24 h).
- Record what you handled (a high-water mark or last-seen ids in a file in
  `/drives` or the repository) and skip it next time.
- Prefer "update this row" over "append a row".

## Loops and session triggers: the mechanics

A turn cannot sleep for hours. A loop resumes THIS session later with its
whole conversation and workspace.

- `kortix loop "<text>"` with `--in <duration>` or `--at <ISO-8601>` fires
  once; `--every <duration>` (at least `5m`) or `--cron "<expr>" --timezone
  <tz>` repeats. There is no end-date flag: the end date lives in the text.
- `kortix loops ls|pause <id>|resume <id>|run <id>|rm <id>` (`run` fires
  once now).
- A loop fire arrives as a prompt that starts `[REMINDER reminder.<id> — …]`;
  a session trigger's as `[REMINDER trigger.<id> — … trigger (<source>) …]`.
  Neither is a user message.
- `kortix triggers add "<text>" --on cr-merged|webhook|event|app|log …` wakes
  this session (`--session <id>` is the default inside one; `--agent <name>`
  starts a new session instead). `kortix triggers rm <id>` removes it.
- Every merge into a branch, for the whole workspace, is a `kortix.yaml`
  Event trigger: `on: { event: change_request.merged }`,
  `filter: { event.data.base_ref: main }` (omit the filter for any branch),
  `run: { agent, prompt }` (it reads `{{ change_request.* }}`).
- A loop lives in the database, not in `kortix.yaml`: no CR. It never
  starts a new session; it pauses itself when its session is deleted.
- From a Slack or Teams thread, the fire is not a channel turn: post the
  answer with `slack send --channel <id> --thread <ts>`.
- A wait of seconds to a couple of minutes inside one turn: `sleep`.

## Watch 24/7: an App that posts App events

An App runs apart from every session, on its own schedule, and posts an App
event the moment it sees a change. A trigger decides which session wakes or
which agent runs: an App never starts an agent itself. Use it when a source
sends nothing (a status page, a price, a vendor portal) and a loop would wake
a model every few minutes to find nothing.

The pattern has four parts:

1. **The App** checks the source once per call and posts an App event only
   when something changed. Deploy it unlisted and on demand (the
   `kortix-apps` skill): it runs only while a check runs. Each machine has
   `KORTIX_APP_ID`, `KORTIX_APP_TOKEN` and `KORTIX_APP_EVENTS_URL`.
2. **The poll**: an `every` trigger that calls the App, no session, no model.
3. **The App event**: POST `{name, data?, id?}` to `$KORTIX_APP_EVENTS_URL`
   with `Authorization: Bearer $KORTIX_APP_TOKEN`. Kortix keeps each `id` for
   30 days and fires once per `id`, so an `id` built from the content is the
   change detector: an unchanged page posts the same `id` and fires nothing.
4. **The wake-up**: an Event trigger on the App's events (`app.<slug>.<name>`):
   a session trigger (`--on app`) or a `kortix.yaml` trigger that starts an
   agent.

Start from the template, then edit one function:

```bash
kortix apps launch --template watcher --name status-watch   # apps/status-watch/: runner.js, watch.js, Dockerfile; deployed on demand
# edit apps/status-watch/watch.js: check() returns what is true now, [{ name, data }]
kortix apps deploy apps/status-watch
kortix triggers add "The status page changed. Tell the person in one line what changed." \
  --on app --app status-watch --expect-event-within 1h
kortix apps events emit status-watch status.changed --data '{"status":"Test"}' --wait
kortix triggers add status-watch-check --every 15m --target-app status-watch --target-path /tick --apply
```

The runner posts every event `check()` returns with an id built from its
name and data, so the same state never fires twice; with nothing to report
it posts `kortix.heartbeat`. `--expect-event-within 1h` (or `expect_event_within`
on a `kortix.yaml` trigger) tells the person once when the watcher stops posting.

- Return only the part that matters. Your check's time or a counter in
  `data` fires on every tick; the source's own change stamp does not.
- The first tick fires once with the current state: the woken turn records
  it as the starting point. A return to a state seen in the last 30 days
  fires nothing: when the return matters (back to normal after an incident),
  put the source's own change stamp or the ended incident's id in `data`.
- A trigger takes at most 60 events an hour and 30 a minute; past that it is
  suppressed for 10 minutes, and 3 suppressions in 24 h disable it. Emit one
  summary event, not one per item. One event is at most 8 KiB; `name` is
  1-128 letters, digits and `. _ : / -`. The answer is
  `202 {accepted, deduped, suppressed, triggers}`; `401 app_token_invalid`.
- Kortix wakes an on-demand App for each call and sends `x-kortix-trigger`,
  `x-kortix-trigger-source`, `x-kortix-delivery-id`. A `2xx` is a fired run;
  `429` and `5xx` are retried; a `3xx` is not followed.
- The App can pace itself instead with App runs (`run_after`, `run_at`):
  `kortix-apps` skill, "The App schedules itself".
- For the whole workspace instead of one session, a `kortix.yaml` trigger
  starts an agent (`app.status-watch.*` matches every name; `event.data` is
  what the App posted, `event.name` its name):
  ```yaml
  - slug: status-changed
    on: { event: app.status-watch.status.changed }
    expect_event_within: 1h
    run: { agent: ops, prompt: "Status is now {{ event.data.status }}." }
  ```
- To repair a watcher without a person, a `kortix.yaml` trigger on Kortix's
  report about it starts an agent: `app.<slug>.silent` (its window passed),
  `app.<slug>.crashed` or `app.<slug>.recovered`, e.g.
  `on: { event: app.status-watch.silent }`. Only that exact type reaches it,
  never `app.status-watch.*`. Test it with
  `kortix apps events emit status-watch kortix.app.silent --wait`.
- Done watching: `kortix triggers rm` your session trigger, then
  `kortix apps delete status-watch --yes`. The project's triggers that name
  the App go with it (`status-watch-check`, a work trigger) and it prints
  their names. Other work still uses the App (`kortix triggers ls`): remove
  only your session trigger.

### A watcher, specified; a relay App

A watcher hand-off names the source, what counts as a change, the event `name`,
the `data` fields, the content-built `id`, the cadence and the secrets. The builder deploys it on demand and proves it with `kortix apps events emit
<app> <name> --data '{…}' --wait` (a `test-` id; exit 0 = a trigger fired), not a
real `/tick`. Nothing ran? `kortix apps events <app>` says why, per event. Wire the work first
(`--type log --event "app.<app>.<name>"`, filtered, keyed and capped as in
"Automations"), then the check (`--every 15m --target-app <app> --target-path
/tick`: it POSTs, so `/tick` takes POST), then fire it once and read the runs. A system
that calls a URL but cannot sign gets a relay App: one App event per call.

## Stop a trigger

Saying "I stopped it" without a config change leaves it firing.

- One trigger, for now: `kortix triggers disable <slug>` (`enabled: false`).
- For good: delete the entry and land the CR. A one-off `at` trigger stays
  dormant after it fires; delete it to tidy up.
- Every trigger of the workspace: `kortix triggers pause`; `resume` restarts
  them. Use it when one repository is deployed twice and one copy must not
  fire.
- A trigger that keeps failing on a blocker you cannot fix: disable it.
- A trigger you did not remove has vanished: the user deleted it. Do not
  recreate it unless asked.

## Checklist

- [ ] Every wait has a wake-up (an event, a fallback loop, an end date), one
      line to the person, and loop text with the check, each outcome, the stop.
- [ ] 6-field cron, `timezone` set, no day-of-month + day-of-week trap, no
      exact-minute check. Session mode chosen on purpose.
- [ ] Idempotent (`cron.last_scheduled_for`); notifies only on something new.
- [ ] An event trigger filters, keys and caps ("Automations"), judges first,
      and is dry-run for an event that should run and one that should not.
- [ ] Removed when the work is done; the user knows how to stop it.

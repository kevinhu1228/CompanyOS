---
name: kortix-design-system
description: "Use when building or editing a visual surface in apps/web or @kortix/ui (a page, list, panel, modal, form or state) to pick which component to compose, the size and variant of every Button, Input and Select, and which primitives are banned. Values come from kortix-brand."
---

# Kortix Design System

This file decides **which component to compose** for a surface in `apps/web` or
`packages/ui`. It is the entry point. The detail lives in `references/`. Read a
reference file only when your step names it.

## Precedence

One rule decides every conflict:

| Question | Owner |
| --- | --- |
| A value: color, spacing, type, radius, shadow, duration, copy, whether to animate | [`kortix-brand`](../kortix-brand/SKILL.md) (`references/visual/*.md`, `visual-system.json`) |
| Which component, layout shell or structure | This skill |
| Polish detail (concentric radius, optical alignment, hit areas) | [`make-interfaces-feel-better`](../../../apps/web/.agents/skills/make-interfaces-feel-better/SKILL.md), under the brand's motion ceiling |
| A control size, radius or variant named by memory (`mem rules`), chat or another branch | The primitives on the branch you are on. Run `node .agents/skills/kortix-design-system/scripts/controls.mjs`. Memory's `md` Button, 24/28/32/40px ladder, "`lg` = 32px default", `icon-xl` and `rounded-lg` controls belong to the unmerged `design-system-v2` branch and do not exist on `dev`. |
| The shipped code disagrees with any file | The code wins: `apps/web/src/app/globals.css`, `packages/ui/src/styles/theme.css`, `packages/ui/src/primitives/`. Report the drift. |

## Five facts that break stock-Tailwind habits

| Fact | Consequence |
| --- | --- |
| `--spacing: 0.23rem`, not `0.25rem` | Every spacing class is 8% smaller. One step is 3.68px. A 16px mockup padding is `p-4`, never `p-[16px]`. Measured: `h-8` 29px, `h-11` 40px, `w-36` 132px, `w-72` 265px. |
| `text-xs` is 13px | It is the workhorse. There is no rung below it. About 7px per character. |
| `--radius: 0.625rem`, so `rounded-md` is 8px | `rounded-md` is the default for panels, rows, tables, cards and buttons. |
| Color is semantic tokens plus the `kortix-*` accents | No raw palette, no hex, no `dark:` for color. Tokens flip with the theme. |
| In-flow surfaces are flat: a border, no shadow | A shadow means the surface floats above the page. |

## Controls: size and variant

Most ugly screens come from three control mistakes: two heights in one row, a
height forced with a class, and a random variant. The full guide, with
copy-paste recipes, is [`controls.md`](references/controls.md). The short form
(heights are nominal: an `outline` or `outline-ghost` text button adds a 1px
border and renders 2px taller):

| Surface | Height | Write |
| --- | --- | --- |
| A row that holds a field or a select: a form, a filter bar, a field and its button, a settings row with a field, a `Modal` footer | 33px | **No size prop** on `Button`, `Input`, `SelectTrigger`, `TabsList`; search `size="sm"` |
| Page, section and panel headers; a settings row with only a button; an empty-state call to action | 29px | `Button size="sm"`, `size="icon-base"`, `TabsList size="sm"`, search `size="xs"` |
| A dense toolbar (file viewer, browser chrome) | 26px | `size="xs"`, `size="icon-sm"` |
| Hover actions on a list row | 22px | `size="icon-xs"` |
| Auth, onboarding, marketing | 37px | `Button size="lg"`, `Input size="md"`, `SelectTrigger size="md"` |

- **Names do not match across controls.** Button `sm` is 29px; Input `sm` is 33px. `sm` pairs with `icon-base`, not `icon-sm` (26px). `SelectTrigger` has no 29px size.
- **Variants:** `default` (the one primary action per surface), `outline` (secondary action, empty-state call to action, search, sort, view), `secondary` (item actions, settings-row actions), `ghost` (icon buttons, toolbars, close, row actions), `destructive` (the `ConfirmDialog` confirm only), `link` (inline). Cancel is `outline-ghost`; a `Disclosure` trigger is `popover`. The other 24 variants are legacy.
- **Never:** `h-*`, `py-*`, `px-*`, `size-*` or `rounded-*` on a control; a size class on an icon inside a control; a size name from memory (`md`, "`lg` is 32px").

## The ten laws (summary)

The full text, with exact classes and widths, is
[`references/product-look.md`](references/product-look.md). Read it before you lay
out a list, feed or detail page.

1. **Dense inside, calm outside.** Compact rows (`text-sm` names, `text-xs` meta, `h-11`). Large empty space between blocks. No hero title or centered column to fill a thin page.
2. **Hierarchy from ink and size.** Three inks: name (`text-foreground`), title (`text-foreground font-medium`, at most one per row), meta (`text-muted-foreground`, the default). No `font-semibold` below a detail-view title. No opacity on text.
3. **Edges are hairlines.** `border-border` rules or space. No filled group header bar, no card per row, no bordered panel around bordered inputs. More than one outline around a word is a defect.
4. **Color only means state.** Hue only on a live or attention glyph (`STATUS_TEXT` from `@kortix/ui/status`) and on `DiffStat`. A person, model, trigger or count never carries a hue. An agent's name always carries `AgentMark`.
5. **One grid per page.** One inset (`px-3`), one row height per list, one `w-5` leading slot on every row and header. A page has exactly two text edges.
6. **The name owns the row.** The name keeps at least half the row at every width. At most three fixed-width trailing columns and one inline fact. Identifiers are `font-mono text-xs text-muted-foreground`. Only list rows truncate.
7. **Say it once.** The header names the page. A row never repeats its group. Empty-state copy is one sentence of at most 60 characters.
8. **States keep the shape.** Loading draws the loaded layout in `Skeleton`. Counts and tabs stay mounted at the same width in all four states.
9. **Real data, specific copy.** Real names and times. Uppercase acronyms. An error names the cause and what still works, never a status code.
10. **Motion is feedback.** Hover is a color change (`transition-colors duration-fast`). Lists appear at once. Nothing animates on load.

## Find the file for your job

| Job | Read |
| --- | --- |
| A list page (sessions, spaces, triggers, an inbox) | [`recipes/list-rows.md`](references/recipes/list-rows.md), [`recipes/four-states.md`](references/recipes/four-states.md) |
| An activity feed | [`recipes/activity-feed.md`](references/recipes/activity-feed.md) |
| A detail page with a properties rail | [`recipes/detail-page.md`](references/recipes/detail-page.md) |
| A settings form or settings tab | [`recipes/settings-form.md`](references/recipes/settings-form.md) |
| Loading, empty, error or search-empty states | [`recipes/four-states.md`](references/recipes/four-states.md) |
| Page width, page header, list-row columns, spacing values | [`page-layout.md`](references/page-layout.md) |
| A card, panel, grouped rows, disclosure, danger zone, `ActionBar`, modal, tabs, side panel, hover card | [`panels.md`](references/panels.md) |
| The size and variant of a `Button`, `Input`, `SelectTrigger`, `TabsList` or search field; `ButtonGroup`; copy-paste control recipes; cursor; icons; copy buttons | [`controls.md`](references/controls.md) |
| The control height ladder, printed from the primitive code on this branch | `node .agents/skills/kortix-design-system/scripts/controls.mjs` |
| Any animation in a component, the icon-swap morph | [`component-motion.md`](references/component-motion.md), then brand `motion.md` |
| Is a primitive banned? Which component for this state? | [`banned-and-required.md`](references/banned-and-required.md) |
| An existing screen to copy, where a primitive lives, how to mock it in tests | [`reference-implementations.md`](references/reference-implementations.md) |
| Parallel slots, the info icon, the four states of an action, hover/press/focus | [`patterns.md`](references/patterns.md) |
| Job → class → token | [`token-map.md`](references/token-map.md) |
| Every primitive with its job and `/design-system` anchor | [`component-index.md`](references/component-index.md) |
| How the palette is built | [`color-scheme.md`](references/color-scheme.md) |

## Which component (short form)

Every primitive is in `packages/ui/src/primitives/<name>.tsx`. apps/web imports it as
`@kortix/ui/<name>`. The full tables are in
[`banned-and-required.md`](references/banned-and-required.md).

| Job | Use | Never |
| --- | --- | --- |
| Tooltip on an icon button | `Hint` | `Tooltip*` in feature code |
| Dialog or sheet | `Modal` (`modal.tsx`) | `Dialog` / `DialogContent` in feature code |
| Confirm a destructive action | `ConfirmDialog`, or the inline Cancel/confirm swap (`channels-view.tsx`) | A mutation from one click |
| Toast | `successToast`, `errorToast`, `infoToast`, … from `@kortix/ui/toast` | Raw `sonner`, `toast.success()`, `@/lib/toast` |
| Pending spinner | `Loading` (`@kortix/ui/loading`) | `CircleNotchIcon`, `SpinnerIcon`, any `animate-spin` icon |
| A list loading | `Skeleton` rows in the loaded layout | A spinner |
| Empty tab, folder or list | `EmptyState` + `EmptyArt`, one title, one sentence, outline buttons | Any other tile or illustration |
| Load failure | `ErrorState size="sm"` with Try again | `Alert` for a load failure |
| Inline alert in a loaded view | `Alert` | A hand-colored banner |
| Status chip | `Badge` | A hand-rolled `<span>` chip |
| Count beside a label | `CountBadge` | Muted text or a `Badge` |
| Status in a row | A bare `size-4` glyph in `STATUS_TEXT` | A tinted tile in a row |
| Button size and variant | The step for the surface and the six variants (Controls, above) | `h-*`/`py-*`/`px-*` overrides, legacy variants, sizes from memory |
| Two or more buttons in a row | `ButtonGroup`, one variant, one height (`sm` + `icon-base`, `xs` + `icon-sm`) | Loose buttons with `gap-1`, mixed steps |
| A settings row | `SettingsRowGroup` + `SettingsRow` (label left, control right) | A label stacked over a full-width field |
| Form field | `Field`, `FieldLabel`, `FieldGroup` | A raw `<label>` |
| Search field | `InputGroupSearch` + `InputGroupSearchInput size="sm"` (`xs` in a header); `ExpandableSearch size="sm"` in a page header | A hand-built search input; no `size` (it renders 37px) |
| Expandable config | `Disclosure` + `Button variant="popover"` | A custom accordion |
| Panel | `Card`, or `bg-popover rounded-md border px-4 py-5` | `SectionCard` |
| List on a page | Hairline rows (list-rows recipe) | `List` / `ListRow`, a card per row |
| Bulk selection, unsaved edits | `SelectionBar` / `ActionBar` in an `ActionBarDock` | A sticky footer, a Save button in the header |
| New capability page | `CapabilityPageShell` | `CustomizeSectionWrapper` outside `customize/sections/view/` |
| Overlay layer | `@kortix/ui/lib/z-stack` | A raw `z-[n]` |
| Any Radix, `cmdk`, `vaul`, direct `@base-ui/react` import | The `@kortix/ui` primitive | — |

When you edit a file that already uses a banned primitive, migrate it. Do not add more uses.

## Workflow

Do the steps in order. Each step ends with a check. Do not start the next step
until the check passes.

1. **Name the page type and the job.** Find its row in "Find the file for your job".
   Check: you can name one recipe or reference file, or you have a reason none fits (see "Failures and fixes").
2. **Open the rendered truth.** Run `curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3000/design-system` (use the worktree's web port), then open the page and the anchor for your component (`#components`, `#states`, `#interaction`, `#patterns`, `#anti-patterns`).
   Check: the status is `200`, and you have seen the component you will use rendered.
3. **Read the recipe and the closest reference implementation.** Copy their structure, classes and primitives. Never copy their example data or copy.
   Check: every container, row and state in your plan maps to a named primitive or recipe line.
4. **Pick every control's size and variant.** Run `node .agents/skills/kortix-design-system/scripts/controls.mjs`. For each row of controls, name its height from "Controls" above, then read each control's prop from the ladder in [`controls.md`](references/controls.md).
   Check: each row has one height; each `Button` variant is in the list; no control carries a height, padding or radius class; no icon inside a control carries a size class.
5. **Build.** Values from the brand allowlists, components from this skill. Motion last: count how often a user sees it. Constant use gets none.
6. **Run the audit on your paths.** `bash .agents/skills/kortix-brand/scripts/audit.sh <changed paths>`.
   Check: the last line is `✓ clean`, or each remaining hit is justified in the PR body.
7. **Typecheck.** `pnpm --filter Kortix-Computer-Frontend typecheck` for apps/web.
   Check: no new error in the files you touched, compared with `origin/dev`.
8. **Run the self-check below** in the browser at 1440px and 720px, light and dark.
   Check: every item passes.
9. **A new primitive?** Tokens only, a small API, and add it to `/design-system`.
   Check: it renders on `/design-system` with one `Spec` and one `SpecRow` per variant.

## Self-check (measure, do not eyeball)

`audit.sh` checks banned imports, control resizing, legacy Button sizes and
variants, raw `z-[n]`, colors, spacing, radius, durations and easing. Check the rest by hand:

1. Group headers, day headers and row names start on the same x. The leading glyph and the caret share one `w-5` slot.
2. No name and no rail prose truncates at 1440px. At 720px, names keep at least half the row and every fact in the facts line is readable whole. Only two text edges: the inset (11px) and the list edge (about 40px).
3. Count the hues. Each maps to a live or attention state. A hue on a person, avatar fill, model, event type or decoration is a defect.
4. Count the outlines around any one word. More than one is a defect.
5. Count title-ink elements per row: more than one is a defect. Count the bright names: more than the live, attention and selected rows is a defect.
6. Loading, empty and error keep the tab bar, header and counts in place at the same width. Compare the x of every tab label across the four state screenshots. Every skeleton bar is `py-0`, sits in its column, and the title bars have three different widths.
7. No `mx-auto max-w-2xl`, `py-10` or `lg:py-20` on a list or detail page.
8. Every full-row link goes somewhere real.
9. None of your copy or data came from a skill file's examples.
10. Read every rail value at 1440px and every fact at 720px with the real data. A clipped value, an empty count slot or a disabled header action that cannot apply is a defect.
11. Every glyph on every tab maps to one meaning. Every acronym is uppercase. Every group is sorted by its time column.
12. A feed row and its list row show the same state for the same moment. At 720px, no row truncates its name while its inline fact still shows.
13. Replay each interaction ten times. If you still notice the animation, it is too much.
14. In DevTools, read the `offsetHeight` of every control in each row. One row, one step: 33 (`Input` row), 29 (header) or 26 (toolbar). An `outline` or `outline-ghost` text button reads 2px more: that is the primitive's border, not your defect.
15. Every `Button` variant is `default`, `outline`, `secondary`, `ghost`, `destructive`, `link`, `outline-ghost` or `popover`, and each surface has at most one `default`.
16. Read your whole diff, because `audit.sh` sees only a literal `className="…"` on the tag's own line (not multi-line JSX, not `cn(…)`): no size class on an icon inside a control, and no `h-*`, `py-*`, `px-*` or `rounded-*` on a `Button`, `Input` or `SelectTrigger`.

## Failures and fixes

| Failure | Fix |
| --- | --- |
| `audit.sh` flags a value | Map the job through [`token-map.md`](references/token-map.md) and use that class. If no class fits, the value is wrong, not the allowlist. |
| `audit.sh` flags a line that names a banned token on purpose (a data row, the `/design-system` page) | Add `audit:allow <reason>` on that line. |
| `/design-system` takes 30–60 s or times out on first load | Next.js compiles the route on first hit. `curl` it once, wait, then open it. |
| No web stack is running | Read the `/design-system` source in `apps/web/src/app/[locale]/(public)/(marketing)/design-system/` (`spec.tsx`, `states-section.tsx`). Say in the handoff that the page was not seen rendered. |
| No recipe fits the page | Take the nearest recipe, keep `ProjectPageHeader` and the full-width frame, and say which rules you could not apply. Ask before you invent a new layout. |
| A reference file and the shipped code disagree | Follow the code, finish the task, and report the file and line that drifted. |
| A reference file and `kortix-brand` disagree on a value | `kortix-brand` wins. Report the drift. |
| A rule is marked OPEN in `kortix-brand` | Follow the current code and name the OPEN rule in the handoff. Do not pick a side. |
| The component you need is missing from `@kortix/ui` | Add it in `packages/ui/src/primitives/`, tokens only, and add it to `/design-system`. Never build it locally in apps/web. |
| Memory (`mem rules`) or chat says `md`, 32px, "`lg` is the default", `icon-xl` or `rounded-lg` controls | Those rules describe the unmerged `design-system-v2` ladder. Run `controls.mjs` and follow its output. If it exits `2`, your branch has a different ladder: read its primitives by hand. Name the conflict in the handoff. |
| Typecheck rejects `size="md"` on a `Button` | `md` is not a Button size. Pick the step: `sm` 29px, no prop 33px, `lg` 37px. |
| A row needs a 29px select | `SelectTrigger` has no 29px size. Make the row 33px: drop `size` from every control in it. |
| `/design-system` or a JSDoc example shows a legacy variant, a sized icon or `h-8` on an `Input` | Those examples predate the ladder. Follow [`controls.md`](references/controls.md). |
| Typecheck shows `TS2786` | That is a duplicate `@types/react`. Investigate it. Do not ignore it. |

## Where the old sections went

The skill used to be one 1,755-line file. Code comments cite its section names.
Each section moved under the same heading. `controls.md` and
`recipes/settings-form.md` were then rewritten from the primitive code:

| Old section | Now in |
| --- | --- |
| The product look, Measure in real pixels, The ten laws, Page width, Leading glyphs | [`product-look.md`](references/product-look.md) |
| Recipe: list rows / activity feed / detail page / settings form / four states | [`recipes/`](references/recipes/) |
| Loading pattern, Search + loading + empty flow | [`recipes/four-states.md`](references/recipes/four-states.md) |
| Philosophy, Strictly avoid, Required primitives, Which component for which state, Dos & Don'ts | [`banned-and-required.md`](references/banned-and-required.md) |
| Where components live, Reference implementations | [`reference-implementations.md`](references/reference-implementations.md) |
| Layout & responsiveness, Page header, List page rows, Spacing cheat sheet | [`page-layout.md`](references/page-layout.md) |
| Card & panel patterns (Card, Settings panel, Composition, Grouped rows, Entity row, Config entity disclosure, Dropdown item, Danger zone), Floating action bar, Status pattern, Modal pattern, Tabs pattern, Side panels | [`panels.md`](references/panels.md) |
| Button conventions, Control sizes, Button groups, Cursor affordance, Icons, Copy and completion icons | [`controls.md`](references/controls.md) |
| Motion in components | [`component-motion.md`](references/component-motion.md) |
| Spec grammar | [`patterns.md`](references/patterns.md) (it was a copy) |
| Tokens | "Five facts" above, and `kortix-brand` |

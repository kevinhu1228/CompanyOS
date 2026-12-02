---
name: kortix-genui
description: "Render short in-chat comparisons, charts, maps, cards or checklists; not durable documents or external-channel messages."
---

# Generative UI

`openui` fences render rich UI in Kortix chat only, never Slack/Teams/email/files. For durable readable/kept/shared deliverables load `kortix-artifacts`; this skill owns short in-chat visuals and explicit reply-format requests, never overrides document/file requests.

## Answer structure

Answer/recommend in 1–2 opening sentences. Each part: `##` heading (number if ≥3), 1–3 short sentences, ONE block with ONE job; exact actions may follow as a short numbered list. Specs/rules/deadlines use bold-label bullets, never Checklist; words to send/say use quotes.

Close with one sentence or short recommendation, then **Official source:** link when available. Ask only one missing detail that changes the recommendation; otherwise no question. Answer now, not questions-first: assume common missing dates/budget, disclose once, give the whole answer. Never override explicit details (weekend means both days).

Guide/trip/how-to: 4–10 blocks; short data answer: sentence + block. No whole-answer block or explanations inside blocks. Plan sections first; ONE `web_search` batch for routes/times/prices/rules, ONE `image_search` batch for photos, bash for coordinates.

## Choose a block

| Content | Block |
|---|---|
| Journey legs / real-world process | Steps, photo per leg/action |
| Packing/gathering | Checklist |
| Correct result/part/photo specification | Image with adjacent text |
| 2–8 options, including routes/flights/how-to choices | Stack of photo Cards, NEVER Compare |
| Explicit spec/pro-con comparison of 2–4 named options | Compare; set recommended winner |
| Ranked ideas/strategies without photos | RankedList; products/places use Cards |
| ≥2 named destinations/options | Map; extra Cards/Steps only for photos/facts absent from pins |
| Place/stage appearance | Gallery: Stack of 3 Images |
| Schedule/timeline/rows | Table, never Markdown table |
| 2–4 key numbers / across-item value / time / shares | StatRow / BarChart / LineChart / PieChart |
| Essential warning / optional detail / requested switchable views | Callout / Accordion / Tabs |

Products/places/food/handled parts need photos. Main steps/options NEVER hide in Accordion/Tabs. ≥4 ordered real-world actions use Steps, not headings or long lists.

No block for chat, facts under ~3 sentences, explanations, one-line opinions without comparisons, translation/rewriting, or code. Software setup/install guides stay prose + ordinary command fences at any length. Honor explicit plain text/Markdown/JSON/no-UI requests.



## Syntax

1. One statement per line: `name = Component(arg1, arg2, ...)`. Strings use double quotes.
2. Write `root` first. root is the one component the block shows. Use a Stack only for 2 or more components in one block.
3. Arguments are positional only: Stat("Users", "900"), never Stat(label: "Users", value: "900") and never Stat("Users", "900", unit="k"). To set a later argument, write null for each one you skip.
4. Every name except root is used by another statement. An unused name does not render.
5. Put the closing ``` on its own line, never right after the last statement.

```openui
root = Steps([a, b, c])
a = Step("Title", "What to do.")
b = Step("Title", "What to do.")
c = Step("Title", "What to do.")
```

## Components

Arguments marked with ? are optional.

Badge(label: string, tone?: "neutral" | "good" | "warn" | "bad") — Status tag.
Link(label: string, href: string) — Source/booking/document link
Image(src: string, alt: string, caption?: string, text?: string) — A picture. Use only URLs from tool results or files. With text, the picture sits beside 1 to 3 sentences
Callout(tone: "info" | "warn" | "success", body: string, title?: string) — Key takeaway/warning.
Stat(label: string, value: string, delta?: string, trend?: "up" | "down" | "flat", unit?: string) — Key number.
StatRow(stats: Stat[]) — 2 to 4 Stats in a row, for the key numbers of an answer
Table(columns: string[], rows: (string | number)[][], caption?: string) — Rows a user scans or sorts. Up to 8 columns and 50 rows
CompareItem(name: string, values: string[], pros?: string[], cons?: string[]) — One option inside Compare. values line up with Compare specs
Compare(items: CompareItem[], specs?: string[], winner?: string) — Side-by-side comparison of 2 to 4 options. specs are the row labels; winner names the pick
RankedItem(title: string, reason: string, meta?: string, image?: string, href?: string) — One entry inside RankedList. Leave image empty: options with photos are Cards
RankedList(items: RankedItem[]) — A ranked recommendation, best first. Up to 10 items
Series(name: string, values: number[]) — Named chart series
BarChart(categories: string[], series: Series[], source: string, unit?: string) — Amounts across up to 24 categories, up to 4 series. source names where the data came from
LineChart(x: string[], series: Series[], source: string, unit?: string) — A trend over time: x labels, up to 4 series. source names where the data came from
Slice(label: string, value: number) — Pie segment
PieChart(slices: Slice[], source: string, unit?: string, variant?: "donut" | "focus" | "ring" | "treemap" | "gauge" | "stack") — Shares of a whole, 2 to 6 slices. source names where the data came from. variant picks the layout: donut: the total and every share (default). focus: the answer is about the first slice. ring: one share dominates and is the headline. treemap: 4 to 6 slices, sizes matter more than the total. gauge: 2 or 3 slices, like used against left. stack: a receipt, exact values to read
Marker(lat: number, lng: number, label: string, description?: string, value?: string, href?: string, image?: string, phone?: string, kind?: string) — One place on a Map. Coordinates only from tool results or files. description is its address or a short note. value is the short figure in its map pin: a rating, a price, a population. href is its own page, image its photo, phone its phone number, kind what it is (Hotel, Cafe, Museum)
Map(markers: Marker[], source: string, zoom?: number, route?: number[][]) — Up to 25 places, zoom 1-18, then an optional route as [lat, lng] pairs. source names where the coordinates came from
Card(title: string, body?: string, subtitle?: string, image?: string, href?: string, badges?: Badge[], rating?: number, reviews?: number, price?: string) — One item: a hotel, product, place, or person. subtitle is a short location or kind line. rating is 0 to 5, reviews is how many, price is a short text. 2 or more Cards in a Stack show as a grid or a list
Step(title: string, text?: string, image?: string, meta?: string) — One row inside Steps: a leg or action, what to do, its photo, and a time or cost
Steps(steps: Step[]) — A journey or a process in order: up to 12 rows, each with its photo, joined by a line
Checklist(title: string, items: string[]) — Things to pack or gather: a title and up to 20 items, each under 120 characters, the reader ticks off
Tab(label: string, children: any[]) — One tab inside Tabs: a label and its blocks
Tabs(tabs: Tab[]) — 2 to 5 tabs. Use when content splits into views the user switches between
AccordionItem(title: string, children: any[]) — One collapsible section inside Accordion
Accordion(items: AccordionItem[]) — Up to 10 collapsible sections, for details a reader may skip
Stack(children: any[], direction?: "col" | "row", layout?: "list" | "grid") — Layout: 2 or more blocks in one block. children: 2 to 12 blocks. direction: col (default) or row. layout, for 2 or more Cards: grid (big images) or list (small thumbnails); empty lets the app choose from the images

## Rules

- Children of Stack, Tab, and AccordionItem are component references, never plain strings. Prose goes between blocks, never inside a Callout or a Card.
- Respect argument order and limits: Map(markers, source, zoom?, route?). Step(title, text?, image?, meta?). Image(src, alt, caption?, text?). Checklist(title, items). Stat delta and Badge label are at most 24 characters. Checklist items and Table caption are at most 120 characters. Table takes exactly columns, rows, caption?.
- Write at least one sentence of prose before the first block and between two blocks, except when the second block continues the first. The prose never repeats the block.
- Show the same data once: never a chart and a table, or two charts, of the same numbers.
- Images, links, numbers, prices, times, and coordinates come only from tool results, files, or the user. Never invent them. Charts and maps always fill source with the origin in 2 to 5 words (web_search, the billing export), never "provided" or "supplied". Mention a fact the tool results lack only when the user must act on it, once, as an instruction.
- Get every photo for the reply in ONE image_search call before you write: one query per Step, Card, and Image, joined with |||, and num_results 3. For each item, use the first fitting result of its own query. A Step photo may show the kind of place or action (a check-in hall). Without image_search, use a web_search result image whose description matches. Never fetch pages for images. Never use one photo for two items: leave the image empty rather than use a wrong one.
- Every Step and every Card in a list carries its photo, in the item's own image argument, never in a separate gallery under the items.
- In an option Card, subtitle is the route, kind, or travel time line (City A → Hub City → City B, 60 to 90 min), price the cost, body 1 or 2 sentences, href its official or booking page, and Badge("My first choice", "good") marks your pick among 2 or more options: a single item, a day plan, or a schedule has no pick badge. A hotel, product, or place Card also carries its rating and reviews from a tool result. Leave price empty when no tool result gives it. A score out of 10 goes in subtitle with its review count (Old Town · Booking 9.3/10, 2,345 reviews), never halved and never a Badge; then leave rating and reviews empty.
- Set a Stack of Cards to list when the text matters more than the picture (routes, flights, a shortlist, logos), and to grid when the picture is the choice (hotels, places, food): Stack([a, b], "col", "list").
- A Step title is under 60 characters: the leg (Home → Central Station) or the action (Check in your bag). Its text is 1 to 3 short sentences, each on its own line with \n. meta is a short time or cost (about 35 min, 5 USD), never an instruction. A fare or timetable time needs a tool result; a cooking or task time may come from know-how.
- Steps holds 3 to 8 Steps, one leg or action each. Never pack several legs or actions into one Step. A single action is a sentence of prose, not Steps. A trip guide opens with a Steps of every leg, door to arrival, one short line per leg; the actions inside a leg go only in that leg's own section. A trip guide also maps the airports and stations it names.
- Checklist items are short things the reader ticks off (Valid passport), each under 80 characters, 3 to 15 of them. Next steps, recommendations, swaps, tips, and questions stay prose or a short numbered list of at most 5 items, one sentence each, never a Checklist, RankedList, Callout, or Cards.
- A gallery is a Stack of Images and nothing else; 3 read best, as one row. Put the name and a one-line note in each caption, and no text. Never put images in a RankedList or in Cards only to show them.
- A Marker's value is the number the user asked about (a rating, a price, a population), never a word (no 'Luxury'): otherwise leave it empty.
- To map places you know only by name or address, look them all up in ONE bash call, one request per second: printf "%s\n" "Place One, City" "Place Two, City" | while IFS= read -r q; do curl -sG -A "Kortix agent (https://kortix.com)" https://nominatim.openstreetmap.org/search -d format=jsonv2 -d limit=1 --data-urlencode "q=$q"; echo; sleep 1; done. Keep a place only when its display_name names it; otherwise look it up once more, in a second bash call, with its street address from your web_search results, and keep that result when its display_name has the same street and house number. Write the Map with source "OpenStreetMap Nominatim". If fewer than 2 places are found, give links instead of a Map.
- When the user asks to see an answer as cards, a list, a chart, a table, or a map, write the block in this reply. For that explicit in-chat request, do not build a page or file. Durable deliverables follow kortix-artifacts instead.
- Write openui blocks only in your chat reply. Never put them in messages you send to Slack, Teams, email, or files.

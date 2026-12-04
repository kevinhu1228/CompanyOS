"use client";

import {
  ArrowUpRightIcon,
  BellIcon,
  BookBookmarkIcon,
  CalendarBlankIcon,
  CaretDownIcon,
  ChatCircleDotsIcon,
  ChatsCircleIcon,
  FileIcon,
  FileTextIcon,
  FolderSimpleIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  HashIcon,
  HourglassMediumIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  NotePencilIcon,
  PaperPlaneRightIcon,
  PencilSimpleIcon,
  StarIcon,
  TrayIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { AgentMarkGlyph, agentMarkVars } from "../../internal/components/agent-mark";
import { Email } from "../../internal/icons/email";
import { Github } from "../../internal/icons/github";
import { MicrosoftTeams } from "../../internal/icons/microsoft-teams";
import { Slack } from "../../internal/icons/slack";
import { SolidCheckIcon } from "../../internal/icons/solid-check-icon";
import { cn } from "../../internal/lib/utils";

/**
 * The product shots of the `/signup` explanation: miniature Kortix screens,
 * one per step. Product diagrams, not screenshots of a real workspace: no real
 * names, and real words only on what the step is about; the rest is filler.
 *
 * Every scene is drawn at one design size and scaled to the column, never
 * below 3/4 (a narrower column crops the scene's sides instead). The hero
 * window sits a gutter from the top and the right, runs off the bottom, and
 * fades out at its foot into the page, so no real word or control is ever cut.
 * One satellite card straddles the window's left edge, over its sidebar,
 * never over its content. A chat app's window mirrors that: it sits on the
 * left, and its card rests on the right edge, over the thread's margin.
 */
export type OnboardingArtKind =
  | "alone"
  | "workspace"
  | "tools"
  | "work"
  | "framework";

/** The words a scene prints, translated by the host. */
export type OnboardingArtLabels = Record<
  | "workspace"
  | "chat"
  | "pasted"
  | "sessions"
  | "agents"
  | "skills"
  | "memory"
  | "launch"
  | "slackAsk"
  | "toolsTitle"
  | "toolsAsk"
  | "apps"
  | "changeTitle"
  | "changeMeta"
  | "review"
  | "approve"
  | "aloneReply"
  | "launchReply"
  | "toolGmail"
  | "toolHubspot"
  | "toolSlack"
  | "toolsDone"
  | "working"
  | "openInKortix"
  | "changeLeads"
  | "mailToAgent"
  | "teamsPosts"
  | "teamsFiles",
  string
>;

/**
 * The chat app the team picked on the first screen. With one, the steps about
 * working together follow one thread in that app's own window. Without one
 * (just me), the Kortix screens draw.
 */
export type OnboardingArtChannel = "slack" | "teams" | "email";

const DESIGN = { width: 720, height: 340 } as const;
/** The one agent every scene shows: its pixel mark draws on a blue tile. */
const AGENT = "sales";

/** File, channel and command names the scenes draw. Names, not copy: never translated. */
const NAMES = {
  pdf: "pipeline.pdf",
  numbers: "last-week.csv",
  plan: "launch-plan.md",
  channel: "#launch",
  followUps: "follow-ups.md",
  report: "reports/pipeline.md",
  manifest: "kortix.yaml",
  push: "git push",
  /** The name the agent posts under in a chat app, and Slack's mark on a bot. */
  bot: "Kortix",
  app: "APP",
  company: "Acme",
} as const;
const GUTTER = 24;
/** The hero window: a gutter from the top and the right, past the left satellite, off the bottom. */
const HERO = { x: 140, y: GUTTER, w: 556, h: 380 } as const;
/** Clears the satellite that straddles the hero's left edge. */
const PAST_SATELLITE = "pl-28";

export function OnboardingArt({
  kind,
  labels,
  channel,
}: {
  kind: OnboardingArtKind;
  labels: OnboardingArtLabels;
  /** The team's chat app: the steps about working together draw it. */
  channel?: OnboardingArtChannel | null;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(DESIGN.width);
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    const fit = () => setWidth(node.clientWidth);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // A phone column gets its own layout, not a squeeze: no satellite, and the
  // scene's focus window scaled to fit the column whole.
  const compact = width < COMPACT_BELOW;
  const thread =
    channel && (kind === "workspace" || kind === "tools" || kind === "work") ? (
      <ThreadScene step={kind} channel={channel} labels={labels} />
    ) : null;
  const Scene = SCENES[kind];
  const focus = thread ? CHAT : FOCUS[kind];
  const scale = compact
    ? Math.min(1, width / (focus.w + 2 * COMPACT_GUTTER))
    : Math.min(1, Math.max(0.75, width / DESIGN.width));
  const center = compact ? focus.x + focus.w / 2 : DESIGN.width / 2;
  // Every scene's stage is one height at a given width, so the text and
  // buttons under it never move between steps; a narrower focus crops.
  const stageScale = compact ? Math.min(1, width / (HERO.w + 2 * COMPACT_GUTTER)) : scale;

  return (
    <div
      ref={frame}
      aria-hidden
      className="relative mx-auto w-full max-w-3xl overflow-hidden select-none"
      style={{ height: DESIGN.height * stageScale, ...footFade(FOOT_FADE * stageScale) }}
    >
      <div
        className="absolute top-0 left-0"
        style={{
          width: DESIGN.width,
          height: DESIGN.height,
          transform: `translateX(${width / 2 - center * scale}px) scale(${scale})`,
          transformOrigin: "0 0",
        }}
      >
        <Compact.Provider value={compact}>{thread ?? <Scene labels={labels} />}</Compact.Provider>
      </div>
    </div>
  );
}

/** The stage's last design pixels ramp straight to the page colour; the ramp scales with the stage. */
const FOOT_FADE = 96;
function footFade(length: number): CSSProperties {
  const mask = `linear-gradient(to bottom, black calc(100% - ${length}px), transparent)`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

/** Below this stage width the compact layout draws. */
const COMPACT_BELOW = 560;
const COMPACT_GUTTER = 16;
/** Compact: the band of the design each scene keeps whole. */
const FOCUS: Record<OnboardingArtKind, { x: number; w: number }> = {
  alone: { x: 120, w: 480 },
  workspace: HERO,
  tools: HERO,
  work: HERO,
  framework: HERO,
};
const Compact = createContext(false);

// ─── Parts ──────────────────────────────────────────────────────────────────

type Box = { x: number; y: number; w: number; h?: number };
const at = ({ x, y, w, h }: Box): CSSProperties => ({ left: x, top: y, width: w, height: h });

/** A Kortix window: hairline, desktop title bar, content below. */
function Window({
  box,
  title,
  trailing,
  quiet = false,
  children,
}: {
  box: Box;
  title?: ReactNode;
  trailing?: ReactNode;
  /** A window behind the one the step is about: lighter shadow, dimmed. */
  quiet?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "bg-popover absolute flex flex-col overflow-hidden rounded-lg border",
        quiet ? "opacity-50 shadow-xs" : "shadow-md",
      )}
      style={at(box)}
    >
      <div className="relative flex h-8 shrink-0 items-center gap-1.5 border-b px-3">
        <TrafficLights quiet={quiet} />
        {title ? (
          <span className="text-muted-foreground absolute inset-x-16 truncate text-center text-xs">
            {title}
          </span>
        ) : null}
        {trailing ? <span className="ml-auto flex items-center gap-2">{trailing}</span> : null}
      </div>
      <div className="relative flex min-h-0 flex-1">{children}</div>
    </div>
  );
}

/** The desktop's window buttons, in its own colours; grey on a window behind the one in focus. */
function TrafficLights({ quiet = false }: { quiet?: boolean }) {
  return (
    <span className="flex shrink-0 gap-1.5">
      {(["bg-kortix-red", "bg-kortix-yellow", "bg-kortix-green"] as const).map((tone) => (
        <span key={tone} className={cn("size-2.5 rounded-full", quiet ? "bg-border" : tone)} />
      ))}
    </span>
  );
}

/** A card resting on the hero window's edge, over its sidebar or a quiet margin. */
function Satellite({ box, className, children }: { box: Box; className?: string; children: ReactNode }) {
  if (useContext(Compact)) return null;
  return (
    <div
      className={cn("bg-popover absolute flex flex-col rounded-lg border p-3 shadow-md", className)}
      style={at(box)}
    >
      {children}
    </div>
  );
}

/** Filler: the shape of text the scene is not about. */
function Bar({ width, strong = false }: { width: string; strong?: boolean }) {
  return (
    <span
      className={cn("block h-1.5 shrink-0 rounded-full", strong ? "bg-border" : "bg-muted")}
      style={{ width }}
    />
  );
}

const TONES = {
  blue: "bg-kortix-blue text-background",
  green: "bg-kortix-green text-background",
  orange: "bg-kortix-orange text-background",
} as const;

/** The teammates every scene draws: first names from the Kortix team, initials for faces. */
const TEAM = [
  { name: "Marko", initial: "M", tone: "green" },
  { name: "Jay", initial: "J", tone: "orange" },
  { name: "Ivan", initial: "I", tone: "blue" },
] as const;

/** A face's tile and, for an agent, the pixel mark inside it. `lg` is a chat app's message face. */
const FACES = {
  sm: { tile: "size-5", mark: 14 },
  md: { tile: "size-6", mark: 14 },
  lg: { tile: "size-8", mark: 21 },
} as const;

/** A person: an initial in their own colour. */
function Person({
  initial,
  tone,
  size = "md",
  ring = false,
  square = false,
}: {
  initial: string;
  tone: keyof typeof TONES;
  size?: "md" | "lg";
  ring?: boolean;
  /** Slack draws people as rounded squares. */
  square?: boolean;
}) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center text-xs font-medium",
        FACES[size].tile,
        square ? "rounded-md" : "rounded-full",
        TONES[tone],
        ring && "ring-popover ring-2",
      )}
    >
      {initial}
    </span>
  );
}

/** The team, as a channel's header stacks its members. */
function Faces({ square = false }: { square?: boolean }) {
  return (
    <span className="ml-auto flex items-center -space-x-1">
      {TEAM.map((person) => (
        <Person key={person.name} initial={person.initial} tone={person.tone} ring square={square} />
      ))}
    </span>
  );
}

/** An agent: its pixel mark on its tile, as everywhere in Kortix. */
function Agent({
  slug = AGENT,
  size = "md",
  className,
}: {
  slug?: string;
  size?: keyof typeof FACES;
  /** A mail app draws every face round. */
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-sm bg-(--mark-tile)",
        FACES[size].tile,
        className,
      )}
      style={agentMarkVars(slug)}
    >
      <AgentMarkGlyph slug={slug} size={FACES[size].mark} />
    </span>
  );
}

/** A connected app's own logo. */
function AppLogo({ slug }: { slug: string }) {
  if (slug === "slack") return <Slack className="size-4" />;
  if (slug === "github") return <Github className="size-4" />;
  return (
    <img
      src={`https://logos.composio.dev/api/${slug}`}
      alt=""
      loading="lazy"
      className="size-4 object-contain"
      onError={(event) => {
        event.currentTarget.style.visibility = "hidden";
      }}
    />
  );
}

/** A file as Kortix shows it: its type's colour on the icon, the name beside it. */
function FileChip({ name, className }: { name: string; className?: string }) {
  const tone = name.endsWith(".pdf") ? "text-kortix-red" : "text-kortix-blue";
  return (
    <span
      className={cn(
        "bg-popover text-foreground flex h-7 items-center gap-1.5 self-start rounded-md border px-2 text-xs",
        className,
      )}
    >
      <FileTextIcon weight="fill" className={cn("size-3.5 shrink-0", tone)} />
      {name}
    </span>
  );
}

/** The left column of a Kortix window: the workspace, its pages, its sessions. */
/** `rows` cuts the page list short where a satellite would cover a label. */
function Sidebar({ labels, rows = 4 }: { labels: OnboardingArtLabels; rows?: number }) {
  const pages = [
    { id: "sessions", label: labels.sessions, icon: <ChatsCircleIcon weight="fill" className="size-3.5" /> },
    { id: "agents", label: labels.agents, icon: <Agent size="sm" /> },
    { id: "skills", label: labels.skills, icon: <LightningIcon weight="fill" className="size-3.5" /> },
    { id: "memory", label: labels.memory, icon: <BookBookmarkIcon weight="fill" className="size-3.5" /> },
  ];
  return (
    <div className="bg-background flex w-36 shrink-0 flex-col gap-1 border-r p-2">
      <span className="text-foreground truncate px-2 pt-1 pb-2 text-xs font-medium">{labels.workspace}</span>
      {pages.slice(0, rows).map((page) => (
        <span
          key={page.id}
          className={cn(
            "text-muted-foreground flex h-7 items-center gap-2 rounded-md px-2 text-xs",
            page.id === "sessions" && "bg-muted text-foreground",
          )}
        >
          <span className="flex size-5 shrink-0 items-center justify-center">{page.icon}</span>
          <span className="truncate">{page.label}</span>
        </span>
      ))}
      <SidebarFiller />
    </div>
  );
}

function SidebarFiller() {
  return (
    <span className="mt-3 flex flex-col gap-3 px-2">
      {["40%", "72%", "56%", "80%", "48%", "64%"].map((width) => (
        <Bar key={width} width={width} />
      ))}
    </span>
  );
}

// ─── Scenes ─────────────────────────────────────────────────────────────────

/** Three people, three private chats, the same file pasted into each: only the middle one is in focus. */
const ALONE = { w: 320, gap: 20 } as const;
const ALONE_X = (DESIGN.width - ALONE.w) / 2;

function AloneScene({ labels }: { labels: OnboardingArtLabels }) {
  const [marko, jay, ivan] = TEAM;
  const chats = [
    // The stage cuts the left window's left half: its files sit on the side that shows.
    { person: jay, x: ALONE_X - ALONE.w - ALONE.gap, quiet: true, chip: "self-end" },
    { person: marko, x: ALONE_X, quiet: false, chip: undefined },
    { person: ivan, x: ALONE_X + ALONE.w + ALONE.gap, quiet: true, chip: undefined },
  ];
  return (
    <>
      {chats.map(({ person, x, quiet, chip }) => (
        <Window
          key={person.name}
          box={{ x, y: GUTTER, w: ALONE.w, h: 380 }}
          title={labels.chat}
          quiet={quiet}
          trailing={<Person initial={person.initial} tone={person.tone} />}
        >
          <div className="flex flex-1 flex-col gap-4 p-4">
            <div className="bg-muted ml-10 flex flex-col gap-2 rounded-lg p-2.5">
              <FileChip name={NAMES.pdf} className={chip} />
              {quiet ? (
                <Bar width="72%" strong />
              ) : (
                <span className="text-foreground text-xs leading-5">{labels.pasted}</span>
              )}
            </div>
            {quiet ? (
              <div className="flex flex-col gap-2.5 py-1">
                <Bar width="92%" />
                <Bar width="64%" />
              </div>
            ) : (
              <span className="text-foreground text-xs leading-5">{labels.aloneReply}</span>
            )}
            <div className="bg-muted ml-10 flex flex-col gap-2.5 rounded-lg p-2.5">
              <FileChip name={NAMES.numbers} className={chip} />
              <Bar width="56%" strong />
            </div>
            <div className="flex flex-col gap-2.5 py-1">
              <Bar width="86%" />
              <Bar width="70%" />
              <Bar width="42%" />
            </div>
          </div>
        </Window>
      ))}
    </>
  );
}

/** One workspace: shared sessions, agents, skills and memory, reached from Slack too. */
function WorkspaceScene({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <>
      <Window box={HERO}>
        <Sidebar labels={labels} rows={3} />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center gap-2 border-b px-4">
            <span className="text-foreground truncate text-sm font-medium">{labels.launch}</span>
            <Faces />
          </div>
          <div className="flex flex-col gap-4 p-4">
            <Message who={<Person initial="M" tone="green" />} lines={["84%", "52%"]} />
            <Message who={<Agent />} name={AGENT} text={labels.launchReply}>
              <FileChip name={NAMES.plan} className="mt-1" />
            </Message>
            <Message who={<Person initial="J" tone="orange" />} lines={["66%", "48%"]} />
            <Message who={<Agent />} lines={["80%", "58%"]} />
          </div>
        </div>
      </Window>
      <Satellite box={{ x: GUTTER, y: 192, w: 204 }} className="gap-2.5">
        <span className="text-foreground flex items-center gap-2 text-xs font-medium">
          <Slack className="size-4" />
          {NAMES.channel}
        </span>
        <span className="flex items-start gap-2">
          <Person initial="I" tone="blue" />
          <span className="text-foreground pt-1 text-xs">{labels.slackAsk}</span>
        </span>
      </Satellite>
    </>
  );
}

/** A chat message: filler lines, or real words when the scene is about it. */
function Message({
  who,
  lines = [],
  name,
  text,
  children,
}: {
  who: ReactNode;
  lines?: string[];
  name?: string;
  text?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      {who}
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
        {name ? (
          <span className="text-foreground text-xs font-medium">{name}</span>
        ) : (
          <Bar width="22%" strong />
        )}
        {text ? <span className="text-foreground text-xs leading-relaxed">{text}</span> : null}
        {lines.map((width) => (
          <Bar key={width} width={width} />
        ))}
        {children}
      </div>
    </div>
  );
}

const TOOL_CALLS = [
  { slug: "gmail", name: "Gmail", labelKey: "toolGmail" },
  { slug: "hubspot", name: "HubSpot", labelKey: "toolHubspot" },
  { slug: "slack", name: "Slack", labelKey: "toolSlack" },
] as const;
const APP_GRID = [
  "github", "notion", "linear", "figma",
  "stripe", "googledrive", "jira", "salesforce",
  "googlecalendar", "zendesk", "airtable", "intercom",
];

/** The tool calls an agent made, app by app. */
function ToolCalls({
  labels,
  calls = TOOL_CALLS,
}: {
  labels: OnboardingArtLabels;
  calls?: ReadonlyArray<(typeof TOOL_CALLS)[number]>;
}) {
  return (
    <div className="bg-popover flex flex-col divide-y rounded-lg border">
      {calls.map((call) => (
        <span key={call.slug} className="flex h-9 items-center gap-2.5 px-3">
          <AppLogo slug={call.slug} />
          <span className="text-foreground w-16 shrink-0 text-xs">{call.name}</span>
          <span className="text-muted-foreground truncate text-xs">{labels[call.labelKey]}</span>
          <SolidCheckIcon className="text-kortix-green ml-auto size-4 shrink-0" />
        </span>
      ))}
    </div>
  );
}

/** The app catalog an agent picks from. */
function AppCatalog({ labels, x = GUTTER }: { labels: OnboardingArtLabels; x?: number }) {
  return (
    <Satellite box={{ x, y: 104, w: 176 }} className="gap-3">
      <div className="grid grid-cols-4 gap-2">
        {APP_GRID.map((slug) => (
          <span key={slug} className="bg-background flex size-8 items-center justify-center rounded-md border">
            <AppLogo slug={slug} />
          </span>
        ))}
      </div>
      <span className="text-foreground text-xs font-medium">{labels.apps}</span>
    </Satellite>
  );
}

/** An agent's session reaching three apps; the catalog it picks from, beside it. */
function ToolsScene({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <>
      <Window box={HERO} title={labels.toolsTitle}>
        <div className={cn("flex flex-1 flex-col gap-4 py-4 pr-4", PAST_SATELLITE)}>
          <span className="bg-muted text-foreground self-end rounded-lg px-3 py-2 text-xs">
            {labels.toolsAsk}
          </span>
          <div className="flex items-start gap-3">
            <Agent />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <ToolCalls labels={labels} />
              <span className="text-foreground mt-1 text-xs leading-relaxed">{labels.toolsDone}</span>
              <span className="flex flex-col gap-2">
                <Bar width="72%" />
              </span>
              <FileChip name={NAMES.followUps} className="mt-1" />
            </div>
          </div>
        </div>
      </Window>
      <AppCatalog labels={labels} />
    </>
  );
}

type DiffRow = { sign: "+" | "-" | " "; text?: string; width?: string };
const DIFF_TINT = { "+": "bg-kortix-green/15", "-": "bg-kortix-red/15", " ": "" } as const;
const DIFF_SIGN = {
  "+": "text-kortix-green",
  "-": "text-kortix-red",
  " ": "text-muted-foreground",
} as const;

/** A line of a diff: its sign in the change's colour, then the text or filler. */
function DiffLine({ line }: { line: DiffRow }) {
  return (
    <span className={cn("flex h-6 items-center gap-3 pr-4 pl-2", DIFF_TINT[line.sign])}>
      <span className={cn("w-2 shrink-0", DIFF_SIGN[line.sign])}>{line.sign}</span>
      {line.text ? (
        <span className="text-foreground truncate">{line.text}</span>
      ) : (
        <Bar width={line.width ?? "50%"} />
      )}
    </span>
  );
}

const DIFF: DiffRow[] = [
  { sign: " ", text: "# Weekly pipeline" },
  { sign: " ", width: "62%" },
  { sign: "+", text: "## New this week" },
  { sign: "+", width: "74%" },
  { sign: "+", width: "58%" },
  { sign: "-", width: "46%" },
  { sign: "+", text: "## Risks" },
  { sign: "+", width: "66%" },
];

/** A change request an agent opened, waiting on one person's approval; the report it delivers, beside it. */
function WorkScene({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <>
      <Window box={HERO}>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-start gap-3 border-b px-4 py-3">
            <GitPullRequestIcon weight="fill" className="text-kortix-green mt-0.5 size-4 shrink-0" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-foreground truncate text-sm font-medium">{labels.changeTitle}</span>
              <span className="text-muted-foreground flex items-center gap-1.5 truncate text-xs">
                <Agent size="sm" />
                {labels.changeMeta}
              </span>
            </div>
            <span className="bg-foreground text-background flex h-7 shrink-0 items-center rounded-md px-3 text-xs font-medium">
              {labels.approve}
            </span>
          </div>
          <div className="flex items-center gap-1.5 border-b px-4 py-2 text-xs">
            <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
            <span className="text-foreground">{labels.review}</span>
            <span className="text-muted-foreground ml-auto font-mono">{NAMES.report}</span>
          </div>
          <div className={cn("flex flex-col py-2 font-mono text-xs", PAST_SATELLITE)}>
            {DIFF.map((line, index) => (
              <DiffLine key={index} line={line} />
            ))}
          </div>
        </div>
      </Window>
      <ReportCard />
    </>
  );
}

/** The report a session delivered: the PDF and its chart. */
function ReportCard() {
  return (
    <Satellite box={{ x: GUTTER, y: 150, w: 176 }} className="gap-3">
      <span className="text-foreground flex items-center gap-1.5 text-xs">
        <FileTextIcon weight="fill" className="text-kortix-red size-3.5 shrink-0" />
        {NAMES.pdf}
      </span>
      <svg viewBox="0 0 140 60" className="text-kortix-blue h-16 w-full" fill="none">
        <polygon
          points="0,54 20,46 38,48 58,32 78,36 98,20 118,22 140,8 140,60 0,60"
          fill="currentColor"
          fillOpacity="0.12"
        />
        <polyline
          points="0,54 20,46 38,48 58,32 78,36 98,20 118,22 140,8"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      <span className="flex flex-col gap-2">
        <Bar width="90%" />
        <Bar width="64%" />
      </span>
    </Satellite>
  );
}

const TREE: Array<{ name: string; folder?: boolean; depth?: number; active?: boolean }> = [
  { name: "agents", folder: true },
  { name: "sales.md", depth: 1 },
  { name: "skills", folder: true },
  { name: "reports", folder: true, depth: 1 },
  { name: "triggers", folder: true },
  { name: "kortix.yaml", active: true },
];
const YAML: Array<[indent: number, key: string, value?: string]> = [
  [0, "agents:"],
  [1, "sales:"],
  [2, "prompt_file:", "agents/sales.md"],
  [2, "skills:", "[reports]"],
  [2, "connectors:", "[hubspot, slack]"],
  [0, "triggers:"],
  [1, "- slug:", "weekly-pipeline"],
  [2, "type:", "cron"],
  [2, "cron:", '"0 9 * * 1"'],
  [2, "agent:", "sales"],
];

/** The repository under the workspace: kortix.yaml in its tree, shipped with git. */
function FrameworkScene() {
  return (
    <>
      <Window
        box={HERO}
        title={NAMES.manifest}
        trailing={
          <span className="text-muted-foreground flex items-center gap-1 font-mono text-xs">
            <GitBranchIcon weight="fill" className="size-3.5" />
            main
          </span>
        }
      >
        <div className="bg-background flex w-28 shrink-0 border-r" />
        <div className="flex flex-1 flex-col gap-1.5 py-3 pr-4 font-mono text-xs">
          {YAML.map(([indent, key, value], index) => (
            <span key={`${index}${key}`} className="flex gap-4">
              <span className="text-muted-foreground w-6 shrink-0 text-right">{index + 1}</span>
              <span style={{ paddingLeft: `${indent * 1.1}rem` }}>
                <span className="text-kortix-blue">{key}</span>
                {value ? <span className="text-kortix-green"> {value}</span> : null}
              </span>
            </span>
          ))}
        </div>
      </Window>
      <Satellite box={{ x: GUTTER, y: 80, w: 196 }} className="gap-0.5 p-2">
        {TREE.map((item) => (
          <span
            key={item.name}
            className={cn(
              "text-muted-foreground flex h-7 items-center gap-2 rounded-md pr-2 font-mono text-xs",
              item.active && "bg-muted text-foreground",
            )}
            style={{ paddingLeft: 8 + (item.depth ?? 0) * 16 }}
          >
            {item.folder ? (
              <FolderSimpleIcon weight="fill" className="text-kortix-blue/70 size-3.5 shrink-0" />
            ) : (
              <FileTextIcon
                weight="fill"
                className={cn("size-3.5 shrink-0", item.active ? "text-kortix-purple" : "text-muted-foreground")}
              />
            )}
            {item.name}
          </span>
        ))}
        <span className="text-muted-foreground mt-1 flex h-8 items-center gap-2 border-t px-2 pt-1 font-mono text-xs">
          <SolidCheckIcon className="text-kortix-green size-3.5 shrink-0" />
          {NAMES.push}
        </span>
      </Satellite>
    </>
  );
}

// ─── The team's own chat app ────────────────────────────────────────────────
//
// With a chat app picked, the three steps about working together follow one
// thread in it: Marko asks the agent, the agent works in the team's apps, and
// its change request comes back to the thread. Each app draws its own chrome
// in its own colours; the Kortix side of the step is the card on its edge.

/** A chat app's window: a gutter from the top and the left, off the bottom. */
const CHAT = { x: GUTTER, y: GUTTER, w: 556, h: 380 } as const;
/** The Kortix card on that window's right edge, a gutter from the stage's. */
const CARD = { x: DESIGN.width - GUTTER - 176, w: 176 } as const;

/** Slack's own colours: the aubergine bar and sidebar, the open channel, the mention, the button to press. */
const SLACK_BAR = "#350d36";
const SLACK_SIDEBAR = "#3f0e40";
const SLACK_OPEN = "#1164a3";
const SLACK_INK = "#ffffff";
const SLACK_ONLINE = "#2bac76";
const SLACK_MENTION = "light-dark(#1264a3, #1d9bd1)";
const SLACK_MENTION_FILL = "#1d9bd11a";
const SLACK_BUTTON = "#007a5a";
const SLACK_UI = {
  "--slack-bar": SLACK_BAR,
  "--slack-sidebar": SLACK_SIDEBAR,
  "--slack-open": SLACK_OPEN,
  "--slack-ink": SLACK_INK,
  "--slack-online": SLACK_ONLINE,
  "--slack-mention": SLACK_MENTION,
  "--slack-mention-fill": SLACK_MENTION_FILL,
  "--chat-button": SLACK_BUTTON,
  "--chat-on-button": SLACK_INK,
} as CSSProperties;

/** Teams' own colours: its purple (light and dark), the pastel initials, the button to press. */
const TEAMS_BRAND = "light-dark(#5b5fc7, #7f85f5)";
const TEAMS_BUTTON = "#5b5fc7";
const TEAMS_ON_BUTTON = "#ffffff";
const TEAMS_FACE = "#e5c7f0";
const TEAMS_FACE_INK = "#6b2a85";
const TEAMS_UI = {
  "--teams-brand": TEAMS_BRAND,
  "--teams-face": TEAMS_FACE,
  "--teams-face-ink": TEAMS_FACE_INK,
  "--chat-button": TEAMS_BUTTON,
  "--chat-on-button": TEAMS_ON_BUTTON,
} as CSSProperties;
/** Teams draws a bot's face as a hexagon. */
const TEAMS_BOT_SHAPE = "polygon(50% 0, 94% 25%, 94% 75%, 50% 100%, 6% 75%, 6% 25%)";

/** A mail app's colours: the blue-grey canvas, the search field, the pale blue of Compose and the open folder. */
const MAIL_CANVAS = "light-dark(#f6f8fc, #0b0b0b)";
const MAIL_FIELD = "light-dark(#e9eef6, #1c1c1c)";
const MAIL_ACCENT = "light-dark(#c2e7ff, #004a77)";
const MAIL_ON_ACCENT = "light-dark(#001d35, #c2e7ff)";
const MAIL_UI = {
  "--mail-canvas": MAIL_CANVAS,
  "--mail-field": MAIL_FIELD,
  "--mail-accent": MAIL_ACCENT,
  "--mail-on-accent": MAIL_ON_ACCENT,
} as CSSProperties;

/** The team's channels; the thread is in `CHANNEL`. Names, never translated. */
const CHANNELS = ["general", "launch", "sales", "support"] as const;
const CHANNEL = "sales";
const [ASKER] = TEAM;
const ASKED_AT = "9:41";
const ANSWERED_AT = "9:42";
/** The apps the agent worked in before it answered. */
const THREAD_CALLS = TOOL_CALLS.slice(0, 2);

const TEAMS_RAIL = [
  { id: "activity", Icon: BellIcon },
  { id: "chat", Icon: ChatCircleDotsIcon },
  { id: "teams", Icon: UsersThreeIcon },
  { id: "calendar", Icon: CalendarBlankIcon },
] as const;
const MAIL_RAIL = [
  { id: "inbox", Icon: TrayIcon },
  { id: "starred", Icon: StarIcon },
  { id: "sent", Icon: PaperPlaneRightIcon },
  { id: "drafts", Icon: FileIcon },
] as const;

type ChatAppProps = {
  labels: OnboardingArtLabels;
  /** What the agent posted in the thread. */
  children: ReactNode;
};

/** A chat app's window: the frame of a Kortix window, the app's own title bar inside. */
function ChatWindow({
  vars,
  className,
  children,
}: {
  vars: CSSProperties;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn("absolute flex flex-col overflow-hidden rounded-lg border shadow-md", className)}
      style={{ ...at(CHAT), ...vars }}
    >
      {children}
    </div>
  );
}

/** Keeps the thread clear of the Kortix card on the window's right edge; a phone draws no card. */
function useCardGap() {
  return useContext(Compact) ? "pr-3" : "pr-20";
}

/** A message as a chat app draws it: a face, the name and the time, the words under them. */
function Post({
  face,
  name,
  time,
  tag,
  children,
}: {
  face: ReactNode;
  name: string;
  time: string;
  /** Slack's `APP` mark on a bot. */
  tag?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2.5">
      {face}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="flex items-baseline gap-1.5 text-xs">
          <span className="text-foreground font-semibold">{name}</span>
          {tag}
          <span className="text-muted-foreground tabular-nums">{time}</span>
        </span>
        {children}
      </div>
    </div>
  );
}

/** A button on a message, in the app's own colour when it is the one to press. */
function ChatButton({ primary = false, children }: { primary?: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "flex h-7 shrink-0 items-center gap-1 self-start rounded-md border px-2.5 text-xs font-medium",
        primary
          ? "border-transparent bg-(--chat-button) text-(--chat-on-button)"
          : "bg-popover text-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** The link an answer carries: the thread is a session in the workspace. */
function OpenInKortix({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <ChatButton>
      {labels.openInKortix}
      <ArrowUpRightIcon weight="bold" className="size-3" />
    </ChatButton>
  );
}

/** The agent's first, live message: it is on it, and the thread already opens in Kortix. */
function Working({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <>
      <span className="text-muted-foreground flex items-center gap-1.5 text-xs leading-5">
        <HourglassMediumIcon weight="fill" className="size-3.5 shrink-0" />
        {labels.working}
      </span>
      <OpenInKortix labels={labels} />
    </>
  );
}

/** The finished work: a change request the team approves from the thread. */
function ChangeRequest({ channel, labels }: { channel: OnboardingArtChannel; labels: OnboardingArtLabels }) {
  return (
    <div className="bg-popover flex flex-col gap-2.5 rounded-lg border p-2.5">
      <div className="flex items-start gap-2">
        <GitPullRequestIcon weight="fill" className="text-kortix-green mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-col">
          <span className="text-foreground truncate text-xs font-medium">{labels.changeLeads}</span>
          <span className="text-muted-foreground truncate text-xs">{labels.changeMeta}</span>
        </div>
      </div>
      <div className="flex gap-2">
        {/* An email carries the link: the approval happens in Kortix. */}
        {channel === "email" ? null : <ChatButton primary>{labels.approve}</ChatButton>}
        <OpenInKortix labels={labels} />
      </div>
    </div>
  );
}

/** Slack: the aubergine bar and sidebar, `#sales` open, Marko's mention and the app's answer under it. */
function SlackApp({ labels, children }: ChatAppProps) {
  const gap = useCardGap();
  return (
    <ChatWindow vars={SLACK_UI}>
      <div className="relative flex h-7 shrink-0 items-center border-b border-(--slack-ink)/10 bg-(--slack-bar) px-3 text-(--slack-ink)">
        <TrafficLights />
        <span className="absolute inset-x-0 mx-auto flex h-5 w-56 items-center gap-1.5 rounded-md bg-(--slack-ink)/20 px-2">
          <MagnifyingGlassIcon weight="bold" className="size-3 opacity-70" />
          <span className="h-1.5 w-14 rounded-full bg-(--slack-ink)/40" />
        </span>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-36 shrink-0 flex-col bg-(--slack-sidebar) text-xs text-(--slack-ink)">
          <span className="flex h-9 shrink-0 items-center gap-1 border-b border-(--slack-ink)/10 px-3">
            <span className="text-sm font-semibold">{NAMES.company}</span>
            <CaretDownIcon weight="bold" className="size-3 opacity-70" />
            <span className="ml-auto flex size-6 items-center justify-center rounded-full bg-(--slack-ink) text-(--slack-sidebar)">
              <NotePencilIcon weight="bold" className="size-3.5" />
            </span>
          </span>
          <div className="flex flex-col p-2">
            {CHANNELS.map((name) => (
              <span
                key={name}
                className={cn(
                  "flex h-7 items-center gap-1.5 rounded-md px-2",
                  name === CHANNEL ? "bg-(--slack-open) font-medium" : "opacity-70",
                )}
              >
                <HashIcon className="size-3.5 shrink-0" />
                {name}
              </span>
            ))}
          </div>
          <div className="flex flex-col px-2 opacity-70">
            {TEAM.map((person) => (
              <span key={person.name} className="flex h-7 items-center gap-1.5 px-2">
                <span className="mx-0.5 size-2.5 shrink-0 rounded-full bg-(--slack-online)" />
                {person.name}
              </span>
            ))}
          </div>
        </div>
        <div className="bg-popover flex min-w-0 flex-1 flex-col">
          <div className="flex h-9 shrink-0 items-center gap-1 border-b px-4">
            <HashIcon weight="bold" className="text-foreground size-3.5" />
            <span className="text-foreground text-sm font-semibold">{CHANNEL}</span>
            <Faces square />
          </div>
          <div className={cn("flex flex-col gap-4 pt-3 pl-4", gap)}>
            <Post
              face={<Person initial={ASKER.initial} tone={ASKER.tone} size="lg" square />}
              name={ASKER.name}
              time={ASKED_AT}
            >
              <p className="text-foreground text-xs leading-5">
                <span className="rounded-xs bg-(--slack-mention-fill) px-0.5 text-(--slack-mention)">
                  @{NAMES.bot}
                </span>{" "}
                {labels.toolsAsk}
              </p>
            </Post>
            <Post
              face={<Agent size="lg" />}
              name={NAMES.bot}
              time={ANSWERED_AT}
              tag={
                <span className="bg-muted text-muted-foreground rounded-xs px-1 text-xs font-medium">
                  {NAMES.app}
                </span>
              }
            >
              {children}
            </Post>
          </div>
        </div>
      </div>
    </ChatWindow>
  );
}

/** Teams: the app rail, the team's channels, then Sales' posts: Marko's post and the bot's reply in one card. */
function TeamsApp({ labels, children }: ChatAppProps) {
  const gap = useCardGap();
  return (
    <ChatWindow vars={TEAMS_UI}>
      <div className="bg-muted relative flex h-7 shrink-0 items-center px-3">
        <TrafficLights />
        <span className="bg-popover absolute inset-x-0 mx-auto flex h-5 w-56 items-center gap-1.5 rounded-md border px-2">
          <MagnifyingGlassIcon weight="bold" className="text-muted-foreground size-3" />
          <span className="bg-muted-foreground/30 h-1.5 w-14 rounded-full" />
        </span>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="bg-muted flex w-11 shrink-0 flex-col items-center gap-4 pt-1.5">
          <MicrosoftTeams className="size-5" />
          {TEAMS_RAIL.map(({ id, Icon }) => (
            <Icon
              key={id}
              weight={id === "teams" ? "fill" : "regular"}
              className={cn("size-4", id === "teams" ? "text-(--teams-brand)" : "text-muted-foreground")}
            />
          ))}
        </div>
        <div className="bg-accent flex w-28 shrink-0 flex-col border-r p-2 text-xs">
          <span className="text-foreground flex h-8 items-center gap-2 font-semibold">
            <span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-(--teams-brand) text-(--chat-on-button)">
              {NAMES.company.charAt(0)}
            </span>
            {NAMES.company}
          </span>
          {CHANNELS.map((name) => (
            <span
              key={name}
              className={cn(
                "flex h-7 items-center rounded-md px-2 capitalize",
                name === CHANNEL
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground",
              )}
            >
              {name}
            </span>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="bg-popover flex h-9 shrink-0 items-center gap-4 border-b px-4 text-xs">
            <span className="text-foreground text-sm font-semibold capitalize">{CHANNEL}</span>
            <span className="text-foreground flex h-full items-center border-y-2 border-transparent border-b-(--teams-brand) font-medium">
              {labels.teamsPosts}
            </span>
            <span className="text-muted-foreground">{labels.teamsFiles}</span>
          </div>
          <div className={cn("bg-accent flex flex-1 flex-col pt-3 pl-3", gap)}>
            <div className="bg-popover flex flex-col divide-y rounded-md border shadow-xs">
              <div className="p-2.5">
                <Post
                  face={
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-(--teams-face) text-xs font-semibold text-(--teams-face-ink)">
                      {ASKER.initial}
                    </span>
                  }
                  name={ASKER.name}
                  time={ASKED_AT}
                >
                  <p className="text-foreground text-xs leading-5">
                    <span className="font-semibold text-(--teams-brand)">{NAMES.bot}</span> {labels.toolsAsk}
                  </p>
                </Post>
              </div>
              <div className="p-2.5">
                <Post
                  face={
                    <span className="shrink-0" style={{ clipPath: TEAMS_BOT_SHAPE }}>
                      <Agent size="lg" />
                    </span>
                  }
                  name={NAMES.bot}
                  time={ANSWERED_AT}
                >
                  {children}
                </Post>
              </div>
            </div>
          </div>
        </div>
      </div>
    </ChatWindow>
  );
}

/** One message of a mail thread, folded to a line: who, how it starts, when. */
function FoldedMail({ face, name, time, text }: { face: ReactNode; name: string; time: string; text: string }) {
  return (
    <div className="flex h-10 items-center gap-2.5 text-xs">
      {face}
      <span className="text-foreground font-semibold">{name}</span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate">{text}</span>
      <span className="text-muted-foreground tabular-nums">{time}</span>
    </div>
  );
}

/**
 * Email: a mail app with the thread open. The first step opens Marko's email
 * to the agent's address with the agent's reply folded under it; the later
 * steps open the reply.
 */
function EmailApp({ labels, children }: ChatAppProps) {
  const gap = useCardGap();
  return (
    <ChatWindow vars={MAIL_UI} className="bg-(--mail-canvas)">
      <div className="relative flex h-9 shrink-0 items-center px-3">
        <TrafficLights />
        <span className="absolute inset-x-0 mx-auto flex h-6 w-64 items-center gap-2 rounded-full bg-(--mail-field) px-2.5">
          <MagnifyingGlassIcon weight="bold" className="text-muted-foreground size-3.5" />
          <span className="bg-muted-foreground/30 h-1.5 w-16 rounded-full" />
        </span>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-11 shrink-0 flex-col items-center gap-1">
          <span className="mb-2 flex size-8 items-center justify-center rounded-lg bg-(--mail-accent) text-(--mail-on-accent)">
            <PencilSimpleIcon weight="bold" className="size-4" />
          </span>
          {MAIL_RAIL.map(({ id, Icon }) => (
            <span
              key={id}
              className={cn(
                "flex h-6 w-8 items-center justify-center rounded-full",
                id === "inbox" ? "bg-(--mail-accent) text-(--mail-on-accent)" : "text-muted-foreground",
              )}
            >
              <Icon weight={id === "inbox" ? "fill" : "regular"} className="size-4" />
            </span>
          ))}
        </div>
        <div className={cn("bg-popover mr-2 flex min-w-0 flex-1 flex-col rounded-t-lg pl-4", gap)}>
          <span className="text-foreground pt-3 pb-1 text-base">{labels.toolsTitle}</span>
          <div className="flex flex-col divide-y">
            {children ? (
              <FoldedMail
                face={<Person initial={ASKER.initial} tone={ASKER.tone} />}
                name={ASKER.name}
                time={ASKED_AT}
                text={labels.toolsAsk}
              />
            ) : (
              <div className="py-2.5">
                <Post
                  face={<Person initial={ASKER.initial} tone={ASKER.tone} size="lg" />}
                  name={ASKER.name}
                  time={ASKED_AT}
                >
                  <span className="text-muted-foreground -mt-1 truncate text-xs">{labels.mailToAgent}</span>
                  <p className="text-foreground mt-1 text-xs leading-5">{labels.toolsAsk}</p>
                </Post>
              </div>
            )}
            {children ? (
              <div className="py-2.5">
                <Post face={<Agent size="lg" className="rounded-full" />} name={NAMES.bot} time={ANSWERED_AT}>
                  {children}
                </Post>
              </div>
            ) : (
              <FoldedMail
                face={<Agent className="rounded-full" />}
                name={NAMES.bot}
                time={ANSWERED_AT}
                text={labels.working}
              />
            )}
          </div>
        </div>
      </div>
    </ChatWindow>
  );
}

const CHAT_APPS = { slack: SlackApp, teams: TeamsApp, email: EmailApp } as const;
const CHAT_LOGOS = { slack: Slack, teams: MicrosoftTeams, email: Email } as const;

/** The thread, in Kortix: a session in the workspace's list, marked with the app it came from. */
function SessionCard({ channel, labels }: { channel: OnboardingArtChannel; labels: OnboardingArtLabels }) {
  const Logo = CHAT_LOGOS[channel];
  return (
    <Satellite box={{ ...CARD, y: 124 }} className="gap-1 p-2">
      <span className="text-muted-foreground flex h-6 items-center gap-2 px-1 text-xs">
        <ChatsCircleIcon weight="fill" className="size-3.5 shrink-0" />
        {labels.sessions}
      </span>
      <span className="bg-muted text-foreground flex h-8 items-center gap-2 rounded-md px-2 text-xs">
        <Agent size="sm" />
        <span className="min-w-0 flex-1 truncate">{labels.toolsTitle}</span>
        <Logo className="size-3.5 shrink-0" />
      </span>
      {["64%", "48%"].map((width) => (
        <span key={width} className="flex h-8 items-center gap-2 px-2">
          <span className="bg-muted size-5 shrink-0 rounded-sm" />
          <Bar width={width} />
        </span>
      ))}
    </Satellite>
  );
}

const DRAFT: DiffRow[] = [
  { sign: "+", text: "# Follow-ups" },
  { sign: "+", width: "78%" },
  { sign: "+", width: "56%" },
  { sign: "+", width: "70%" },
  { sign: "+", width: "44%" },
];

/** The change, in Kortix: the file the agent wrote, every line new. */
function DraftCard() {
  return (
    <Satellite box={{ ...CARD, y: 112 }} className="overflow-hidden p-0">
      <span className="text-foreground flex h-9 shrink-0 items-center gap-1.5 border-b px-3 text-xs">
        <FileTextIcon weight="fill" className="text-kortix-blue size-3.5 shrink-0" />
        {NAMES.followUps}
      </span>
      <div className="flex flex-col py-1 font-mono text-xs">
        {DRAFT.map((line, index) => (
          <DiffLine key={index} line={line} />
        ))}
      </div>
    </Satellite>
  );
}

/** The steps a thread is drawn on. */
type ThreadStep = "workspace" | "tools" | "work";

/** One thread, a step further on each screen: asked, worked on, delivered. */
function ThreadScene({
  step,
  channel,
  labels,
}: {
  step: ThreadStep;
  channel: OnboardingArtChannel;
  labels: OnboardingArtLabels;
}) {
  const App = CHAT_APPS[channel];
  switch (step) {
    case "workspace":
      return (
        <>
          <App labels={labels}>{channel === "email" ? null : <Working labels={labels} />}</App>
          <SessionCard channel={channel} labels={labels} />
        </>
      );
    case "tools":
      return (
        <>
          <App labels={labels}>
            <ToolCalls labels={labels} calls={THREAD_CALLS} />
          </App>
          <AppCatalog labels={labels} x={CARD.x} />
        </>
      );
    case "work":
      return (
        <>
          <App labels={labels}>
            <ChangeRequest channel={channel} labels={labels} />
          </App>
          <DraftCard />
        </>
      );
  }
}

const SCENES: Record<OnboardingArtKind, (props: { labels: OnboardingArtLabels }) => ReactNode> = {
  alone: AloneScene,
  workspace: WorkspaceScene,
  tools: ToolsScene,
  work: WorkScene,
  framework: FrameworkScene,
};

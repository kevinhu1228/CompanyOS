"use client";

import {
  connectorDerivedState,
  getDiscoverConnector,
  getSlackInstallation,
  getSlackMode,
  getWorkspaceModelPicker,
  listConnectors,
  setWorkspaceOnboardingComplete,
  setWorkspaceOnboardingProfile,
  type AdminConnector,
  type KortixProject,
  type OnboardingProfile,
  type OnboardingUseCase,
} from "@kortix/sdk";
import { contract, FRESHNESS, qk, useTeamsInstall } from "@kortix/sdk/react";
import {
  ArrowRightIcon,
  CalculatorIcon,
  CodeIcon,
  DotsThreeIcon,
  HandshakeIcon,
  type Icon,
  KeyIcon,
  LifebuoyIcon,
  MegaphoneIcon,
  PenNibIcon,
  RocketLaunchIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { POPULAR_SECTION } from "../../customize/connectors/catalog/connector-categories";
import { useCatalog } from "../../customize/connectors/catalog/use-catalog";
import { catalogEntryFromDiscover, type CatalogEntry } from "../../customize/connectors/catalog/catalog-entry";
import { appHref, appRefFromEntry } from "../../customize/connectors/connector-routes";
import { useTranslations } from "../../i18n";
import { StepNav } from "../../internal/auth/auth-primitives";
import { ConnectorLogo } from "../../internal/connector-logo/connector-logo";
import { MicrosoftTeams } from "../../internal/icons/microsoft-teams";
import { Slack } from "../../internal/icons/slack";
import { SolidCheckIcon } from "../../internal/icons/solid-check-icon";
import { cn } from "../../internal/lib/utils";
import { Alert, AlertActions, AlertDescription } from "../../primitives/alert";
import { Button } from "../../primitives/button";
import { Dialog, DialogPopup, DialogPortal } from "../../primitives/dialog";
import { KortixLogo } from "../../primitives/kortix-logo";
import Loading from "../../primitives/loading";
import { Skeleton } from "../../primitives/skeleton";
import { UiLink } from "../../providers/ui-provider";
import { isRunnableModel } from "../../session/models/model-availability";
import { ModelConnectionLayoutContext } from "../../session/models/model-connection-layout";
import { ConnectPlanRows } from "../../session/models/subscription-offer";
import { useModelConnectionGate } from "../../session/models/use-model-connection-gate";
import { flattenCatalog } from "../../session/models/use-workspace-model-gate";
import {
  connectApp,
  connectionSlugFor,
} from "../projects/onboarding/connect-app";
import {
  firstOnboardingStep,
  forgetSignupChannel,
  onboardingAppIds,
  pickOnboardingApps,
  profileToSave,
  readOnboardingProfile,
  readOnboardingChat,
  useCases,
  visibleOnboardingSteps,
  type OnboardingApp,
  type OnboardingChat,
  type OnboardingStep,
} from "./workspace-onboarding-steps";

/**
 * The guided setup of a new workspace, before its first chat: who the team is,
 * which model runs, which tools the agents reach. Every answer is a real write
 * that the wizard waits for; a step a person skips stays "Not connected", never
 * "Connected". Finishing stamps the workspace onboarded
 * (`PATCH /workspaces/:id/onboarding`), then `onFinished` opens the first chat.
 *
 * Completion is workspace-wide: the stamp ends the wizard for every member.
 * Answers already saved resume the wizard on any device.
 */
export function WorkspaceOnboardingWizard(props: {
  projectId: string;
  project: KortixProject;
  onFinished: () => void;
}) {
  return <WorkspaceOnboardingWizardState key={props.projectId} {...props} />;
}

function WorkspaceOnboardingWizardState({
  projectId,
  project,
  onFinished,
}: {
  projectId: string;
  project: KortixProject;
  onFinished: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const savedProfile = readOnboardingProfile(project);
  const [step, setStep] = useState<OnboardingStep>(() =>
    firstOnboardingStep(savedProfile),
  );
  // The team chat `/signup` heard about. The browser holds it, so the server
  // render reads none and the client fills it in.
  const chat = useSyncExternalStore(noSubscription, readOnboardingChat, noChat);

  const models = useWorkspaceModels(projectId);
  const apps = useWorkspaceApps(projectId);
  const finish = useFinish(projectId, onFinished);

  const steps = visibleOnboardingSteps({
    current: step,
    modelReady: models.ready > 0,
    chat,
  });
  const index = steps.indexOf(step);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) headingRef.current?.focus();
  }, [step]);
  const go = (next: OnboardingStep) => {
    moved.current = true;
    setStep(next);
  };
  const progress = (current: number) =>
    t("progress", { current: current + 1, total: steps.length });
  const next = () => go(steps[Math.min(index + 1, steps.length - 1)]);

  // The model step can be reached before the model read lands: a saved
  // profile resumes on it, and a profile save that started before the read
  // advances with the step list of that moment. The first time the step shows
  // with the read settled, a runnable model skips it. A model connected later,
  // on the step, shows as ready and waits for Continue.
  const [modelChecked, setModelChecked] = useState(false);
  if (!modelChecked && step === "model" && !models.loading) {
    setModelChecked(true);
    if (models.ready > 0) setStep(chat ? "chat" : "apps");
  }

  const chatName = chat === "teams" ? t("chat.teams") : "Slack";
  const title =
    step === "chat" ? t("chat.title", { channel: chatName }) : t(`${step}.title`);
  // The question says enough on its own; the other steps say why they ask.
  const description = step === "profile" ? null : t(`${step}.description`);

  return (
    // A full-screen modal over the whole app: setup is the one thing to do,
    // so nothing else (sidebar, composer) competes with it. It closes only by
    // finishing; Escape and outside clicks do nothing.
    <Dialog open modal>
      <DialogPortal>
        <DialogPopup
          aria-labelledby={headingId}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="bg-background fixed inset-0 z-50 flex flex-col overflow-y-auto outline-none"
          data-testid="workspace-onboarding"
        >
          <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-5">
            <KortixLogo size={20} variant="icon" className="text-foreground" />
            <StepNav
              className="w-40 sm:w-56"
              current={index}
              total={steps.length}
              label={progress(index)}
              stepLabel={progress}
              onSelect={(target) => go(steps[target])}
              disabled={finish.busy}
            />
          </header>
          {/* The step sits in the middle of the screen; a long step scrolls
              the whole modal instead of pushing the header off. */}
          <main className="flex flex-1 flex-col items-center justify-center px-6 pt-6 pb-20">
            <div className="flex w-full max-w-md flex-col">
              <h1
                id={headingId}
                ref={headingRef}
                tabIndex={-1}
                className="text-foreground text-center text-2xl font-medium tracking-tight text-balance outline-none"
              >
                {title}
              </h1>
              {description ? (
                <p className="text-muted-foreground mt-2 text-center text-sm text-pretty">
                  {description}
                </p>
              ) : null}
        <div className="mt-8">
          {step === "profile" ? (
            <ProfileStep
              projectId={projectId}
              saved={savedProfile}
              onSaved={next}
            />
          ) : step === "model" ? (
            <ModelStep projectId={projectId} models={models} onNext={next} />
          ) : step === "chat" ? (
            <ChatStep
              projectId={projectId}
              chat={chat ?? "slack"}
              apps={apps}
              onNext={next}
            />
          ) : (
            <AppsStep
              projectId={projectId}
              useCase={savedProfile.use_case}
              apps={apps}
              finish={finish}
            />
          )}
        </div>
            </div>
          </main>
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}

/** The stored chat never changes while the wizard is open. */
const noSubscription = () => () => {};
const noChat = (): OnboardingChat | null => null;

type FinishView = {
  run: () => Promise<void>;
  busy: boolean;
  error: string | null;
};

/**
 * Stamps the workspace onboarded, then opens it. Waited for: the wizard leaves
 * only once the server holds the stamp, so a refused write keeps the person on
 * the step with the reason.
 */
function useFinish(projectId: string, onFinished: () => void): FinishView {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await setWorkspaceOnboardingComplete(projectId, true);
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      forgetSignupChannel();
      onFinished();
    } catch (cause) {
      setError(t("finish.failed", { reason: errorText(cause) }));
      setBusy(false);
    }
  };
  return { run, busy, error };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A step's actions, stacked: the one forward action full width, a quiet
 * secondary (Skip) under it. Back lives in the step navigation above the
 * heading, never here.
 */
function StepActions({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mt-8 flex flex-col items-center gap-2", className)}>
      {children}
    </div>
  );
}

/** The quiet way past an optional step. */
function SkipButton({
  onClick,
  disabled = false,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      className="text-muted-foreground hover:text-foreground hit-area-2 no-underline hover:no-underline"
      disabled={disabled}
      onClick={onClick}
    >
      {t("skip")}
    </Button>
  );
}

/** Each use case's mark in the one-click list. */
const USE_CASE_ICONS: Record<OnboardingUseCase, Icon> = {
  founder: RocketLaunchIcon,
  engineering: CodeIcon,
  product_design: PenNibIcon,
  sales: HandshakeIcon,
  marketing: MegaphoneIcon,
  support: LifebuoyIcon,
  finance_ops: CalculatorIcon,
  hr_recruiting: UsersThreeIcon,
  other: DotsThreeIcon,
};

/**
 * One question, one click: the pick is saved and the wizard moves on. The
 * answer is saved with the workspace; skipping is fine.
 */
function ProfileStep({
  projectId,
  saved,
  onSaved,
}: {
  projectId: string;
  saved: OnboardingProfile;
  onSaved: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState<OnboardingUseCase | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pick = async (useCase: OnboardingUseCase) => {
    if (saving) return;
    setSaving(useCase);
    setError(null);
    try {
      // The answer is saved before the step moves on, and the cache takes the
      // server's copy, so a reload resumes from what the server holds.
      const updated = await setWorkspaceOnboardingProfile(
        projectId,
        profileToSave({ use_case: useCase, use_case_note: "", company_domain: "" }),
      );
      // A read already in flight would land after this and put the old row back.
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      onSaved();
    } catch (cause) {
      setError(t("profile.saveFailed", { reason: errorText(cause) }));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div
        role="group"
        aria-label={t("profile.title")}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        {useCases.map((id) => {
          const Mark = USE_CASE_ICONS[id];
          return (
            <button
              key={id}
              type="button"
              aria-pressed={saved.use_case === id}
              aria-busy={saving === id || undefined}
              disabled={saving !== null}
              onClick={() => void pick(id)}
              className={cn(
                "bg-popover text-foreground hover:bg-accent flex h-12 items-center gap-3 rounded-md border px-4 text-left text-sm transition-colors duration-fast disabled:opacity-60",
                "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                saved.use_case === id && "border-foreground",
              )}
            >
              {saving === id ? (
                <Loading className="size-4 shrink-0" />
              ) : (
                <Mark className="text-muted-foreground size-4 shrink-0" />
              )}
              <span className="min-w-0 truncate">{t(`useCases.${id}`)}</span>
            </button>
          );
        })}
      </div>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <StepActions>
        <SkipButton disabled={saving !== null} onClick={onSaved} />
      </StepActions>
    </div>
  );
}

type ModelsView = {
  loading: boolean;
  failed: boolean;
  ready: number;
  retry: () => void;
};

/**
 * How many models this viewer can run, from the model list the composer reads.
 * Not the workspace gate's open/blocked verdict: that is a navigation policy,
 * and it can open on a remembered or failed read.
 */
function useWorkspaceModels(projectId: string): ModelsView {
  const query = useQuery({
    queryKey: qk.project.modelPicker(projectId),
    queryFn: () => getWorkspaceModelPicker(projectId),
    ...contract("config"),
    retry: false,
    // A model connected in the provider dialog or in another tab shows up here.
    refetchInterval: (current) =>
      current.state.data &&
      !flattenCatalog(current.state.data).some(isRunnableModel)
        ? 10_000
        : false,
  });
  return {
    loading: query.isLoading,
    failed: query.isError,
    ready: query.data
      ? flattenCatalog(query.data).filter(isRunnableModel).length
      : 0,
    retry: () => void query.refetch(),
  };
}

function ModelStep({
  projectId,
  models,
  onNext,
}: {
  projectId: string;
  models: ModelsView;
  onNext: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const { openConnectProvider, modal } = useModelConnectionGate(undefined, {
    projectId,
  });
  return (
    <div className="flex flex-col gap-5">
      {modal}
      {models.loading ? (
        <Skeleton className="h-12 w-full" />
      ) : models.failed ? (
        <Alert variant="destructive">
          <AlertDescription>{t("model.readFailed")}</AlertDescription>
          <AlertActions>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={models.retry}
            >
              {t("tryAgain")}
            </Button>
          </AlertActions>
        </Alert>
      ) : models.ready > 0 ? (
        <div className="bg-popover flex items-center gap-3 rounded-md border px-3 py-3 text-sm">
          <StatusMark done />
          <span className="text-foreground">
            {t("model.ready", { count: models.ready })}
          </span>
        </div>
      ) : (
        <>
          <ModelConnectionLayoutContext.Provider value="above">
            <ConnectPlanRows
              projectId={projectId}
              dismissible={false}
              className="sm:grid-cols-1"
            />
          </ModelConnectionLayoutContext.Provider>
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full gap-1.5"
            onClick={() => openConnectProvider("providers")}
          >
            <KeyIcon className="size-4 shrink-0" />
            {t("model.addKey")}
          </Button>
        </>
      )}
      <StepActions>
        {models.ready > 0 ? (
          <Button
            type="button"
            size="lg"
            className="hit-area-y-1 w-full gap-1.5"
            onClick={onNext}
          >
            {t("continue")}
            <ArrowRightIcon className="size-4 shrink-0" />
          </Button>
        ) : (
          <SkipButton onClick={onNext} />
        )}
      </StepActions>
    </div>
  );
}

/** A Teams install the bot can answer in: published, or one that never publishes. */
function teamsLive(
  install: { publishState?: string | null } | null | undefined,
): boolean {
  return Boolean(install) && (install?.publishState == null || install.publishState === "published");
}

/**
 * The team chat `/signup` was told about. Adding Kortix to it is the step's
 * one main action; the install runs in a new tab, and the step reads the
 * server's install when the person comes back, so a skipped step never reads
 * "Connected".
 */
function ChatStep({
  projectId,
  chat,
  apps,
  onNext,
}: {
  projectId: string;
  chat: OnboardingChat;
  apps: AppsView;
  onNext: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const teams = useTeamsInstall(chat === "teams" ? projectId : null);
  const refetchTeams = teams.refetch;
  useEffect(() => {
    if (chat !== "teams") return;
    const onFocus = () => void refetchTeams();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [chat, refetchTeams]);

  const done = chat === "slack" ? apps.slackInstalled : teamsLive(teams.data);
  const brand = chat === "teams" ? "Teams" : "Slack";
  // Slack's one-click install where this server has the Slack app; otherwise
  // the Channels page, which holds every other way to connect.
  const installUrl = chat === "slack" ? apps.slackInstallUrl : null;
  const label = installUrl
    ? t("chat.add", { channel: brand })
    : t("chat.setUp", { channel: brand });
  const Mark = chat === "teams" ? MicrosoftTeams : Slack;
  const name = chat === "teams" ? t("chat.teams") : "Slack";

  if (done) {
    return (
      <>
        <ul>
          <AppRow
            logo={
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center">
                <Mark className="size-5" />
              </span>
            }
            name={name}
            meta={t("chat.meta")}
            done
            action={null}
          />
        </ul>
        <StepActions>
          <Button type="button" size="lg" className="hit-area-y-1 w-full gap-1.5" onClick={onNext}>
            {t("continue")}
            <ArrowRightIcon className="size-4 shrink-0" />
          </Button>
        </StepActions>
      </>
    );
  }

  return (
    <StepActions className="mt-0">
      <Button asChild size="lg" className="hit-area-y-1 w-full gap-2">
        {installUrl ? (
          <a href={installUrl} target="_blank" rel="noopener noreferrer">
            <Mark className="size-4 shrink-0" />
            {label}
          </a>
        ) : (
          <UiLink
            href={`/workspaces/${projectId}/admin/connectors?scope=channels`}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Mark className="size-4 shrink-0" />
            {label}
          </UiLink>
        )}
      </Button>
      <SkipButton onClick={onNext} />
    </StepActions>
  );
}

type AppsView = {
  loading: boolean;
  failed: boolean;
  connectors: AdminConnector[];
  slackInstalled: boolean;
  slackInstallUrl: string | null;
  refresh: () => void;
};

/** The workspace's connectors and its Slack install, from the Customize pages' cache entries. */
function useWorkspaceApps(projectId: string): AppsView {
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract(FRESHNESS.connectors),
    refetchOnWindowFocus: true,
  });
  const slackInstall = useQuery({
    queryKey: ["channels", "slack-install", projectId],
    queryFn: () => getSlackInstallation(projectId),
    // The install runs in another tab: the return to this one must read it,
    // whatever the host's default staleness.
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const slackMode = useQuery({
    queryKey: ["channels", "slack-mode", projectId],
    queryFn: () => getSlackMode(projectId),
  });
  const connectors = connectorsQuery.data?.connectors ?? [];
  const slackInstalled = Boolean(slackInstall.data);
  return {
    loading: connectorsQuery.isLoading || slackInstall.isLoading,
    failed: connectorsQuery.isError || slackInstall.isError,
    connectors,
    slackInstalled,
    slackInstallUrl: slackMode.data?.oauth_available
      ? slackMode.data.install_url
      : null,
    refresh: () => {
      void connectorsQuery.refetch();
      void slackInstall.refetch();
    },
  };
}

function connectorState(
  connector: AdminConnector | undefined,
): "connected" | "missing" | "needs_account" {
  if (!connector) return "missing";
  const state = connectorDerivedState(connector);
  return state === "connected" ||
    (state === null && connector.status === "active")
    ? "connected"
    : "needs_account";
}

/** Team chats have their own step (from `/signup`) and their own page: never a tool row. */
const CHAT_APPS = new Set(["slack", "microsoft-teams", "microsoftteams", "teams", "telegram", "discord", "whatsapp"]);
/** How many apps the step offers. More is one link away. */
const APP_COUNT = 6;

/**
 * The apps of the use case the person chose on the first step, then the
 * catalogue's popular ones, each connected in place from its own row. A row
 * reads "Connected" only from the server's installed profile of that app,
 * matched by kind, never from a profile that only shares its name.
 */
function AppsStep({ projectId, useCase, apps, finish }: {
  projectId: string;
  /** The first step's answer. Without one the step lists the popular apps. */
  useCase: OnboardingUseCase | undefined;
  apps: AppsView;
  /** The step's one forward action opens the workspace through this. */
  finish: FinishView;
}) {
  const t = useTranslations("workspaceOnboarding");
  const catalog = useCatalog(projectId, "", { enabled: true });
  const popular = catalog.sections.find((section) => section.key === POPULAR_SECTION)?.items;
  // An app the catalogue does not serve to this workspace drops out, and a
  // popular app takes its row.
  const forUseCase = useQueries({
    queries: onboardingAppIds(useCase).map((id) => ({
      queryKey: ["onboarding-app", projectId, id],
      queryFn: () => getDiscoverConnector(projectId, id),
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });
  const loading = catalog.isLoading || forUseCase.some((query) => query.isPending);
  const offered = (entries: CatalogEntry[]) =>
    entries
      .filter((entry) => entry.connector.kind !== "kortix" && !CHAT_APPS.has(entry.slug.toLowerCase()))
      .map((entry) => ({ id: entry.key, entry }));
  const shown = pickOnboardingApps(
    offered(forUseCase.flatMap((query) => (query.data?.item ? [catalogEntryFromDiscover(query.data.item)] : []))),
    offered(popular?.length ? popular : catalog.entries),
    APP_COUNT,
  ).map(({ entry }) => entry);
  const installedDetails = useQueries({
    queries: shown.map((entry) => ({
      queryKey: ["onboarding-installed", projectId, entry.connector.id, apps.connectors],
      queryFn: () => getDiscoverConnector(projectId, entry.connector.id),
      staleTime: 0,
    })),
  });
  const [connecting, setConnecting] = useState<string | null>(null);
  const [failures, setFailures] = useState<Record<string, string>>({});
  // The connector slug a first attempt chose, so a retry reuses the connector
  // it created instead of adding a second one.
  const chosenSlugs = useRef<Record<string, string>>({});

  // The server's installed profiles of an app (refreshed by connector
  // changes), matched by kind: never a profile that only shares its name.
  const installedConnectors = (entry: CatalogEntry, index: number) => {
    const installed = installedDetails[index]?.data?.installed ?? entry.connector.installed ?? [];
    return apps.connectors.filter((connector) =>
      connector.provider === entry.connector.kind && installed.includes(connector.slug));
  };

  const connect = (app: OnboardingApp, existing: AdminConnector | undefined) => {
    if (connecting) return;
    const slug =
      existing?.slug ??
      connectionSlugFor(
        app,
        chosenSlugs.current[app.slug],
        apps.connectors.map((connector) => connector.slug),
      );
    chosenSlugs.current[app.slug] = slug;
    setConnecting(app.slug);
    setFailures(({ [app.slug]: _dropped, ...rest }) => rest);
    connectApp(
      {
        projectId,
        app: { slug: app.slug, name: app.name, provider: "composio" },
        connectorSlug: slug,
        created: Boolean(existing),
      },
      undefined,
      apps.refresh,
    )
      .catch((cause: unknown) => {
        const message = errorText(cause);
        // Closing the popup is the person changing their mind, not a failure.
        if (!/popup closed/i.test(message))
          setFailures((current) => ({ ...current, [app.slug]: message }));
      })
      .finally(() => {
        setConnecting(null);
        apps.refresh();
      });
  };

  return (
    <>
      {apps.failed || catalog.isError ? (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{t("apps.readFailed")}</AlertDescription>
          <AlertActions>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                apps.refresh();
                catalog.refetch();
              }}
            >
              {t("tryAgain")}
            </Button>
          </AlertActions>
        </Alert>
      ) : null}
      {loading ? (
        <div aria-label={t("apps.loading")} className="flex flex-col gap-2">
          {Array.from({ length: APP_COUNT }, (_, position) => (
            <Skeleton key={position} className="h-14 w-full" />
          ))}
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {shown.map((entry, index) => {
            const app = entry.connector.composio ?? entry;
            const managed = entry.connector.kind === "composio";
            const installed = installedConnectors(entry, index);
            const done = installed.some((connector) => connectorState(connector) === "connected");
            return (
              <AppRow
                key={entry.key}
                name={entry.name}
                meta={entry.description ?? ""}
                logo={<ConnectorLogo source={{ icon: entry.icon }} size="md" />}
                done={done}
                error={failures[app.slug]}
                action={
                  managed ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={connecting !== null}
                      aria-busy={connecting === app.slug || undefined}
                      aria-label={t("apps.connectName", { name: entry.name })}
                      onClick={() => connect(app, installed[0])}
                    >
                      {connecting === app.slug ? <Loading className="size-4 shrink-0" /> : null}
                      {t("apps.connect")}
                    </Button>
                  ) : (
                    <Button asChild variant="outline" size="sm">
                      <UiLink
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={t("apps.connectName", { name: entry.name })}
                        href={appHref(projectId, appRefFromEntry(entry))}
                      >
                        {t("apps.connect")}
                      </UiLink>
                    </Button>
                  )
                }
              />
            );
          })}
        </ul>
      )}
      <UiLink
        href={`/workspaces/${projectId}/admin/connectors`}
        className="text-muted-foreground hover:text-foreground mx-auto mt-4 block w-fit text-sm transition-colors duration-fast"
      >
        {t("apps.browse")}
      </UiLink>
      {finish.error ? (
        <Alert variant="destructive" className="mt-4">
          <AlertDescription>{finish.error}</AlertDescription>
        </Alert>
      ) : null}
      <StepActions>
        <Button
          type="button"
          size="lg"
          className="hit-area-y-1 w-full gap-1.5"
          disabled={finish.busy}
          aria-busy={finish.busy || undefined}
          onClick={() => void finish.run()}
        >
          {finish.busy ? <Loading className="size-4 shrink-0" /> : null}
          {t("finish.cta")}
          {finish.busy ? null : <ArrowRightIcon className="size-4 shrink-0" />}
        </Button>
      </StepActions>
    </>
  );
}

function AppRow({
  logo,
  name,
  meta,
  done,
  error,
  action,
}: {
  logo: React.ReactNode;
  name: string;
  meta: string;
  done: boolean;
  error?: string;
  action: React.ReactNode;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <li className="bg-popover flex items-center gap-3 rounded-lg border px-3 py-2.5">
      {logo}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-foreground truncate text-sm font-medium">{name}</span>
        {error || meta ? (
          <span
            role={error ? "alert" : undefined}
            className={cn(
              "truncate text-xs",
              error ? "text-kortix-red" : "text-muted-foreground",
            )}
            title={error ?? meta}
          >
            {error ?? meta}
          </span>
        ) : null}
      </div>
      {done ? (
        <span role="status" className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
          <StatusMark done />
          {t("connected")}
        </span>
      ) : (
        action
      )}
    </li>
  );
}

/** Done: the green check. Not done: an empty dashed ring, never a check. */
function StatusMark({ done }: { done: boolean }) {
  return done ? (
    <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
  ) : (
    <span
      aria-hidden
      className="border-muted-foreground size-4 shrink-0 rounded-full border border-dashed"
    />
  );
}

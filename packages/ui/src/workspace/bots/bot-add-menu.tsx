'use client';

import type { Artifact, ProjectGoal } from '@kortix/sdk';
import { useArtifacts, useFeatureFlag, useProjectApps, useProjectGoals } from '@kortix/sdk/react';
import {
  CardsThreeIcon,
  GitPullRequestIcon,
  GlobeSimpleIcon,
  HardDrivesIcon,
  LightningIcon,
  PlugsConnectedIcon,
  PlusIcon,
  TargetIcon,
  TimerIcon,
  UploadSimpleIcon,
  XIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useCallback, useSyncExternalStore, type ReactNode } from 'react';

import { AppIcon } from '../../apps/app-icon';
import { gridApps } from '../../apps/app-shared';
import { useTranslations } from '../../i18n';
import { goalHref, goalIconState, GoalStatusIcon } from '../../internal/goals/goal-meta';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { openInChatSidePanel } from '../../internal/stores/chat-side-panel-store';
import { adminPath, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { KIND_GLYPH, artifactKindOf } from '../../primitives/kind-glyphs';
import { useUiRouter } from '../../providers/ui-provider';
import { useArtifactCreate } from '../sidebar/footer/project-apps-nav';

/** How many existing items one submenu lists: the newest. The rest are one row away ("All …"). */
const LISTED = 6;

/** A thing kept beside Chat in the Agent's bar. `href` is the page that shows it. */
export interface BotTab {
  kind: 'artifact' | 'app' | 'goal' | 'page';
  id: string;
  label: string;
  href: string;
}

const tabsKey = (projectId: string, botId: string) => `kortix:bot-tabs:${projectId}:${botId}`;
const TABS_EVENT = 'kortix:bot-tabs';
const NO_TABS: readonly BotTab[] = [];
/** The parsed list per stored string: `useSyncExternalStore` needs one stable value per state. */
const parsed = new Map<string, readonly BotTab[]>(); // replica-local: a parse cache of this tab's own localStorage.

function readTabs(key: string): readonly BotTab[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return NO_TABS;
  }
  if (!raw) return NO_TABS;
  const known = parsed.get(raw);
  if (known) return known;
  let tabs: readonly BotTab[] = NO_TABS;
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) tabs = value.filter((tab): tab is BotTab => !!tab && typeof tab.id === 'string' && typeof tab.label === 'string' && typeof tab.href === 'string');
  } catch {
    // A value this version did not write reads as no tabs.
  }
  parsed.set(raw, tabs);
  return tabs;
}

function subscribeTabs(onChange: () => void) {
  window.addEventListener(TABS_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(TABS_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

/**
 * The things a person keeps beside Chat for one Agent. Kept in this browser, per Agent: the
 * Agent has no stored field for them yet.
 */
export function useBotTabs(projectId: string, botId: string) {
  const key = tabsKey(projectId, botId);
  const tabs = useSyncExternalStore(
    subscribeTabs,
    () => readTabs(key),
    () => NO_TABS,
  );
  const write = useCallback(
    (next: readonly BotTab[]) => {
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Storage off: nothing is kept.
      }
      window.dispatchEvent(new Event(TABS_EVENT));
    },
    [key],
  );
  const add = useCallback(
    (tab: BotTab) => {
      const current = readTabs(key);
      if (!current.some((kept) => kept.kind === tab.kind && kept.id === tab.id)) write([...current, tab]);
    },
    [key, write],
  );
  const remove = useCallback((tab: Pick<BotTab, 'kind' | 'id'>) => write(readTabs(key).filter((kept) => kept.kind !== tab.kind || kept.id !== tab.id)), [key, write]);
  return { tabs, add, remove };
}

const TAB = 'duration-fast flex h-[26px] min-w-0 items-center gap-1.5 rounded-lg px-2 text-sm outline-none transition-colors select-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * Chat and the kept things, as tabs after the Agent's name. Chat is the page itself; a kept
 * artifact opens beside the chat, an App or a goal opens its own page. Drawn only once
 * something is kept: Chat alone is not a choice.
 */
export function BotTabs({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('botPage.add');
  const router = useUiRouter();
  const { tabs, remove } = useBotTabs(projectId, botId);
  if (tabs.length === 0) return null;
  return (
    <nav aria-label={t('tabsLabel')} className="flex min-w-0 items-center gap-0.5">
      <span aria-current="page" className={cn(TAB, 'bg-active text-foreground shrink-0 font-medium')}>
        {t('chat')}
      </span>
      {tabs.map((tab) => (
        <span key={`${tab.kind}:${tab.id}`} className="group/tab relative flex min-w-0 items-center">
          <button
            type="button"
            title={tab.label}
            onClick={() => {
              if (tab.kind === 'artifact' && openInChatSidePanel({ kind: 'artifact', url: tab.href })) return;
              router.push(tab.href);
            }}
            className={cn(TAB, 'text-muted-foreground hover:bg-hover hover:text-foreground max-w-40 group-hover/tab:pe-6 group-focus-within/tab:pe-6')}
          >
            <span className="truncate">{tab.label}</span>
          </button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('remove', { name: tab.label })}
            onClick={() => remove(tab)}
            className="text-muted-foreground absolute end-0.5 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"
          >
            <XIcon />
          </Button>
        </span>
      ))}
    </nav>
  );
}

/**
 * The "+" after the Agent's name: Artifacts, Apps and Goals in one menu. Each opens a list:
 * make a new one, keep an existing one as a tab beside Chat, or open the whole page. Only what
 * the workspace has and the viewer may do is listed.
 */
export function BotAddMenu({ projectId, botId, canConfigure }: { projectId: string; botId: string; /** The viewer may change this Agent: its Skills, Triggers and Connectors pages are offered. */ canConfigure: boolean }) {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const tGoals = useTranslations('goals');
  const tArtifacts = useTranslations('artifacts');
  const router = useUiRouter();
  const { add } = useBotTabs(projectId, botId);
  const artifactsHref = uiRoutes().artifacts(projectId);
  const appsHref = uiRoutes().apps(projectId);
  const goalsHref = uiRoutes().goals(projectId);
  const goalsOn = useFeatureFlag(projectId, 'goals').enabled === true;
  // The workspace's other pages, each one row: picking one keeps it as a tab.
  const pages: { id: string; label: string; href: string | null; icon: Icon }[] = [
    { id: 'drive', label: t('drive'), href: uiRoutes().drive?.(projectId) ?? null, icon: HardDrivesIcon },
    { id: 'review', label: t('review'), href: uiRoutes().review?.(projectId) ?? null, icon: GitPullRequestIcon },
    ...(canConfigure
      ? [
          { id: 'skills', label: t('skills'), href: adminPath(projectId, 'skills'), icon: LightningIcon },
          { id: 'triggers', label: t('triggers'), href: adminPath(projectId, 'triggers'), icon: TimerIcon },
          { id: 'connectors', label: t('connectors'), href: adminPath(projectId, 'connectors'), icon: PlugsConnectedIcon },
        ]
      : []),
  ];
  return (
    <DropdownMenu>
      <Hint side="bottom" label={t('label')}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t('label')} className="text-muted-foreground hover:text-foreground shrink-0">
            <PlusIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="start">
        {artifactsHref ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <CardsThreeIcon /> {tArtifacts('title')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <ArtifactRows projectId={projectId} href={artifactsHref} go={router.push} onKeep={add} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {appsHref ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <GlobeSimpleIcon /> {tApps('tabs.app')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <AppRows projectId={projectId} href={appsHref} go={router.push} onKeep={add} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {goalsOn && goalsHref ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <TargetIcon /> {tGoals('title')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <GoalRows projectId={projectId} href={goalsHref} go={router.push} onKeep={add} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        <DropdownMenuSeparator />
        {pages.map((page) =>
          page.href ? (
            <DropdownMenuItem key={page.id} onSelect={() => add({ kind: 'page', id: page.id, label: page.label, href: page.href as string })}>
              <page.icon /> {page.label}
            </DropdownMenuItem>
          ) : null,
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface RowsProps {
  projectId: string;
  /** The page that lists them all. */
  href: string;
  go: (to: string) => void;
  onKeep: (tab: BotTab) => void;
}

/** A submenu's existing items, between its create rows and its "All …" row. Nothing while it loads or is empty. */
function Kept({ children }: { children: ReactNode[] }) {
  if (children.length === 0) return null;
  return (
    <>
      {children}
      <DropdownMenuSeparator />
    </>
  );
}

function ArtifactRows({ projectId, href, go, onKeep }: RowsProps) {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const make = useArtifactCreate(projectId, go);
  const artifacts = useArtifacts(projectId, { scope: 'all' });
  const listed = (artifacts.data ?? []).slice(0, LISTED);
  const Doc = KIND_GLYPH.doc;
  const Sheet = KIND_GLYPH.sheet;
  const Deck = KIND_GLYPH.slides;
  return (
    <>
      {make.allowed ? (
        <>
          <DropdownMenuItem onSelect={() => void make.newDoc()} disabled={make.pending}>
            <Doc /> {t('new', { kind: tApps('kind.doc') })}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void make.newSheet()} disabled={make.pending}>
            <Sheet /> {t('new', { kind: tApps('kind.sheet') })}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => go(`${href}?create=deck`)} disabled={make.pending}>
            <Deck /> {t('new', { kind: tApps('kind.slides') })}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => go(`${href}?create=import`)}>
            <UploadSimpleIcon /> {t('import')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      <Kept>
        {listed.map((artifact: Artifact) => {
          const Glyph = KIND_GLYPH[artifactKindOf(artifact)];
          return (
            <DropdownMenuItem
              key={artifact.artifact_id}
              onSelect={() => onKeep({ kind: 'artifact', id: artifact.artifact_id, label: artifact.title, href: `${href}/${encodeURIComponent(artifact.artifact_id)}` })}
            >
              <Glyph /> <span className="max-w-56 truncate">{artifact.title}</span>
            </DropdownMenuItem>
          );
        })}
      </Kept>
      <DropdownMenuItem onSelect={() => go(href)}>
        <CardsThreeIcon /> {t('all')}
      </DropdownMenuItem>
    </>
  );
}

function AppRows({ projectId, href, go, onKeep }: RowsProps) {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const apps = useProjectApps(projectId);
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  const canStart = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  const listed = (apps.data ? gridApps(apps.data, canAdmin) : []).slice(0, LISTED);
  return (
    <>
      {canStart ? (
        <>
          <DropdownMenuItem onSelect={() => go(`${uiRoutes().project(projectId)}/apps/new`)}>
            <PlusIcon /> {t('new', { kind: tApps('kind.app') })}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      <Kept>
        {listed.map((app) => (
          <DropdownMenuItem key={app.app_id} onSelect={() => onKeep({ kind: 'app', id: app.app_id, label: app.name, href: `${href}?app=${encodeURIComponent(app.app_id)}` })}>
            <AppIcon app={app} /> <span className="max-w-56 truncate">{app.name}</span>
          </DropdownMenuItem>
        ))}
      </Kept>
      <DropdownMenuItem onSelect={() => go(href)}>
        <GlobeSimpleIcon /> {t('all')}
      </DropdownMenuItem>
    </>
  );
}

function GoalRows({ projectId, href, go, onKeep }: RowsProps) {
  const t = useTranslations('botPage.add');
  const goals = useProjectGoals(projectId);
  const listed = (goals.data ?? []).slice(0, LISTED);
  return (
    <>
      <DropdownMenuItem onSelect={() => go(`${href}?new=1`)}>
        <PlusIcon /> {t('newGoal')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <Kept>
        {listed.flatMap((goal: ProjectGoal) => {
          const to = goalHref(projectId, goal);
          if (!to) return [];
          return [
            <DropdownMenuItem key={goal.goalId} onSelect={() => onKeep({ kind: 'goal', id: goal.goalId, label: goal.record.title, href: to })}>
              <GoalStatusIcon state={goalIconState(goal)} /> <span className="max-w-56 truncate">{goal.record.title}</span>
            </DropdownMenuItem>,
          ];
        })}
      </Kept>
      <DropdownMenuItem onSelect={() => go(href)}>
        <TargetIcon /> {t('all')}
      </DropdownMenuItem>
    </>
  );
}

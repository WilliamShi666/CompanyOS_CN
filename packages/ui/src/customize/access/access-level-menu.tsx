'use client';

/**
 * The access an agent has to one account: the workspace's rules, Read access,
 * Full access, or its own rules (Customize…: Allow, Ask or Block per tool). To
 * give an account it is a split button ("+ Read access" and a menu); for a
 * given account it is a menu that names the current level.
 */

import { CaretDownIcon, CheckIcon, PlusIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { humanizeToolName } from '../connectors/tools/tool-groups';
import type { AccessLevel } from './access-level';

type Preset = Exclude<AccessLevel, 'custom'> | 'base';

/** One choice: its name, and a line on what it does. */
function LevelItem({ label, help, checked, onSelect }: { label: string; help: string; checked: boolean; onSelect: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect} className="items-start">
      <span className="min-w-0 flex-1">
        <span className="block">{label}</span>
        <span className="text-muted-foreground block text-xs text-pretty">{help}</span>
      </span>
      {checked ? <CheckIcon className="mt-0.5 size-4 shrink-0" /> : null}
    </DropdownMenuItem>
  );
}

function LevelItems({ value, onPick, onCustomize }: { value: AccessLevel | 'base' | null; onPick: (level: Preset) => void; onCustomize: () => void }) {
  const t = useTranslations('agentConnections');
  const tSets = useTranslations('connectorPolicySets');
  return (
    <>
      <LevelItem label={tSets('baseRules')} help={t('levelDefaultHelp')} checked={value === 'base'} onSelect={() => onPick('base')} />
      <LevelItem label={t('readAccess')} help={t('levelReadHelp')} checked={value === 'read'} onSelect={() => onPick('read')} />
      <LevelItem label={t('fullAccess')} help={t('levelFullHelp')} checked={value === 'full'} onSelect={() => onPick('full')} />
      <DropdownMenuSeparator />
      <LevelItem label={t('customize')} help={t('levelCustomHelp')} checked={value === 'custom'} onSelect={onCustomize} />
    </>
  );
}

/** "+ Read access ▾": gives the account at once, or at the level picked. */
export function GiveAccessButton({
  label,
  onPick,
  onCustomize,
  disabled,
}: {
  /** The account, for the accessible name. */
  label: string;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations('agentConnections');
  return (
    <ButtonGroup>
      <Button variant="outline" disabled={disabled} onClick={() => onPick('read')} aria-label={t('giveReadAccess', { account: label })}>
        <PlusIcon className="size-3.5 shrink-0" />
        {t('readAccess')}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon" disabled={disabled} aria-label={t('moreLevels', { account: label })}>
            <CaretDownIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          <LevelItems value={null} onPick={onPick} onCustomize={onCustomize} />
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}

/** The level of a given account, as a menu that changes it. */
export function AccessLevelMenu({
  value,
  ruleSet,
  label,
  onPick,
  onCustomize,
  disabled,
}: {
  value: AccessLevel | null;
  /** A rule set that is not a level (named by hand in kortix.yaml): shown by its name. */
  ruleSet?: string | null;
  /** The account, for the accessible name. */
  label: string;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations('agentConnections');
  const tSets = useTranslations('connectorPolicySets');
  const current =
    value === 'read'
      ? t('readAccess')
      : value === 'full'
        ? t('fullAccess')
        : value === 'custom'
          ? t('ownRules')
          : ruleSet
            ? humanizeToolName(ruleSet)
            : tSets('baseRules');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" disabled={disabled} aria-label={t('accessFor', { account: label, level: current })} className="text-muted-foreground hover:text-foreground">
          {current}
          <CaretDownIcon className="size-3.5 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <LevelItems value={value ?? (ruleSet ? null : 'base')} onPick={onPick} onCustomize={onCustomize} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

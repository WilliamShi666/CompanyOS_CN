/**
 * Agent and Model fields of the Schedules and Webhooks sheets (create + detail).
 *
 * Use the shared sheet select: iOS opens a system menu and other builds
 * keep the anchored dropdown above the sheet.
 *
 * Model options come from `/model-picker` (8 to 13 enabled models), never from
 * `/llm-catalog` (thousands): see `useProjectModelCatalogForTrigger`.
 */
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { SheetSelectField } from '@/components/kortix/sheet-select-field';
import { Text } from '@/components/ui/text';
import { useProjectAgentsForTrigger, useProjectModelCatalogForTrigger } from '@/lib/projects/hooks';
import { agentDisplayName } from '@/lib/session/composer-config';

/** The model field's "no pin" choice: the agent / project / account default applies. */
const DEFAULT_MODEL_VALUE = '__default__';

/** The field's title: a settings group title (muted, 16pt inset), like "Prompt" beside it. */
function FieldTitle({ children }: { children: string }) {
  return (
    <Text variant="muted" className="px-4">
      {children}
    </Text>
  );
}

// ─── Agent ────────────────────────────────────────────────────────────────────

export function AgentPickerField({
  projectId,
  value,
  onChange,
  flush = false,
  disabled = false,
}: {
  projectId: string;
  /** Selected agent name, or null to leave unset (the server runs the default agent). */
  value: string | null;
  onChange: (name: string) => void;
  /** No top margin: the parent's gap spaces the field. */
  flush?: boolean;
  /** Shows the value without opening: a viewer who may not update the trigger. */
  disabled?: boolean;
  /** @deprecated The field reads the theme itself. Ignored. */
  isDark?: boolean;
}) {
  const { t } = useTranslation();
  const { agents, isLoading } = useProjectAgentsForTrigger(projectId);

  return (
    <View className={flush ? 'gap-2' : 'mt-5 gap-2'}>
      <FieldTitle>{t('common.agent', 'Agent')}</FieldTitle>
      <SheetSelectField
        label={t('common.agent', 'Agent')}
        selected={value ? { value, label: agentDisplayName(value) } : undefined}
        options={agents.map(({ name }) => ({ value: name, label: agentDisplayName(name) }))}
        placeholder={
          isLoading
            ? t('schedules.fields.loadingAgents', 'Loading agents…')
            : t('schedules.fields.defaultAgent', 'Default agent')
        }
        emptyLabel={t('schedules.fields.noAgentsInWorkspace', 'No agents in this workspace')}
        disabled={disabled || isLoading}
        onChange={onChange}
      />
    </View>
  );
}

// ─── Model ────────────────────────────────────────────────────────────────────

export function ModelPickerField({
  projectId,
  value,
  onChange,
  flush = false,
  disabled = false,
}: {
  projectId: string;
  /** Selected wire model id, or null to resolve the agent/account/platform default at fire time. */
  value: string | null;
  onChange: (modelID: string | null) => void;
  /** No top margin: the parent's gap spaces the field. */
  flush?: boolean;
  /** Shows the value without opening: a viewer who may not update the trigger. */
  disabled?: boolean;
  /** @deprecated The field reads the theme itself. Ignored. */
  isDark?: boolean;
}) {
  const { t } = useTranslation();
  const { models, isLoading } = useProjectModelCatalogForTrigger(projectId);

  const defaultModelLabel = t('schedules.fields.defaultModel', 'Default model');
  const current = value ? models.find((model) => model.modelID === value) : undefined;
  const selected = value
    ? { value, label: current?.modelName ?? value }
    : { value: DEFAULT_MODEL_VALUE, label: defaultModelLabel };

  return (
    <View className={flush ? 'gap-2' : 'mt-5 gap-2'}>
      <FieldTitle>{t('common.model', 'Model')}</FieldTitle>
      <SheetSelectField
        label={t('common.model', 'Model')}
        selected={selected}
        options={[
          { value: DEFAULT_MODEL_VALUE, label: defaultModelLabel },
          ...models.map(({ modelID, modelName }) => ({ value: modelID, label: modelName })),
        ]}
        placeholder={isLoading ? t('schedules.fields.loadingModels', 'Loading models…') : defaultModelLabel}
        disabled={disabled || isLoading}
        onChange={(next) => onChange(next === DEFAULT_MODEL_VALUE ? null : next)}
      />
    </View>
  );
}

import * as React from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  WarningCircleIcon as AlertCircle,
  BellIcon as Bell,
  ProhibitIcon as CircleOff,
  PlayIcon as Play,
  PaperPlaneTiltIcon as Send,
  VibrateIcon as Vibrate,
  SpeakerHighIcon as Volume2,
  LightningIcon as Zap,
} from '@/lib/icons';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Switch } from '@/components/kortix/switch';
import { SettingsGroup, SettingsPage, SettingsRow, SettingsSelectRow } from '@/components/kortix/settings-list';
import type { NativeSelectOption } from '@/components/kortix/native-select';
import { haptics } from '@/lib/haptics';
import { previewSound } from '@/lib/sounds';
import { useSoundStore, type SoundEvent, type SoundPack } from '@/stores/sound-store';

/** The sound pack is one row whose value opens the native dropdown (Off · Default). */
const PACKS: { value: SoundPack; labelKey: string; defaultLabel: string; systemImage: NativeSelectOption<SoundPack>['systemImage'] }[] = [
  { value: 'off', labelKey: 'sounds.off', defaultLabel: 'Off', systemImage: 'speaker.slash' },
  { value: 'kortix', labelKey: 'sounds.default', defaultLabel: 'Default', systemImage: 'speaker.wave.2' },
];

const EVENTS: { id: SoundEvent; labelKey: string; defaultLabel: string; icon: typeof Volume2 }[] = [
  { id: 'completion', labelKey: 'sounds.completion', defaultLabel: 'Task completion', icon: Zap },
  { id: 'error', labelKey: 'sounds.error', defaultLabel: 'Error', icon: AlertCircle },
  { id: 'notification', labelKey: 'sounds.notification', defaultLabel: 'Notification', icon: Bell },
  { id: 'send', labelKey: 'sounds.send', defaultLabel: 'Message sent', icon: Send },
];

export default function SoundsScreen() {
  const { t } = useTranslation();
  const preferences = useSoundStore((s) => s.preferences);
  const setPack = useSoundStore((s) => s.setPack);
  const setEventEnabled = useSoundStore((s) => s.setEventEnabled);
  const setHapticsEnabled = useSoundStore((s) => s.setHapticsEnabled);

  const isOff = preferences.pack === 'off';

  const handleEventToggle = React.useCallback(
    (event: SoundEvent, enabled: boolean) => {
      haptics.selection();
      setEventEnabled(event, enabled);
    },
    [setEventEnabled]
  );

  const handlePreview = React.useCallback((event: SoundEvent) => {
    haptics.tap();
    previewSound(event);
  }, []);

  const handleHapticsToggle = React.useCallback(
    (enabled: boolean) => {
      // Persist FIRST so the wrapper's `isEnabled()` check sees the new value
      // when we fire the preview tap — otherwise it reads the old `false` and
      // we'd toggle on without any haptic confirmation.
      setHapticsEnabled(enabled);
      if (enabled) {
        haptics.tap();
      }
    },
    [setHapticsEnabled]
  );

  const packOptions = React.useMemo<NativeSelectOption<SoundPack>[]>(
    () =>
      PACKS.map((pack) => ({
        value: pack.value,
        label: t(pack.labelKey, pack.defaultLabel),
        systemImage: pack.systemImage,
      })),
    [t]
  );

  return (
    <SettingsPage>
      <SettingsGroup>
        <SettingsSelectRow
          icon={isOff ? CircleOff : Volume2}
          label={t('sounds.soundPack', 'Sound pack')}
          value={preferences.pack}
          options={packOptions}
          onChange={setPack}
        />
      </SettingsGroup>

      {!isOff && (
        <SettingsGroup title={t('sounds.soundEvents', 'Sound events')}>
          {EVENTS.map((event) => {
            const eventLabel = t(event.labelKey, event.defaultLabel);
            return (
              <SettingsRow
                key={event.id}
                icon={event.icon}
                label={eventLabel}
                right={
                  <View className="flex-row items-center gap-2">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="rounded-full"
                      accessibilityLabel={t('sounds.previewSound', {
                        defaultValue: 'Preview {{label}} sound',
                        label: eventLabel,
                      })}
                      onPress={() => handlePreview(event.id)}>
                      <Icon as={Play} size={16} className="text-muted-foreground" />
                    </Button>
                    <Switch
                      checked={preferences.events[event.id] !== false}
                      onCheckedChange={(v) => handleEventToggle(event.id, v)}
                      accessibilityLabel={eventLabel}
                    />
                  </View>
                }
              />
            );
          })}
        </SettingsGroup>
      )}

      <SettingsGroup title={t('sounds.feedback', 'Feedback')}>
        <SettingsRow
          icon={Vibrate}
          label={t('sounds.haptics', 'Haptic feedback')}
          right={
            <Switch
              checked={preferences.hapticsEnabled}
              onCheckedChange={handleHapticsToggle}
              accessibilityLabel={t('sounds.haptics', 'Haptic feedback')}
            />
          }
        />
      </SettingsGroup>
    </SettingsPage>
  );
}

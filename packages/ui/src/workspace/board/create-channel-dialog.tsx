'use client';

import { ApiError, type BoardChannel } from '@kortix/sdk';
import { useBots, useCreateBoardChannel } from '@kortix/sdk/react';
import { useState, type FormEvent } from 'react';

import { useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { Button } from '../../primitives/button';
import { Checkbox, CHECKBOX_LIST_ROW } from '../../primitives/checkbox';
import { Field, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import { Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { errorToast } from '../../primitives/toast';
import { normalizeChannelName } from './board-mentions';

/**
 * New channel (flag `kortix_v2_ux`): a name, an optional topic, and the
 * agents a message in it can put to work, picked from the agents the person
 * may use. `onCreated` opens it.
 */
export function CreateChannelDialog({
  projectId,
  open,
  onOpenChange,
  onCreated,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (channel: BoardChannel) => void;
}) {
  const t = useTranslations('board.create');
  const bots = useBots(open ? projectId : null);
  const usable = (bots.data ?? []).filter((bot) => !bot.archived_at && bot.access.use);
  const create = useCreateBoardChannel(projectId);
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [agents, setAgents] = useState<string[]>([]);
  const [nameTaken, setNameTaken] = useState(false);

  const reset = () => {
    setName('');
    setTopic('');
    setAgents([]);
    setNameTaken(false);
  };
  const close = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };
  const toggle = (agent: string, on: boolean) =>
    setAgents((list) => (on ? [...list.filter((name) => name !== agent), agent] : list.filter((name) => name !== agent)));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name || create.isPending) return;
    create.mutate(
      { name, ...(topic.trim() ? { topic: topic.trim() } : {}), agents },
      {
        onSuccess: (channel) => {
          reset();
          onOpenChange(false);
          onCreated(channel);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.code === 'board_channel_name_taken') setNameTaken(true);
          else errorToast(t('failed'));
        },
      },
    );
  };

  return (
    <Modal open={open} onOpenChange={close}>
      <ModalContent className="lg:max-w-md">
        <form onSubmit={submit} className="contents">
          <ModalHeader>
            <ModalTitle>{t('title')}</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="board-channel-name">{t('name')}</FieldLabel>
                <Input
                  id="board-channel-name"
                  autoFocus
                  value={name}
                  maxLength={80}
                  placeholder={t('namePlaceholder')}
                  aria-invalid={nameTaken || undefined}
                  onChange={(event) => {
                    setName(normalizeChannelName(event.target.value));
                    setNameTaken(false);
                  }}
                />
                {nameTaken ? <p className="text-destructive text-xs">{t('nameTaken')}</p> : null}
              </Field>
              <Field>
                <FieldLabel htmlFor="board-channel-topic">{t('topic')}</FieldLabel>
                <Input
                  id="board-channel-topic"
                  value={topic}
                  maxLength={250}
                  placeholder={t('topicPlaceholder')}
                  onChange={(event) => setTopic(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel>{t('agents')}</FieldLabel>
                {usable.length === 0 ? (
                  <p className="text-muted-foreground text-sm">{bots.isLoading ? t('agentsLoading') : t('noAgents')}</p>
                ) : (
                  <div role="group" aria-label={t('agents')} className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                    {usable.map((bot) => (
                      <Checkbox
                        key={bot.bot_id}
                        className={CHECKBOX_LIST_ROW}
                        checked={agents.includes(bot.bot_id)}
                        onCheckedChange={(checked) => toggle(bot.bot_id, checked === true)}
                        label={
                          <span className="flex min-w-0 items-center gap-2">
                            <BotMarkTile bot={bot} size={14} tile={20} />
                            <span className="truncate">{bot.name}</span>
                          </span>
                        }
                      />
                    ))}
                  </div>
                )}
              </Field>
            </FieldGroup>
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" onClick={() => close(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={!name || create.isPending}>
              {t('submit')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

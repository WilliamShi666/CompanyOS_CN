'use client';

import type { Bot } from '@kortix/sdk';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Bubble } from '../../primitives/bubble';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { bubbleCorners } from './bot-conversation-items';
import { botTemplateOf } from './bot-templates';

/** The screen fades in once, as one piece (no stagger); reduced motion shows it at once. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** Bots whose empty chat already faded in on this page: a switch back shows it at once. */
const ENTERED = new Set<string>();

/**
 * The top of a Bot's chat, before and after the first message: a short hello
 * in the Agent's own words, in the bubbles its replies have. Nothing else: the
 * person writes in the message box.
 */
export function BotConversationEmpty({ bot }: { bot: Bot }) {
  const t = useTranslations('botPage');
  const template = botTemplateOf(bot);
  const about = bot.description.trim() || template?.description?.trim() || '';
  const hello = [t('chat.intro.hello', { name: bot.name }), ...(about ? [about] : []), t('chat.intro.ask')];
  const [enter] = useState(() => !ENTERED.has(bot.bot_id));
  useEffect(() => {
    ENTERED.add(bot.bot_id);
  }, [bot.bot_id]);

  return (
    <div className={cn('flex flex-col items-start gap-1', enter && ENTER)}>
      {hello.map((line, index) => (
        <Bubble key={index} variant="secondary" className={cn('mr-0 max-w-[80%] min-w-0', bubbleCorners(index, hello.length, 'start'))}>
          <p className={cn(MESSAGE_TEXT_CLASS, 'wrap-break-word whitespace-pre-wrap')}>{line}</p>
        </Bubble>
      ))}
    </div>
  );
}

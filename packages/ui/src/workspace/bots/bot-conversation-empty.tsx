'use client';

import type { Bot } from '@kortix/sdk';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Bubble, BubbleContent } from '../../primitives/bubble';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { bubbleCorners } from './bot-conversation-items';
import { botTemplateOf } from './bot-templates';

/** The screen fades in once, as one piece (no stagger); reduced motion shows it at once. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** Bots whose empty chat already faded in on this page: a switch back shows it at once. */
const ENTERED = new Set<string>();

/**
 * The top of a Bot's chat, before and after the first message: a short hello
 * in the Bot's own bubbles (the same bubbles its replies use). Its face and
 * name sit centred under the header (`BotHeader`). Nothing else: the person
 * writes in the message box.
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
    <div className={cn('flex flex-col gap-8 pt-4 pb-6', enter && ENTER)}>
      {/* The Bot's hello: its reply bubbles, joined into one run. */}
      <div className="flex flex-col items-start gap-1">
        {hello.map((line, index) => (
          <Bubble
            key={index}
            variant="secondary"
            align="start"
            className={cn('mr-0 max-w-[80%] min-w-0', bubbleCorners(index, hello.length))}
          >
            <BubbleContent className={MESSAGE_TEXT_CLASS}>{line}</BubbleContent>
          </Bubble>
        ))}
      </div>
    </div>
  );
}

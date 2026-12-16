'use client';

import type { Bot } from '@kortix/sdk';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { botTemplateOf } from './bot-templates';

/** The screen fades in once, as one piece (no stagger); reduced motion shows it at once. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** Bots whose empty chat already faded in on this page: a switch back shows it at once. */
const ENTERED = new Set<string>();

/**
 * The top of a Bot's chat, before and after the first message: a short hello
 * in the Agent's own text, unboxed as its replies are. Its face and
 * name sit centred under the header (`BotHeader`). An empty threaded chat
 * adds one centred line on how it works: each message starts a thread.
 * Nothing else: the person writes in the message box.
 */
export function BotConversationEmpty({ bot, threaded = false }: { bot: Bot; threaded?: boolean }) {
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
      {/* The Agent's hello, unboxed like its replies. */}
      <div className={cn(MESSAGE_TEXT_CLASS, 'flex max-w-[80%] min-w-0 flex-col gap-1')}>
        {hello.map((line, index) => (
          <p key={index} className="wrap-break-word whitespace-pre-wrap">
            {line}
          </p>
        ))}
      </div>
      {threaded ? <p className="text-muted-foreground text-center text-xs text-pretty">{t('chat.threadsHint')}</p> : null}
    </div>
  );
}

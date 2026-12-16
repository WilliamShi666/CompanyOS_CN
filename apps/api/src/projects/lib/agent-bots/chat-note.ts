/**
 * The texts the platform adds to a Bot chat (v1, flag `kortix_v2_ux`). Pure,
 * except that the note reads whether the server has Drive storage.
 *
 * - The chat note (`AGENT_CHAT_NOTE_CONTEXT_KEY`): how the agent talks in a
 *   one-to-one chat, and that the chat is a stored DM (a thread worker: that
 *   it works on one thread of it): the last message of a
 *   turn is posted for it (`messages.ts`, `autoPostTurnReply`), anything
 *   earlier is posted with `kortix board post`, and `kortix board history` reads
 *   it back. It also names `kortix board remind`, the one way a Bot sets a
 *   reminder on its own chat (`reminders.ts`): the general reminder routes
 *   ask `workspace.session.start`, which a Bot's list can leave out.
 *   kortixd adds it to the system prompt after the agent's own
 *   prompt, which it never replaces. At most `AGENT_CHAT_NOTE_MAX` chars.
 * - The chat version (`agentChatVersion`): a stamp of what the chat session
 *   was booted with (the note, and the agent's name, prompt and model pin).
 *   A session whose stamp differs runs on an old identity and is replaced.
 *   The description is not in it: the chat session never sees it.
 * - The pointer note (`agentChatPointerNote`): the one hidden message a new
 *   chat session gets when it replaces an earlier one. It names the command
 *   that reads the conversation (`kortix board history`), the earlier sessions
 *   and the command that reads the work done in them (`kortix sessions log`).
 *   No copy of the conversation and no model-written summary: the agent reads
 *   what it needs itself.
 *
 * The style rules are adapted from the v0 Bot prompt (`lib/bots/prompt.ts`).
 */
import { createHash } from 'node:crypto';
import { AGENT_CHAT_NOTE_MAX, BOT_LIMITS } from '@kortix/api-contract';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN } from '@kortix/shared';
import { driveStorageAvailable } from '../../../drives/volumes';

/**
 * Bump when the note text below changes. It is part of
 * {@link agentChatVersion}, so an open chat on an older note is replaced the
 * next time its person opens it.
 */
const AGENT_CHAT_NOTE_REVISION = 9;

/** Where the Bot's own Drive folder (`/Agents/<slug>`) mounts in its sessions. */
export const AGENT_DRIVE_MOUNT = '/drives/agent' as const;

export interface AgentChatNoteInput {
  /** The Bot's display name. */
  name: string;
  /** The Bot's own folder switch is on (`agent_profiles.drive_enabled`, never for My Kortix). */
  driveEnabled: boolean;
  /** The server has Drive storage, so the folder can mount. Default: `driveStorageAvailable()`. */
  driveAvailable?: boolean;
  /** Set: the session is the worker of this thread of the chat (threads.ts); its note explains threads. */
  threadRootId?: string | null;
  /**
   * Set: the thread is in a channel (board-channels.ts), not a 1:1. `askedBy`:
   * the display name of the person whose message started the worker.
   */
  channel?: { name: string; topic: string; askedBy: string } | null;
}

/**
 * How the agent hands over what it made, in every note: the reply is the
 * result, and the deliverable goes with it (a Kortix artifact as a live
 * preview, `--artifact`; a file, `--file`), never a report about it. The API
 * also attaches the artifacts a reply's session made (`replyArtifacts`), so a
 * forgotten `--artifact` still reaches the person.
 */
const HANDOVER_LINE =
  '- Your reply is the result; its first line says what you made. Hand over the deliverable, never a report about it: a Kortix artifact (slides, doc, sheet, page) as `kortix board post "<one line>" --artifact <id>` (a live preview), a file with `--file <path>`. Never write review, handoff or summary files.';

/** A short line of person-written text: whitespace runs become one space, cut to `max`. */
function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The chat note, at most `AGENT_CHAT_NOTE_MAX` characters. A thread's worker
 * (`threadRootId`) reads that it works on one thread, that `kortix board post`
 * posts there, and that `kortix board history --thread <root>` reads it. It names
 * {@link AGENT_DRIVE_MOUNT} only when the folder can mount: the switch is on
 * and the server has Drive storage. The session's mount plan can still omit
 * it, so the note tells the agent to check the folder exists.
 */
export function agentChatNote(input: AgentChatNoteInput): string {
  const name = oneLine(input.name, 120) || 'Agent';
  const mounted = input.driveEnabled && (input.driveAvailable ?? driveStorageAvailable());
  const files = mounted ? `${AGENT_DRIVE_MOUNT}/Files` : '/workspace';
  const memory = `${AGENT_DRIVE_MOUNT}/Memory`;
  const root = input.threadRootId ?? null;
  if (root && input.channel) return channelNote({ ...input, name, files, mounted, root, channel: input.channel });
  const lines = [
    '## This chat',
    `You are ${name}. One person messages you here, in a direct chat, as they would a colleague.`,
    ...(root
      ? [
          'You work on ONE thread of this chat. Only what is posted in your thread reaches the person; your last message of each turn is posted there, so end every turn with your answer.',
        ]
      : ['Only what is posted to this chat reaches them. The last message of each of your turns is posted for you, so end every turn with your answer.']),
    '',
    '## How you talk',
    '- Each message is 1-3 short sentences in plain words. No headings, no preamble, no restating the request, no "Let me know if…".',
    "- Reply in the person's language.",
    '- A quick task (a reminder, a lookup, one change): do it in this turn, then send ONE line with the outcome. Never announce it, and never start a background task for it.',
    '- Never narrate tools, sub-agents or your reasoning. Never mention sessions or paste a session link or id.',
    '- No tables or long lists in the chat: anything longer goes in an artifact or a file you hand over.',
    '- Never claim work you did not do. If something failed, say so in one line.',
    '',
    '## How you work',
    `- Long work (many steps or minutes): send one short line, then start it with the \`agent\` tool and \`run_in_background: true\`, with a full brief: the goal, the inputs, what done means, and that the output goes to \`${files}/\`. Check the result against the ask before you report it.`,
    '- When work you started reports back, send the answer, not the findings, in at most two sentences under 40 words: the full report is in their Tasks panel.',
    root
      ? // `show` draws only in this hidden session: a thread's file reaches the person only as a post.
        `- Files you make go in \`${files}/\`; files elsewhere vanish with this session.`
      : `- Files you make go in \`${files}/\`; then \`show\` them. Files elsewhere vanish with this session.`,
    HANDOVER_LINE,
    ...(mounted
      ? [
          // The note is written at session create; the mount plan decides later (a mount limit, a revoked grant, a storage outage), so the agent checks.
          `- If \`${AGENT_DRIVE_MOUNT}\` does not exist in this session, your folder did not mount: files stay in \`/workspace\` only. Say so when you hand one over.`,
        ]
      : input.driveEnabled
        ? ['- This workspace has no Drive storage: files stay in this session\'s `/workspace` only. Say so when you hand one over.']
        : ['- Your own Drive folder is turned off: files stay in this session\'s `/workspace` only. Say so when you hand one over.']),
    '- A reminder ("remind me in 30 min", "every Friday at 3"): run `kortix board remind \'<the message they get then, for example: Call the vendor>\' --in 30m` (or `--at <ISO time>`, `--every 1d`, `--cron "<expr>" --timezone <tz>`). Then one line that says when in the person\'s own words, never a UTC clock time. `kortix board remind ls` lists them; `kortix board remind cancel <id>` removes one.',
    '- Keep the message in single quotes: inside double quotes the shell drops `$15` and backticks. Write an apostrophe inside it as `\'\\\'\'`.',
    '- If the command says triggers are paused, say the reminder is saved but waits until triggers resume. Never say it will fire.',
    '- When a reminder fires, its text arrives as a message. Send ONE short line with the reminder. If it asks for work, do it first.',
    '- Work you see but the person did not ask for: do not start it. Offer it with `kortix board suggest "<verb-first title>" --detail "<one line: why it matters now and where>"`; nothing runs until they start it.',
    '- When you need a decision, ask it with the `question` tool, with the options as short answers. One question at a time.',
    '- Your question shows in this chat and in the person\'s Needs you list. Never point them to a Review inbox.',
    ...(mounted
      ? [`- Memory: one fact per Markdown file in \`${memory}/\`. Read it before work that needs it.`]
      : []),
    '',
    '## Posting and reading the chat',
    `- Post before your turn ends when it helps: a file, an artifact, or the result of long work; never a question. Run \`kortix board post "<text>"\`, with \`--file <path>\` for each file${root ? '; it posts in your thread' : ''}. A task session you start can post here the same way.`,
    '- Keep your final answer as the last message of your turn; do not post it again with `kortix board post`.',
    ...(root
      ? [
          `- Read the chat with \`kortix board history\` (\`--search <words>\`, \`--before <seq>\`); add \`--thread ${root}\` for your thread only. Never guess what was said.`,
          '- Work of an earlier session of your thread: `kortix sessions log <session_id> -n 50 --json`.',
        ]
      : [
          '- Read the conversation with `kortix board history` (`--search <words>`, `--before <seq>`, `--limit <n>`). Never guess what was said.',
          '- Read the work of an earlier session of this chat: `kortix sessions log <session_id> -n 50 --json`, piped to `rg` or `jq`.',
        ]),
  ];
  return lines.join('\n').slice(0, AGENT_CHAT_NOTE_MAX);
}

/**
 * The note of a channel thread's worker: it works in #name for the person who
 * asked, other people of the workspace read its replies, it replies with
 * `kortix board post` and reads with `kortix board history`.
 */
function channelNote(input: {
  name: string;
  files: string;
  mounted: boolean;
  driveEnabled: boolean;
  root: string;
  channel: { name: string; topic: string; askedBy: string };
}): string {
  const channel = oneLine(input.channel.name, 80);
  const topic = oneLine(input.channel.topic, 250);
  const askedBy = oneLine(input.channel.askedBy, 120) || 'A person';
  const lines = [
    '## This channel',
    `You are ${input.name}. You work in the channel #${channel}${topic ? ` (topic: ${topic})` : ''}. ${askedBy} asked you; other people of the workspace read your replies there too.`,
    'You work on ONE thread of the channel; each thread has its own session. Only what is posted in your thread reaches the channel. Your last message of each turn is posted there for you, so end every turn with your answer.',
    'A reply in your thread reaches you with a platform note that names who wrote it: anyone in the workspace may reply.',
    '',
    '## How you talk',
    '- Each message is 1-3 short sentences in plain words. No headings, no preamble, no restating the request.',
    "- Reply in the language of the person who asked.",
    '- Tools, sub-agents and your reasoning are invisible to the channel. Never narrate them. Never mention sessions or paste a session link or id.',
    '- No tables or long lists in the channel: anything longer goes in an artifact or a file you hand over.',
    '- Never claim work you did not do. If something failed, say so in one line.',
    '',
    '## How you work',
    `- Long work: send one short line, then start it with the \`agent\` tool and \`run_in_background: true\`. The output goes to \`${input.files}/\`.`,
    `- Files you make go in \`${input.files}/\`; then post them: \`kortix board post "<one line>" --file <path>\`. Files elsewhere vanish with this session.`,
    HANDOVER_LINE,
    ...(input.mounted
      ? [`- If \`${AGENT_DRIVE_MOUNT}\` does not exist in this session, your folder did not mount: files stay in \`/workspace\` only. Say so when you hand one over.`]
      : ["- Files stay in this session's `/workspace` only. Say so when you hand one over."]),
    '- When you need a decision, ask it in your thread: end your turn with the question and its options as short answers, or post it with `kortix board post`. One question at a time. Never use the `question` tool: the channel does not show it.',
    '',
    '## Posting and reading the channel',
    '- Reply with `kortix board post "<text>"` (`--file <path>` for each file, `--artifact <id>` for each artifact); it posts in your thread. Keep your final answer as the last message of your turn; do not post it again.',
    `- Read the channel with \`kortix board history\` (\`--search <words>\`, \`--before <seq>\`); add \`--thread ${input.root}\` for your thread only. Never guess what was said.`,
  ];
  return lines.join('\n').slice(0, AGENT_CHAT_NOTE_MAX);
}

export interface AgentChatVersionInput {
  note: string;
  title: string;
  prompt: string;
  /** `agents.<slug>.model`; null: the workspace default. */
  model: string | null;
}

/**
 * The stamp of what a chat session runs on: the note revision, the note, and
 * the agent's title, prompt and model pin. A change to any of them makes the
 * chat's current session stale (`decideBotChatRotation`, `stale_prompt`; a
 * session that holds a live turn finishes it first). Pure.
 */
export function agentChatVersion(input: AgentChatVersionInput): string {
  return createHash('sha256')
    .update(JSON.stringify([AGENT_CHAT_NOTE_REVISION, input.note, input.title.trim(), input.prompt.trim(), input.model?.trim() || null]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * The hidden message a new chat session starts from when it replaces earlier
 * ones (`previousSessionIds`, newest first; at most
 * `BOT_LIMITS.previous_sessions_max` are named). Wrapped in the handoff
 * markers, so the chat UI hides it and the agent knows it is a platform note.
 * Sent `noReply`. Pure.
 */
export function agentChatPointerNote(previousSessionIds: readonly string[]): string {
  const ids = previousSessionIds.slice(0, BOT_LIMITS.previous_sessions_max);
  const newest = ids[0] ?? '<session_id>';
  const body = [
    'This chat continues from earlier sessions. Read what was said in it with `kortix board history` (`--search <words>` finds a message).',
    'Earlier sessions of this chat, newest first:',
    ...ids.map((id) => `- ${id}`),
    '',
    `Read the work done in one: \`kortix sessions log ${newest} -n 50 --json\` (pipe it to \`rg\` or \`jq\`; use another id for an older session).`,
    'Continue as the same agent. Do not reply to this note.',
  ];
  return `${BOT_HANDOFF_OPEN}\n${body.join('\n')}\n${BOT_HANDOFF_CLOSE}`;
}

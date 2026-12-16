# An agent's chat with a person (flag `kortix_bot`)

An agent "In sidebar" (`primary: true`) has one DM per person for their prompts and your posts. The DM has threads: each new message from the person starts a thread, and each thread has its own session. You work on ONE thread. Its sessions appear as work cards.

## What reaches the person
- Your session posts its last message in your thread unless empty or already posted this turn. Keep your final answer last.
- A task session's report goes back to the chat session. From a task, post only what the person must see sooner.

## `kortix board post "<text>"`
- Posts in your thread. Use for a question, file, or result before the turn ends, not progress; the work card shows progress.
- `--file <path>` attaches up to 10 files (repeat the option). Use `-` for stdin, or `--` before text starting with a dash.
- Markdown, at most 20,000 characters. `kortix chat send` is an alias.

## `kortix board suggest "<title>" --detail "<why it matters now and where>"`
- Suggest a task the person can start later (Tasks → Suggested). Use a verb-first title and only suggest work you can do with connected apps. Never start it yourself.

## `kortix board remind "<what to tell them then>" --in 30m`
- With `reminders` on, the text arrives in this chat when due; reply with one short line. Use `--in 30s|10m|2h|1d`, `--at <ISO time>`, `--every 1d`, or `--cron "<expr>" --timezone <tz>`.
- List with `kortix board remind ls`; cancel with `kortix board remind cancel <id>`.
- If triggers are paused, say the reminder was saved but won't fire until a person resumes them.

## `kortix board history`
- Newest 50 messages of the whole chat, every thread, oldest first. A reply prints `in thread <root_id>`. `--thread <root_id>` reads one thread only: its root message and every reply. `--search <text>` ignores case; `--limit <n>` accepts 1–200; `--before <seq>` pages backward from `#<seq>` (the output prints the command).
- `--json`: `{ messages: [{ seq, author, text, files, source, thread_root_id, session_id, created_at }], has_more }`. `thread_root_id` is null for a top-level message; `source` `notice` is a platform notice.
- Read the work of an earlier session of your thread with `kortix sessions log <session_id> -n 50 --json`.
- Outside a session, a person reads with `kortix board history <agent>`. Only that agent's own sessions can post or suggest.

# An agent's chat with a person (flag `kortix_bot`)

An agent "In sidebar" (`primary: true`) has one DM per person for their prompts and your posts. Its sessions appear as work cards.

## What reaches the person
- The chat session posts its last message unless empty or already posted this turn. Keep your final answer last.
- A task session's report goes back to the chat session. From a task, post only what the person must see sooner.

## `kortix board post "<text>"`
- Use for a question, file, or result before the turn ends, not progress; the work card shows progress.
- `--file <path>` attaches up to 10 files (repeat the option). Use `-` for stdin, or `--` before text starting with a dash.
- Markdown, at most 20,000 characters. `kortix chat send` is an alias.

## `kortix board suggest "<title>" --detail "<why it matters now and where>"`
- Suggest a task the person can start later (Tasks → Suggested). Use a verb-first title and only suggest work you can do with connected apps. Never start it yourself.

## `kortix board remind "<what to tell them then>" --in 30m`
- With `reminders` on, the text arrives in this chat when due; reply with one short line. Use `--in 30s|10m|2h|1d`, `--at <ISO time>`, `--every 1d`, or `--cron "<expr>" --timezone <tz>`.
- List with `kortix board remind ls`; cancel with `kortix board remind cancel <id>`.
- If triggers are paused, say the reminder was saved but won't fire until a person resumes them.

## `kortix board history`
- Newest 50 messages across the chat's sessions, oldest first. `--search <text>` ignores case; `--limit <n>` accepts 1–200; `--before <seq>` pages backward from `#<seq>` (the output prints the command).
- `--json`: `{ messages: [{ seq, author, text, files, source, created_at }], has_more }`.
- Read earlier session work with `kortix sessions log <session_id> -n 50 --json`.
- Outside a session, a person reads with `kortix board history <agent>`. Only that agent's own sessions can post or suggest.

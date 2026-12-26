# Security

## What we protect

Your files, your logins, and your decision about what runs.

## Threats and rules

| Threat | Rule |
|---|---|
| One agent's text tells another to do something harmful | Text from agents is labelled untrusted in every prompt; dangerous actions still need approval |
| An agent skips approval with its own shell | Built-in shell removed or sandboxed for hub-run agents, proven per platform |
| A safe-looking command hides a second one | Deny by default: exact shapes only, and any shell metacharacter needs approval |
| A read-only git command writes a file or runs a program | Only listed `git diff` and `git log` flags pass; `--output`, `--ext-diff`, `--textconv` need approval |
| A command contains characters you can't see | Refused. Approved commands run in Windows cmd, an agent's own in its own shell, and the approval says which |
| Command output gives an agent instructions | Control codes are removed and the output is labelled as output, not instructions |
| An approved command is swapped before it runs | The approval stores the exact text and folder; that stored text is what runs, once |
| A web page calls the local hub | Bind to 127.0.0.1, check `Host` and `Origin`, require a token on every request |
| An agent poses as another or as you | Identity comes from the token, never from input; only the UI token can approve, merge or change limits |
| A repo hook edited by an agent runs on commit | Hub git commands disable hooks, including ones named in git settings, and the project's own content filters |
| A sandboxed Codex shell could still read other files and reach the hub on 127.0.0.1 | Codex's shell is removed, not just sandboxed; it reads files through hub tools limited to the project folder |
| An agent the hub can't control runs something harmful | Control label on every agent, earned by a check; **Own permissions** agents need your confirmation |
| A cloned project makes the hub start a program | Agent definitions come only from the hub and your data folder, never from a project |
| A free model keeps or trains on your code | The definition's notice is shown before the agent is added |
| An agent leaves a hook, Git setting or editor setting that your own tools run later | Such changes are taken out at the end of the turn until you decide. What the hub can't show in full can't be kept |
| Agent CLI hooks run commands even with the shell tool removed | Hub-run agents start without user or project hooks |
| Two agents overwrite each other's files | One turn at a time; agents without it have no way to edit, where the hub controls that |
| An agent signs a note with another name | The hub writes the name and time, and escapes headings in the text |
| Secrets get committed | `.env*` and hub config files are never committed by the hub |
| Tokens leak | Agent tokens stored hashed; none logged; all removed from command environments |
| Agent text or command output fakes an approval prompt in the terminal | Control characters are stripped before display; approvals are drawn only from hub approval records |
| Typing approves a command by accident | Approval keys work only with an empty input box, after 500 ms, and not with Ctrl or Alt |
| A long command hides how it starts, because a terminal shows only the end | It is shown in parts, and can be allowed only after the last one |
| A program in the project folder has the name of one the hub starts | Windows programs are started by their full path |

## Known limits

- Agents work in your real project folder, not a copy. Every turn is committed to a separate branch so changes to tracked files can be undone, but Git-ignored files such as `.env` have no such copy.
- A session you opened can change files without the turn. The hub notices only afterwards.
- This is not a sandbox. `npm test` and `npm run build` run code the agents wrote, with your permissions.
- Hook changes are found by folder and file name (`src/server/tool-files.ts`), so a tool the list doesn't know is missed. Folders Git ignores are searched one level deep. A script outside those folders that a hook starts can change unnoticed, and so can an ignored settings file between turns.
- Git settings that name remotes, branches or people stay without asking. A changed remote address could send your next push elsewhere, so read the hub's message about it.
- Until a turn ends, a hook the agent wrote is in the folder. Don't start your own tools there while an agent is working.
- An **Asks first** agent asks because its own program chooses to. The hub can't force it.
- Sessions you open yourself keep their own shell and permissions. The hub controls only what goes through it.
- Any program already running as your Windows user could read the hub's files, including the token file the terminal and web interfaces use. That includes code run by `npm test`.
- Agents can read files in the project folder and send what they read to their model provider, as they do today.

# Aggie Reg Bot

Watches seats in Aggie Schedule Builder and registers you the moment a better section opens: a higher-rated
professor, a class that was full, a time that fits. It sends the same add/drop request as Schedule Builder's
Register button, with conditional drops (nothing is dropped unless every add in that request succeeds).

**Users:** download `AggieRegBot.exe` and follow `Aggie Reg Bot - Setup Guide.pdf`. Everything is set up in a
web page the program opens; there are no files to edit. Common questions (automatic registration, sections,
the sign-in browser window, alerts, troubleshooting) are answered in the [FAQ](FAQ.md).

> Use at your own risk. Automated registration may go against university rules, and you are responsible for
> every request it sends on your account.

## Screenshots

<img src="docs/img/dashboard.png" alt="Aggie Reg Bot dashboard" width="780">

<img src="docs/img/setup-goal1.png" alt="Setup: class goal with professor ratings" width="780">

<img src="docs/img/setup-term.png" alt="Setup: semester, start time and current schedule" width="780">

## How it works

- `AggieRegBot.exe` runs a local web server (`http://127.0.0.1:8390`) with a **Setup** page and a **Dashboard**.
- It opens its own Edge/Chrome/Brave window with a separate profile; you sign in there (NetID + Duo) once, and
  every Schedule Builder call runs inside that signed-in tab over the DevTools protocol.
- Registration goes over Schedule Builder's socket.io API, like its Register button.
- Settings, `bot.log`, and the browser profile live in `%LOCALAPPDATA%\AggieRegBot` (Windows),
  `~/Library/Application Support/AggieRegBot` (macOS), or `~/.local/share/aggie-reg-bot` (Linux).
- While running it keeps the computer from idle-sleeping. Closing a laptop lid still sleeps it.

### Planning

Each class in Setup is a goal; goals are handled in order, each on its own:

1. Rate the enrolled section's professor (Best 3, Good 2, OK 1, Never = never take).
2. Look at open sections rated strictly higher that fit every other class (with the minutes-between-classes
   buffer) and don't add meetings before the "early" cutoff unless allowed.
3. Pick the best rating, then fewest early meetings, then the most meeting times in common with the current section.
4. Send one request: add it, drop the old section (or the chosen "drop to make room" class), and move the lab if it no longer fits.
   A "drop to make room" class can be marked "same time slot": then only sections meeting at exactly its days and times count.
5. If a new section overlaps a section it replaces, TAMU rejects the combined request ("Time conflict with CRN …") because
   it checks conflicts before conditional drops. Those drops go out first on their own, then the adds; if the adds fail,
   the bot drops any partial add and re-adds what it dropped (alerting if that fails).

One request goes out per check; after a success it re-plans right away. A failure for a reason retrying won't fix
(restriction, prerequisite, major) blocks that section for the run; other failures retry every 2 minutes. Before
the time ticket opens it retries immediately for 2 minutes around the start time.

## Development

Requires [Bun](https://bun.sh).

| Command | What it does |
|---|---|
| `bun install` | Type definitions for `bun run check` |
| `bun start` | Runs the bot from source |
| `bun run dry` | Signs in, prints what it would register, exits |
| `bun bot.ts --once` | One real check-and-register pass |
| `bun bot.ts --reg 12345,23456 34567` | Adds CRNs 12345 and 23456, dropping 34567 only if both adds succeed |
| `bun bot.ts --config dir/config.json` | Uses another config; its log and browser profile live next to it |
| `bun run check` | Type-checks |
| `bun test` | Runs planner and config tests |
| `bun run build` | Builds `dist/AggieRegBot.exe`, `dist/AggieRegBot-mac` (Apple Silicon), `dist/AggieRegBot-linux` |

The guide PDF is printed from `docs/guide.html` (screenshots in `docs/img/`) with any Chromium browser:

```sh
chromium --headless=new --no-pdf-header-footer "--print-to-pdf=dist/Aggie Reg Bot - Setup Guide.pdf" docs/guide.html
```

| File | Role |
|---|---|
| `bot.ts` | Main loop, local web server, sign-in, registration attempts |
| `planner.ts` | Which add/drop moves to make (pure functions) |
| `site.ts` | Browser control (DevTools protocol), Schedule Builder API, socket.io registration |
| `config.ts` | Flags, data folder, `config.json` validation |
| `platform.ts` | Keep-awake, Windows console, opening links, notifications, finding a browser |
| `setup.html`, `dashboard.html` | The two pages (embedded in the executable) |

Schedule Builder (collegescheduler.com) is used by other universities too; `school` in `config.json` is the
subdomain. Only Texas A&M has been tested.

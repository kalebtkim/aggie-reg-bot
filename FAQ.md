# Aggie Reg Bot — FAQ

New here? The [setup guide](docs/guide.html) (also shipped as `dist/Aggie Reg Bot - Setup Guide.pdf`) has screenshots.
This page answers the questions people ask most, including how registration decisions are made and what needs to
stay running.

## Quick start (first time)

1. **Start the bot.** Run `AggieRegBot.exe` on Windows (More info → Run anyway if SmartScreen appears), or
   `AggieRegBot-linux` / `AggieRegBot-mac` from a terminal (see [Mac and Linux](#does-it-work-on-mac-and-linux)).
   The console window titled *"Aggie Reg Bot - keep this window open"* **is** the bot; closing it stops the bot. The bot opens the
   **Setup** page (`http://127.0.0.1:8390/setup`) and a separate **sign-in browser window**.
2. **Sign in to TAMU** in the sign-in browser window with your NetID and Duo. Tick *Stay signed in* and *Trust this
   browser* when offered so the bot can sign itself back in later. Setup shows **✓ Signed in** when it's ready.
3. **Pick your semester and start time.** Choose *Start right away* if your registration is open, or *Start when my
   registration opens* and enter the exact date/time from Howdy. The bot waits, starts 1 second early, and keeps
   trying until TAMU lets you in.
4. **Add the classes you want.** Click **+ Add a class**, enter a course like `CHEM 107`, click **Look up**, then rate
   each professor: **Best**, **Good**, **OK**, or **Never**. Higher classes in the list are handled first. Use ↑/↓ to
   reorder.
5. **Optional:** set up ntfy phone alerts (Make one → subscribe in the ntfy app → Send a test) and pick any
   credit-hour-limit drops.
6. **Click Save.** Once it says **Saved**, the bot is running your plan. Open the dashboard
   (`http://127.0.0.1:8390`) and check **Next action**. Keep the computer on, plugged in, and awake; keep the console
   window and the sign-in browser window open.

## Registration

### Does it register automatically?

Yes. Once Setup is saved and the bot is running, it checks for open seats on its own and sends the registration
request for you — no **Register** click or confirmation. It sends the same add/drop request as Schedule Builder's
**Register** button over Schedule Builder's socket.io API, inside your signed-in session. It only acts on the
classes you added in Setup (and the drops you configured for them).

### Do I enter course numbers or CRNs?

You add **courses** in Setup — subject and number, like `CHEM 107` (not CRNs). For each course you rate the
professors, and the bot picks the section (CRN) itself:

- **Already enrolled in the course:** it only switches you to a section whose professor is rated **strictly higher**
  than your current one, that has an open seat and fits the rest of your schedule. Same rating = no switch.
- **Not in the course:** it adds you to the best-rated open section that fits (anything except **Never**).
- It won't pick a section with meetings before the **"early" cutoff** (default 09:00, set under Advanced settings) —
  or with more early meetings than your current section when switching — unless that class has *Allow sections that
  start before 09:00* ticked.
- It won't pick Honors sections unless *Allow Honors sections* is ticked for that class.
- Ties go to the fewest early meetings, then the most meeting times in common with your current section, then the
  most open seats.
- Classes are processed in the order they appear in Setup.

You can tick **skip** on individual sections you never want, and set what **Professors not listed here** (TBA/new
instructors) are worth — OK or Never.

Prefer to specify exact CRNs? That's the developer CLI: `bun bot.ts --reg 12345,23456 [34567]` adds the first CRNs
and drops the last only if all adds succeed. The normal Setup page does not take CRNs.

### Does it drop my classes?

Only in the ways you configured, and it protects you:

- **Drop to make room:** on a class card, pick a class to drop *only if the add succeeds*. The add and drop go in the
  same conditional request — if the add fails, nothing is dropped.
- **Same-time / overlapping swaps:** TAMU rejects an add that overlaps a class you're still in, so the bot drops
  the old class first, adds the new one a moment later, and re-adds the old class right away if the add fails. If
  that re-add also fails, it sends a **LOST A CLASS** alert — register for it in Schedule Builder immediately.
- **Credit-hour limit:** if an add fails because you'd exceed your hour limit, the bot can retry once and drop one
  of the classes you ticked under **Credit-hour limit** on Setup. Leave them all unticked to never drop for this.

It does not drop or change classes outside those configured cases.

### When does it check, and how often?

- **Before your start time:** it only checks that you're still signed in and previews the plan (every 5 minutes, or
  every 30 seconds while signed out). It does not register yet.
- **At your start time:** it starts 1 second early and keeps trying until TAMU lets you in. For the first 15 minutes
  after the window opens it checks every 3 seconds; after that, every *Seconds between seat checks* (default 10
  seconds).
- **After a registration succeeds:** it re-plans immediately.
- **Failures:** errors that retrying can't fix (restriction, prerequisite, major) block that section for the run —
  tick **skip** on it in Setup. Other failures retry every 2 minutes.

### What does the dashboard show?

- **RUNNING / PAUSED**, what it's doing right now, and the countdown to your registration time.
- **Next action** — exactly what it will add/drop next. Check this before registration opens.
- **Watched sections** — every section it might take, live open seats, and its rating ("score").
- **Registration attempts** — every try and TAMU's answer (for example "Closed section" or "Time conflict").
- **Pause / Resume** buttons and **Turn on pop-up alerts**.

## Browser and running

### Does it need to be open in a browser to run?

No. The bot runs as its own local process — the console/terminal window you started. The Setup and Dashboard pages
are just local web pages served by that process; once Setup is saved you can close those browser tabs. Open
`http://127.0.0.1:8390` again at any time while the bot is running.

What does need to stay open/signed in:

- **The console window.** Closing it stops the bot.
- **The bot's sign-in browser window.** The bot drives its own Edge/Chrome/Brave window (a separate profile) over the
  DevTools protocol, and Schedule Builder requests run inside it. Keep it open and signed in. If it is closed, the
  bot reopens that browser window when it next needs it; you may need to sign in again (NetID + Duo).
- **The computer has to stay awake.** While running, the bot stops the machine from idle-sleeping, but on Windows
  closing the laptop lid still puts it to sleep unless you set *When I close the lid: Plugged in → Do nothing*. Keep
  it plugged in and pause Windows Update.

### Why is there a browser window I didn't open?

The bot launches Edge, Chrome, or Brave with its own profile folder (`browser-profile` inside its data folder) and
navigates to Schedule Builder. It is not your everyday browser profile. Use the **Show the sign-in window** button on
Setup if you lose it.

### What happens if I start it twice?

If the bot is already running, starting `AggieRegBot` again just opens its dashboard and exits — it won't start a
second copy.

### Does it use my password?

No. You type your NetID and password into the real TAMU sign-in page; the bot never sees or saves them. Cookies live
in its own profile folder. Apart from normal Schedule Builder traffic, the only thing sent off your computer is the
alert text for ntfy, if you turned alerts on.

### Does it work on Mac and Linux?

Yes — `AggieRegBot-mac` (Apple Silicon) and `AggieRegBot-linux`. They need Chrome, Edge, or Brave installed. From a
terminal:

```sh
chmod +x ~/Downloads/AggieRegBot-linux
~/Downloads/AggieRegBot-linux
```

On macOS also run `xattr -d com.apple.quarantine ~/Downloads/AggieRegBot-mac` and
`codesign --force --sign - ~/Downloads/AggieRegBot-mac` first. Keep the terminal window open. Settings live in
`~/Library/Application Support/AggieRegBot` on macOS and `~/.local/share/aggie-reg-bot` on Linux.

### Does it work for other universities?

Schedule Builder (`collegescheduler.com`) is used by other schools; `school` in `config.json` is the subdomain. Only
Texas A&M (`tamu`) has been tested.

## Alerts

### How do phone alerts work?

Install the free **ntfy** app (no account needed). On Setup click **Make one** to create a private topic, subscribe
to that exact topic in the ntfy app, and click **Send a test**. You get an alert when the bot tries a switch, when it
registers you, when an attempt fails, if you need to sign in again, or if it loses a class during a same-time swap.
On iPhone, allow notifications for ntfy when prompted.

## When something goes wrong

| What you see | What to do |
|---|---|
| **SIGN IN NEEDED** alert or dashboard | Your TAMU sign-in expired. Click **Show the sign-in window** and sign in with NetID + Duo; the bot continues by itself. |
| *"No Microsoft Edge, Google Chrome, or Brave found"* | Install Google Chrome and start the bot again. |
| Console message + *"Press Enter to close this window"* | Read the message (it says what went wrong), press Enter, fix it, start again. |
| Setup or Dashboard won't open | Type `http://127.0.0.1:8390` in any browser. If it still won't load, the console window isn't running — start the bot. |
| *"… has no sections in …"* | Check the course number and semester. |
| It never switches me | It only switches to a **higher**-rated professor with an **open seat** that **fits** your schedule and meets the early-class cutoff. Check **Watched sections** for seats/ratings and **Registration attempts** for TAMU's reason. |
| *"Operation Failed - … hours"* | You'd go over your credit-hour limit. Tick a class under **Credit-hour limit** in Setup, or ask your advisor for an overload. |
| *"Restriction"* / *"Prerequisite"* | You can't take that section (major, classification, prerequisite). The bot stops trying it; tick **skip** on it in Setup. |
| *"You have no Registration Time Ticket"* | Normal before your time. It keeps retrying. If it persists long after, check the start time you entered. |
| Attempt says *"re-added …; your schedule is unchanged"* | A same-time swap dropped your old class, the add failed (usually the seat was taken), and the old class was re-added. It tries again when a seat opens. |
| **LOST A CLASS** alert | Rare: during a same-time swap the add failed and someone took your old seat before it could be re-added. Register for it (or another section) in Schedule Builder right away. |

### Where are the files, and how do I remove it?

Settings (`config.json`), the full log (`bot.log`), and the sign-in browser profile live in:

- **Windows:** `%LOCALAPPDATA%\AggieRegBot` (paste into File Explorer's address bar)
- **macOS:** `~/Library/Application Support/AggieRegBot`
- **Linux:** `~/.local/share/aggie-reg-bot`

**Stop:** close the console window (or click **Pause** on the dashboard). Starting `AggieRegBot` again remembers your
settings and sign-in.

**Remove everything:** close the bot, then delete the data folder above and the `AggieRegBot` program file.

`bot.log` is the full history to send to whoever helps you troubleshoot.

## If you're working on the code

See the [README](README.md) for source setup and developer commands:

| Command | What it does |
|---|---|
| `bun start` | Runs the bot from source |
| `bun run dry` | Signs in, prints what it would register, exits |
| `bun bot.ts --once` | One real check-and-register pass |
| `bun bot.ts --reg 12345,23456 34567` | Adds CRNs 12345 and 23456, dropping 34567 only if both adds succeed |
| `bun run check` | Type-checks |
| `bun test` | Runs planner and config tests |
| `bun run build` | Builds the Windows, macOS and Linux executables into `dist/` |

## Disclaimer

You are responsible for what the bot does on your account. Automated registration may go against university rules.
Use at your own risk — see the warning in the [setup guide](docs/guide.html).

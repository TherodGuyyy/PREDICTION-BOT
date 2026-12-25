# NBA Player Stats Bot

Sends a daily Telegram message with each key player's realistic chance of reaching points,
rebounds, assists and threes numbers, then checks itself against the real results.
100% free: ESPN's public data, GitHub Actions, a Telegram bot. Written in TypeScript.

## System Architecture Diagram

```mermaid
flowchart LR
    A[GitHub Actions<br/>runs daily 12:30 Lagos time] --> B[run.ts<br/>starts everything]
    B --> C[ESPN adapter<br/>fetches yesterday's box scores<br/>and today's games]
    C --> D[(history.json<br/>every player's recent games)]
    D --> E[Projection maths<br/>minutes x rate, spread of results]
    E --> F[Alert builder<br/>chance of reaching N+]
    F --> G[Telegram bot<br/>your phone]
    F --> H[(ledger.json<br/>every prediction saved)]
    D --> I[Grader<br/>compares predictions to real results]
    H --> I
    I --> J[Scorecard<br/>added to the next message]
```

**In plain English:** every morning the bot reads last night's results from ESPN, updates its
memory of each player, estimates how likely tonight's players are to reach certain numbers, sends
you the list, and saves its guesses. Next day it marks each guess right or wrong and tells you how
honest its percentages have been (when it says 70%, does it happen about 70% of the time?).

## How the pieces are split

| Part | File | Job |
|---|---|---|
| Data source | `src/adapters/` | Talks to ESPN and translates its format into ours |
| Maths | `src/domain/` | Projection, probabilities, picks, grading. No internet, no files |
| Storage | `src/store.ts` | Reads and writes the two JSON files |
| Messaging | `src/telegram.ts` | The only code that knows about Telegram |
| Glue | `src/pipeline.ts`, `src/run.ts` | Runs the daily steps; every outside part is passed in, so tests use fakes |

## Setup (about 5 minutes, all from a phone)

1. In Telegram open **@BotFather**, send `/newbot`, follow the steps, copy the token it gives you.
2. Send any message to your new bot, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and
   find `"chat":{"id":NUMBER`. That number is your chat id.
3. On GitHub: repository **Settings > Secrets and variables > Actions > New repository secret**. Add
   `PLAYER_BOT_TELEGRAM_TOKEN` and `PLAYER_BOT_TELEGRAM_CHAT_ID`.
4. **Actions > Player Stats Daily Alert > Run workflow**.

Secrets live only in GitHub's secret store and environment variables, never in files.

## Honest limits

- No bookmaker lines (they cost money), so the bot shows the player's own likely range, not "over/under" bets.
- Injuries and lineups for the current game are not yet used; the first weeks of data are thin.
- The scorecard is the truth-teller. Trust the percentages only once it shows they match reality.

## Developing

```
cd player-stats
npm ci
npm test
npm run typecheck
```

Pro tip: a new data source only needs a new adapter that implements `GameFeed`; nothing else changes.

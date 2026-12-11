# GammaDesk

Options gamma levels, an OptionStrat-style strategy builder, a gamma-aware AI trade bot with backtesting, and a server-side paper-trading account. Starts with SPY; any CBOE-listed equity/ETF ticker works in the dashboard.

> Educational tool, not investment advice. Market data is 15-minute delayed unless Schwab is connected; backtest and paper results are simulated.

## Run locally
Requires Node.js 20+ (no npm dependencies).
```
node server.js
```
Open http://localhost:5173.

Optional settings (environment variables, or a `.env` file next to `server.js`; see `.env.example`):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `5173` | Port to listen on |
| `APP_PASSWORD` | _(none)_ | If set, every page and API call asks for this password (any username), and other devices on your network can connect. Without it only this computer can |
| `HOST` | _(see above)_ | Address to listen on, if you need something else |
| `DATA_DIR` | `./data` | Where the paper account and the bot's memory are stored |
| `PAPER` | _(on)_ | Set to `off` to disable the paper-trading bot |
| `ARCHIVE` | _(on)_ | Set to `off` to stop saving daily option chains and bars (see Archive) |
| `DATA_PROVIDER` | `auto` | `auto` (Schwab when signed in, else CBOE), `schwab`, or `cboe` |
| `SCHWAB_APP_KEY` / `SCHWAB_APP_SECRET` / `SCHWAB_CALLBACK` | _(none)_ | Schwab developer app credentials (see below) |

## Real-time data (Schwab)
By default options chains come from CBOE's free feed (about 15 minutes delayed). With a Schwab account you can switch to real-time chains through the Schwab Trader API (the same data thinkorswim shows):
1. At developer.schwab.com, create an app with the **Market Data** product and a callback URL (e.g. `https://127.0.0.1`). Approval takes a few business days.
2. Copy `.env.example` to `.env` and fill in `SCHWAB_APP_KEY`, `SCHWAB_APP_SECRET` and `SCHWAB_CALLBACK` (exactly as registered). `.env` is git-ignored.
3. Restart the server, click **Data** in the header, sign in to Schwab, and paste the address Schwab redirects you to.

The server refreshes the 30-minute access token automatically. Schwab requires signing in again every 7 days; the header badge warns 24 hours ahead, and the app falls back to CBOE whenever Schwab isn't connected or a request fails. Sign-in tokens are stored in `DATA_DIR/schwab-tokens.json`. With real-time data the paper trader checks positions every 2 minutes instead of 5. `/ES` levels are still SPX levels plus the ES–SPX basis (Schwab's API doesn't provide futures options chains).

## Deploy (Render)
1. Push this repo to GitHub.
2. In Render, choose **New → Blueprint** and select the repo. `render.yaml` creates an always-on web service with a 1 GB disk for the paper account.
3. Enter an `APP_PASSWORD` when prompted, then share the `.onrender.com` link and the password.

The paper bot needs an always-on instance and a persistent disk (Render's paid Starter plan). On a free plan the service sleeps when idle, which pauses the bot, and restarts wipe the paper account.

## Tabs
- **Gamma Levels**: candlestick chart with toggleable Daily / Weekly / Monthly / Selected gamma levels, VWAP and 2-day anchored VWAP; GEX by strike (net, call/put, absolute, volume, open interest); key-levels table; gamma profile; strike detail.
- **Strategy Builder**: 23 presets (incl. butterflies, broken-wing flies, flyagonals) or custom legs; payoff at any date / price / IV, greeks, P/L grid with spread prices, saved trades with notes.
- **AI Trade Bot**: confluence matrix, IV & pricing, intraday profile, strategy leaderboard, trade ideas per horizon with entry triggers and profit targets, paper journal, level memory.
- **Backtest (proxy)**: replays the bot over the last month of real price / VWAP / VIX data. **It is not a test of the gamma thesis**: historical open interest isn't freely available, so the gamma levels are a 20-day-average stand-in. It reports win rate next to the break-even win rate, average win/loss, return on risk, profit factor, max drawdown and largest loss. A forward test on real gamma levels is at the bottom.
- **Paper Account**: the server-side bot trading $10,000 of paper money.

## Data
- Options chain: CBOE delayed quotes (~15 min), IV and open interest per contract.
- Candles: Yahoo Finance chart API (SPY, SPX, QQQ, ES=F and ^VIX).
The server proxies both (browsers can't call them directly) and caches for 60 s. These feeds are intended for personal use.

## Levels (per expiration set)
GEX per strike = gamma × OI × 100 × S² × 1%, calls positive / puts negative (dealers assumed long calls, short puts).
- **P1–P3**: most positive net GEX strikes. **N1–N3**: most negative.
- **Call Wall / Put Wall**: largest call gamma at/above spot, largest put gamma at/below spot.
- **Gamma Flip**: price where the total gamma profile crosses zero.
- **Max Pain**, **EM High/Low** (ATM straddle of the nearest expiration in the set).

## Bot
**Gamma is the main truth.** Gamma regime, distance to the flip and location vs the walls key the bot's learned memory, separately for Intraday (0–1 DTE), Weekly (~7 DTE) and Monthly (~30 DTE) horizons.

**Confluence** (`public/js/confluence.js`): 27 signals vote for bull / bear / range / move theses and sell / buy premium: gamma regime, spot vs flip, location vs walls, stacked D/W/M levels, SPX gamma (regime and location, mapped to SPY), QQQ gamma, session VWAP, 2-day anchored VWAP, VWAP vs AVWAP, VWAP ≈ gamma-level zones, IV vs realized vol, VIX 1-year rank, put skew, term structure, intraday character, level memory, and three SPX flow signals (below). Default conviction rule: 6+ agreeing signals with a gamma veto (no trade the gamma regime argues against).

**Strategies** (`public/js/bot.js`): 19 templates built from the live levels, including 10 in the butterfly family (plain, iron, broken-wing, max-pain, and three flyagonals). A preference setting ranks the butterfly family higher.

**Exits**: profit target 50% for spreads and 20% for butterflies/flyagonals (after fees), stops at 2× credit or 50–60% of debit.

**Learning**: templates are scored on Monte Carlo paths with gamma-regime dynamics; outcomes update Beta posteriors per (horizon, context, strategy). Level memory scores what price actually did at each session's levels. Paper and backtest outcomes feed back with their own weights.

**Paper trader** (`trader.mjs`): trains at 9:35 ET, opens the top conviction pick per horizon from 10:00 ET, marks positions every 5 minutes (2 on real-time data) on real chain mids, and settles at expiration. Max loss per trade 5% of equity, open risk ≤ 35%. Intraday (0DTE) entries only happen on real-time Schwab data; on 15-minute-delayed quotes the bot trades weekly and monthly only.

**Known limits.** The Monte Carlo simulator encodes the gamma thesis (positive gamma pins, negative gamma trends), so what the bot learns from simulation reflects those assumptions. The dealer-positioning assumption behind GEX (dealers long calls, short puts) is a convention, not an observed fact. Treat results as unproven until the real-gamma backtest and a sample of 100+ paper trades say otherwise.

## SPX flow signals
`flow.mjs` saves a snapshot of the nearest SPX expiration every 3 minutes of the session (real-time Schwab data only) to `DATA_DIR/flow/`. `public/js/flow.js` turns them into three intraday signals ported from the P/C divergence and ES alert workbooks:
- **P/C divergence**: new swing low with a lower put/call volume peak (bullish), or new swing high with a higher put/call low (bearish), with a 0-100 conviction score.
- **AG / NG shift**: the strike with the largest absolute or net gamma moved 10+ points and held for 2 snapshots. /ES uses SPX levels plus basis, not /ES options. Net-gamma sign flips are logged but do not vote, because gamma regime is already a signal.
- **Power strike**: projected pin for the close.

A swing is only known 3 snapshots after it happens, so results are measured over the 30 minutes after confirmation. A signal shows as n/a and does not vote until it has enough results (30 events, or 20 sessions for power strike) and a hit rate clearly above a coin flip (about 62% at 30 results). Status: Bot tab and `/api/flow`. `FLOW=off` stops recording.

## Watch-only signals
`WATCH` in `public/js/confluence.js` lists signals that are shown, logged and ranked but never count for or against a trade: opening range (30 min), prior day high/low/close, overnight gap, VIX direction today, RSI(14), SPY/SPX/QQQ gamma agreement, 0DTE net GEX since the open, plus 2-day AVWAP and VWAP vs AVWAP (they overlap session VWAP, which is now the only VWAP vote). Delete an id from `WATCH` to let the bot count it.

NYSE advance-decline ($ADD) was tested on 179 sessions (Mar-Dec 2026) and left out: it moves with SPY in the same bar, and once price is known it added nothing to the move to the close or the next 30 minutes.

## Confluence ranker
`ranker.mjs` ranks every single signal and every combination of up to 6 by average deviation: the actual SPY move minus the expected move while those signals agreed (shown in SPX points, SPY x 10). Expected is the average move size priced by implied volatility for the window: to the close, to the next open, or 5 sessions out. Higher is better. "Any time" shows the same numbers with no signal.
- **Price history**: about 180 sessions of 15-minute bars from Schwab (about 60 from Yahoo when not signed in), for the 11 signals that need no option chain. IV is the prior VIX close. Gamma signals are left out because past open interest is not available.
- **Live log**: every signal, every 30 minutes from 10:00 to 15:30 ET on real-time data, in `DATA_DIR/signals/`. Needs `PAPER` on.

Averages are over snapshots and the t-stat groups them by session. (Averaging per session first is biased against any trend signal, even on a random walk.) A row says "Holds up" only with 20+ independent sessions, a t-stat that clears a bar rising with the number of combinations tested, and an edge in both halves of the period. Treat even those as candidates until later sessions confirm them. The ranking does not change the bot's trades. Data: `/api/rank?src=history|live&win=close|gap|week&min=10`.

## Quant levels
The chart's **Quant levels** toggle rebuilds the levels of a third-party thinkorswim script ("Intraday Quant Levels") from our own chains. Checked against the script for Dec 3, 2026, all 15 SPX, SPY and QQQ levels matched exactly:
- **MP**: max pain of the next expiration after today. **MP 0DTE**: max pain of today's expiration.
- **AG**: strike with the most call plus put gamma of the next expiration. **P1 / N1**: most positive and most negative net gamma strikes of that expiration.
- All are computed once from the previous session's last archived chain, as of when it was saved, so they stay fixed all day, as the script's do.
- **±EM**: today's open ± the 0DTE ATM straddle at the previous close (the script prices it before the open; ours ran 4–13% higher). **±yEM** is the same for the day before; the script shades between the two.
- /ES gets SPX levels plus the live ES–SPX basis (the script draws them unshifted).

The script's `th_r`, `yrr` and `yrb` (labels and the inner edge of its shaded zone) could not be pinned down from one day. The **Next exp** expiration set and the **AG** level are also available live, like the other sets. The bot logs two watch-only signals from these, *Open ± 0DTE move* and *Next-exp gamma (Quant levels)*, which don't affect trades until the ranker shows they hold up. Data: `/api/quant?symbol=SPY&date=YYYY-MM-DD`.

**Close vs pre-market vs open.** `quantcompare.mjs` also builds the set from fresh chains at 8:00, 9:00, 9:15 and 9:25 ET (the latest with real open interest counts as pre-market) and at 9:32 ET. At 16:30 it scores all three on the day's 1-minute bars: how often each level held when touched, how far the close finished from AG and max pain, whether the open ± move held, and the two Quant signals every 5 minutes. Days are saved in `DATA_DIR/quant-compare/`; running totals at `/api/quant-compare`.

## Bounce test
`bounce.mjs` asks what SPY does when it comes back to a level. A touch counts once price has been at least 0.15 sigma away; from the close of the 5-minute bar that touches, it scores which comes first: 0.25 sigma away from the level (bounce) or through it (break). It ranks every level (session VWAP, 2D AVWAP, prior day high/low/close, opening range, today's open), every signal agreeing with the bounce, and every combination up to 6. A random walk scores 50%; shifted placebo levels are shown as a second check. "Bounces" or "Breaks" needs 20+ sessions, a t-stat that clears a bar for the number of combinations tested, and the same result in both halves.
- **Price levels**: about 180 sessions of Schwab 5-minute bars (about 60 days from Yahoo when not signed in).
- **With SPX gamma levels**: call wall, put wall, flip, AG, NG and power strike from the 3-minute flow log, in SPY prices, plus the logged gamma signals. Builds up from each live session.

Results through Dec 2, 2026 (167 sessions, 3,986 combinations): nothing proven. Session VWAP bounced 40% of the time (356 touches, t -3.6) and 2D AVWAP 57% (174 touches, t 2.2). Data: `/api/bounce?src=history|live&min=20`.

## Keeping it running
`node keep-alive.mjs` starts the server when nothing answers on the port and restarts it if it stops or hangs. If you started the server by hand it only watches, then takes over when that one stops. `npm run restart` restarts the server it runs; `node keep-alive.mjs stop` stops both. Log: `DATA_DIR/server.log`. The computer still has to be awake.

**Watchdog (recommended).** `powershell -ExecutionPolicy Bypass -File install-watchdog.ps1` installs the Windows scheduled task "GammaDesk watchdog". It runs `watchdog.ps1` at sign-in and every 15 minutes around the clock from Sunday to Friday. When the server isn't answering, it starts keep-alive hidden, so no window or app has to stay open. It shows a Windows notification on weekdays from 7:30 to 16:45, or any time it can't bring the server back. To watch it in a window instead, double-click `start-gammadesk.cmd` (or run `node keep-alive.mjs` in a terminal); if that window is closed, the watchdog brings GammaDesk back hidden within 15 minutes. For a phone alert too, set `GAMMADESK_NTFY_TOPIC` in `.env` to a private, hard-to-guess ntfy topic. Log: `DATA_DIR/watchdog.log`. Remove it with `install-watchdog.ps1 -Remove`.

The paper account and the bot's memory are saved crash-safe, with an hourly `*.backup.json` beside them. A damaged or missing account file is restored from its backup. To start a new account on purpose, stop the server and delete `paper-account.json` and `paper-account.backup.json`.

## Daily review
`review.mjs` writes `DATA_DIR/reviews/YYYY-MM-DD.json` at 16:30 ET each trading day: the kind of day it was, account P/L, what went right and wrong, why trades were skipped, how each logged signal did, and a root cause for every closed trade. A trade's result is split into price, time, volatility/quotes and costs by re-pricing its legs at their entry volatility, so the split is an estimate. Sessions missed while the server was off are filled in later and flagged. See the Paper Account tab, or `/api/reviews`.

## Bot learning
At each entry decision the paper trader saves every candidate trade per horizon, with its price, signals (counted and watch-only) and the gate that kept it out (`DATA_DIR/decisions/YYYY-MM-DD.json`). At 17:10 ET `learner.mjs` replays every candidate through the archived SPY chains to expiration, so the bot sees what the trades it did not take would have done. Days without a saved decision are rebuilt from the archive with every signal the bot reads: the morning SPY chain, the SPX and QQQ chains from the same slot (and /ES as SPX plus the ES–SPX basis from the archived 5-minute bars), the SPX flow recorded up to that moment, Quant levels from the prior session's chain, and the bars before it. For each decision it writes the gaps (the trade taken vs the best one available, which gate held the better one back, which signals pointed at it). It feeds those outcomes into the bot's learned memory, then measures signal edges, the wall veto, strategy-family results, exit plans and confluence ranges.

Confluence ranges: for each strategy family and horizon (days to expiration) it tabulates what each number of confluences did (return on risk and how often the profit target was hit) among trades that pass the other conviction rules, and finds the best range so far. It can move that family's minimum one step (between 3 and 8; the default is 6) or add a ceiling when trades with more confluences did worse.

Signal combinations: every pair and triple of signals (counted or watch-only) that backed the same thesis is tracked per trading day: how often its trades made money, a Wilson lower bound on that rate (what we can be fairly sure of), the earlier and later halves of the history, target hits and return on risk. A combination is "proven" with 12+ days, a strict lower bound (z 2.5, because hundreds are tested) of 55%, 55%+ in both halves and a positive return. This is a report only.

Watch-only test signals (`public/js/extra.js`, history from `prior.mjs`): wall migration since the prior close, gamma strength vs the last 5 sessions, share of gamma expiring today, fresh positioning (volume above open interest), charm and vanna hedging flows, put skew change since the prior close, 0DTE vs next-day IV, put/call volume vs recent sessions, expected move used so far, QQQ vs SPY strength, relative volume, and the market calendar (`public/js/events.js`: monthly and quarterly expirations, jobs report, FOMC days; add CPI days by hand and extend the FOMC list each year).

Evidence is counted in trading days, not candidates or horizons: comparisons are made inside each decision, averaged over the day's horizons (they share one market move), then tested across days. It changes at most 2 settings a day, one step each, and only with 12+ days of evidence at t ≥ 2. Each change is on probation for 10 days and is reverted if it does not hold up. Every idea is remembered in `DATA_DIR/learning/state.json`: a reverted idea needs more evidence next time, and an idea that worked before is recognized and needs less. The gamma signals, the gamma veto, sizing and the reward floor are never changed automatically. The journal is in `DATA_DIR/learning/journal.jsonl`, the Paper Account tab, and `/api/learning`.

## Archive
On every trading day the server saves the full SPY, SPX and QQQ option chains (with the computed gamma levels) every 30 minutes from 10:00 to 15:30 ET and at 15:45, and the day's 1-minute and 5-minute bars for SPY, SPX, QQQ, VIX and /ES at 16:20 ET, to `DATA_DIR/archive/YYYY-MM-DD/` (gzipped JSON, about 10–15 MB a day). Every 15 minutes from 9:45 to 16:00 ET it also saves a gamma profile for each symbol (`<SYM>-gamma-HHMM.json.gz`): open interest, volume and call/put GEX by strike, the levels, and the gamma curve, for the daily, weekly and monthly expiration sets. Each file lists the expirations it used; at 16:00 the daily set has already rolled to the next expiration. After a few weeks this is the data for a backtest on real gamma levels. Progress shows in the Backtest tab and at `/api/archive`. The server must be running at those times; a full chain may be taken up to 14 minutes late and a gamma profile up to 7; after that it is skipped. Chains with no open interest are not saved. The daily review flags days with gaps.

Add a new confluence signal by adding a block in `buildSignals()`.

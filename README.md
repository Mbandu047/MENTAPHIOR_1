# Mentaphior Solutions

## Signup welcome email

Account creation can send a welcome email through Resend. Copy `.env.example` to `.env`, set `RESEND_API_KEY` and `TITANFORGE_EMAIL_FROM`, then restart Mentaphior Solutions. Resend requires a verified sender domain; keep the API key private. `.env` is excluded from Git. If delivery is not configured or temporarily fails, the local account is still created and the sign-up dialog reports that email was not sent. Accounts and sign-in sessions are still stored on this computer; welcome email delivery does not sync accounts between devices.

Local-first trading workspace foundation with a responsive dashboard, SQLite journaling, editable risk limits, journal-based performance analytics, and a local MetaTrader 5 bridge. The bridge reads account, open-position, historical-deal, and candle data and supports explicitly confirmed market-order and close requests with server-side risk checks.

## Run in Visual Studio Code
Requirements: Windows x64, Node.js 20+, and an MT5 desktop terminal logged into an account. Python and the MetaTrader5 package are installed in this project-local environment, without adding Python to the system PATH.

Start the dashboard by double-clicking `Start-TITANFORGE.bat`. It launches Node directly from the standard Windows installation folder, so `npm` does not need to be on the terminal PATH. To start it from a VS Code terminal instead:

```powershell
& "C:\Program Files\nodejs\node.exe" server.js
```

Open http://127.0.0.1:4173, open MT5, and sign into the account you want to use. Click **Connect MT5** in the dashboard to start the local bridge and connect to that active terminal session. The dashboard does not start the bridge until you click Connect. Both services listen only on localhost; the default bridge and dashboard ports are 4180 and 4173.

To rebuild the Python environment later:
```powershell
.\.python\python.exe -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

## Current functionality
- Displays actual MT5 balance, equity, free margin, current position count, and today's realized deal P&L while the bridge is connected.
- Imports MT5 deals into a local deduplication table using account and deal ticket keys.
- Creates or updates journal rows for positions identified in deal history; partial exits are grouped by MT5 position identifier. Open positions are journaled with open status and are excluded from completed performance statistics.
- Synchronizes account history on dashboard startup and every five minutes, with a manual sync button.
- Saves manual journal entries and risk limits to `data/mentaphior.sqlite`.
- Analytics uses closed trades with an exit price and recorded net P&L, excluding incomplete and open records.
- No broker passwords are stored by this app. The bridge reuses the active MT5 terminal session.
- Market order placement and position closure are available only through a broker quote preview, configured risk checks, a short lived confirmation token, and a separate final confirmation in the app. Real account execution is disabled unless `MENTAPHOR_LIVE_ENABLED=1` is explicitly set for the dashboard process.
- The risk lock starts enabled. Do not unlock it until you have reviewed the account mode, position limits, stop and target, and broker contract specifications.

## Data and limitations
- MT5 history synchronization reads up to ten years of deal history from the terminal. Each closed position is summarized from its associated entry and exit deals, including commission and swap. The account history available from the broker/terminal is authoritative.
- The bridge and dashboard bind to localhost. Do not expose either local server to public networks.
- Only deals with a matching position identifier and an identifiable entry are summarized into journal rows. Deposit/withdrawal and balance operations are kept out of the trade journal.
- The current demo account can have no positions or recent deals; empty lists are valid. No sample trading data is inserted.

## Verification
- Python 3.14.11 and MetaTrader5 5.0.6231 installed into the project-local `.python` and `.venv` folders.
- Python bridge successfully connected to the running FxPro MT5 demo terminal and returned account, quotes, and candle data.
- Node API successfully proxied account/position/deal and candle data from the bridge. The UI rejects order preview while the risk lock is enabled.
- Duplicate-safe sync was called twice; it returned the same deal count and did not create duplicate journal rows.
- Python and JavaScript syntax checks passed. Trade sending and closing have not been exercised; keep the app locked until reviewing your broker settings and testing from a demo account.

## Troubleshooting
- If the dashboard says the bridge is unavailable, start the Python bridge first and confirm MT5 is open and connected.
- If port 4173 or 4180 is occupied, stop the older process before starting another copy.
- If the terminal is installed outside the default location, set `$env:MT5_TERMINAL='C:\path\to\terminal64.exe'` before starting the bridge.
- If pip must be used again, activate no global environment; use `.\.venv\Scripts\python.exe -m pip`.


## Charts and execution controls
- Live MT5 ticks and account positions/pending orders are polled once per second while the page is visible. The chart updates the current candle and quote line from each MT5 tick; historical candles are refreshed every 60 seconds. M1 through monthly timeframes are available.
- The confluence checklist is manual and saved in this browser. It never auto-confirms chart observations.
- Market Intelligence shows broker quotes where those symbols are available. Fundamental notes and psychology check-ins are user-entered and saved in this browser. The MT5 economic calendar is read from the attached calendar publisher EA. Coach insights use recorded journal data and require 20 completed trades. Reports export the journal to CSV or open the browser print dialog.
- Theme and display timezone are saved in this browser. Email access and remote mobile access are not connected in this local build.
- Market orders require a stop loss and take profit, a valid live quote, broker-valid volume, configured risk limits, a server-side preview token, and a separate final confirmation. Preview tokens expire after 60 seconds and are single use.
- Risk settings start locked. Demo/contest orders can only be requested after the user unlocks trading and saves risk settings. Real-account order requests also require `MENTAPHOR_LIVE_ENABLED=1` in the Node server environment. No order has been placed while building or testing these controls.
- Open positions are listed with a separate preview and final confirmation for closure. Live submission results are presented as successful only when MT5 returns a confirmed retcode.
- Live order-send behavior has not been exercised. Test with an MT5 demo account after checking current symbol contract specifications and risk settings.

## MT5 calendar and entry safeguards
- The built-in MT5 calendar is published by `mt5/MentaphiorCalendarBridge.mq5`, a read-only Expert Advisor. In MetaEditor, open the file, compile it, then copy/attach the EA to any chart in the same MT5 terminal used by the Python bridge. It writes `MentaphiorCalendar.json` to MT5's Common\Files folder every 60 seconds; the local bridge reads that file. Keep the EA running for calendar data and new order previews.
- New app orders fail closed when the calendar publisher is missing or its data is older than three minutes. High-impact events for either currency in the selected pair block new orders from 30 minutes before through 30 minutes after the event. Closing an open position remains available.
- The app caps new trade entries at two per Africa/Nairobi calendar day and resets the count at 00:00 EAT. It checks MT5 opening deals plus orders already confirmed by the app, so trades placed elsewhere in the terminal also count once they appear in account history.
- The chart has time and price scale controls, user-selected up/down candle colors, and markers for synced MT5 positions and journaled trades. Adding a manual journal entry captures the current chart by default. App-placed and app-closed positions also receive a chart capture when the sync records are available.
- The calendar publisher and new UI changes must be restarted/reloaded after updating the source. The EA is not auto-installed or attached to MT5 by the dashboard.
- For this running copy, the Python bridge uses port 4181 and the dashboard uses port 4173. To start them in VS Code terminals: `$env:MENTAPHOR_MT5_PORT='4181'; .\.venv\Scripts\python.exe mt5_bridge.py` and `$env:PORT='4173'; $env:MENTAPHOR_MT5_BRIDGE_URL='http://127.0.0.1:4181'; node server.js`.



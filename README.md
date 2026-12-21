# Krikbuzz Live

A real-time cricket match centre. A ball simulator runs an always-live demo match (`demo`), one delivery every 3 seconds, looping forever. The API and WebSocket hub fan each ball out to every connected fan. Fans can predict overs, chat, and ask questions of the match data.

## Run it

```bash
npm install
npm start            # http://localhost:3000  (PORT and TICK_MS env vars override)
npm test             # 11 contract and behaviour tests
```

Admin accounts are the emails in `ADMIN_EMAILS` (default `admin@krikbuzz.dev`). Admins can use `POST /api/matches/demo/simulate` to advance the match instantly.

## Contract

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | `{email,password,name}` → 201 `{token,user}` |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}`, 401 on failure |
| GET | `/api/matches` | `{ matches: [...] }` |
| GET | `/api/matches/:id/balls?since=<seq>` | `{ balls: [...] }`, every ball with seq greater than `since` |
| WS | `/ws?matchId=demo&since=<seq>` | replays missed balls, sends `{type:"ready"}`, then live messages |
| POST | `/api/matches/:id/predictions` | `{innings, over, bucket}`, bucket `0-5`, `6-10` or `11+`. 201, 409 if locked or duplicate |
| GET | `/api/matches/:id/leaderboard` | `{ leaderboard: [...] }` |
| POST | `/api/matches/:id/chat` | `{text}`. 201, 429 over 5 per 10 s, 422 if moderated |
| POST | `/api/matches/:id/ask` | `{question}` → `{ answer }` |
| POST | `/api/matches/:id/simulate` | admin only, `{count}` |

WebSocket message types: `ball`, `ready`, `chat`, `leaderboard`, `innings_end`, `match_end`.

## How the requirements are met

**Reconnect replay (M3).** The client stores the highest `seq` it has rendered and reconnects with `?since=<seq>`. The server sends every missed ball in order, then `ready`, then live balls. Node runs single-threaded and the replay loop is synchronous, so no live ball can slip in between replay and joining the room. The client also dedupes by `seq`, so a ball delivered twice is shown once.

**Predictions (M4).** The open over is always `ceil(legalBalls / 6)`. It locks the moment its first legal ball is bowled, because the number then moves to the next over. One prediction per fan per over is enforced by a composite key. When the over completes, runs in that over are bucketed and each prediction scores 10 (exact bucket) or 3 (adjacent). If an innings ends mid-over, open predictions are voided rather than guessed.

**AI does not invent stats (M6).** Commentary is built only from the ball's own fields. "Ask the match" is a deterministic query layer. Every number it returns is computed from stored balls: top scorers, wicket-takers, run rate, boundaries, leaderboard. Questions it cannot map to data get an explicit refusal, not a guess. The test suite checks the answer against an independent recount of the stored balls.

**Chat (M5).** Each message is checked against the rate limit first, then moderation. Blocked messages still count toward the limit, so spamming abuse also gets throttled.

**Auth and roles (M1).** Passwords use scrypt with a per-user salt. Tokens are HMAC-signed with expiry and are verified on every request. Roles are read from the server-side user record, never from the token body.

**Engineering.** Summaries are generated on each innings end (G2 highlights). Clients that cannot keep up (1 MB buffered) are dropped rather than allowed to stall the fan-out.

## Known limits (honest list)

- **Storage is in-memory.** Restarting the server resets the match and accounts. The `users`, `predictions`, `balls` and `chatLog` structures are the seam for Postgres.
- **Single instance.** Redis pub/sub for multi-instance fan-out (G1) is not wired in. The `broadcast` function is the one place to change.
- **Commentary is templated, not LLM-generated.** Templates were chosen so commentary can never block the feed or invent facts. An LLM can be called after `commentary()` returns, with the same ball data as input and a timeout.
- **Moderation uses a placeholder blocklist.** A production build calls an LLM classifier first and falls back to the blocklist when it fails.
- **Not yet built:** push notifications, offline PWA, voice Q&A.

## What breaks first at 100,000 fans

1. **The single WebSocket process.** At 100k sockets, one Node process runs out of file descriptors and CPU for fan-out. The fix is several gateway instances subscribed to Redis pub/sub, with sticky load balancing.
2. **Replay cost.** A client reconnecting with `since=0` late in a match gets the whole array. The fix is a per-match ring buffer of recent balls plus a database for older ones, and snapshots, so a reconnect loads the scoreboard once and then the tail.
3. **Per-ball JSON serialisation and sends.** Serialising once helps, but 100k sends per ball need binary or delta messages and batching at the gateway.
4. **The thundering herd on the open-over prediction.** Everyone predicts in the same second. Writes must be idempotent and the leaderboard should be computed from a materialised view or a counter, not a full scan.
5. **Chat moderation latency.** If the LLM classifier sits in the request path, it becomes the bottleneck. Moderate asynchronously with the blocklist as the synchronous gate.

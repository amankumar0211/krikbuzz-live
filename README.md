# Krikbuzz Live

A real-time cricket match centre. A ball simulator drives an always-live demo match (`demo`), one delivery every 3 seconds, looping forever. The API and WebSocket hub fan every ball out to every connected fan. Fans can predict overs, chat, ask questions of the match data, and turn on wicket alerts.

## Architecture

```
browser (PWA, service worker)
   │  HTTP (REST)              │  WebSocket /ws?matchId=demo&since=<seq>
   ▼                           ▼
┌──────────── Node instance (×N, stateless apart from its own sockets) ────────┐
│ app.js     REST API, auth, rate limit, moderation, Ask, push subscribe      │
│ hub.js     per-client replay-then-live ordering, heartbeat, backpressure     │
│ simulator  one transaction per ball; leader elected via advisory lock        │
│ llm.js     Groq / Gemini adapter, timeouts, every output validated           │
│ push.js    Web Push (VAPID) for wickets                                      │
└──────────────┬───────────────────────────────┬───────────────────────────────┘
               │ SQL                           │ pub/sub channel krikbuzz:match
               ▼                               ▼
          PostgreSQL 16                    Redis 7
   users, balls, match_state,
   predictions, chat, summaries,
   push subscriptions
```

Postgres is the source of truth. Redis carries live messages between instances, so a ball published by one instance reaches fans on every instance. Without `REDIS_URL` the bus delivers in-process, which is the single-instance mode.

## Run it

You need Node 18+, Postgres, and Redis (optional, for more than one instance):

```bash
npm install
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/krikbuzz
export REDIS_URL=redis://localhost:6379        # optional; enables several instances
export TOKEN_SECRET=dev-secret
npm start                                       # http://localhost:3000
npm test                                        # 40 tests passed in the latest verified local run
npm run test:browser                            # 11 checks in headless Chrome (set CHROME_PATH)
npm run loadtest -- --urls http://localhost:3000 --clients 50 --seconds 30
```

Tests use `TEST_DATABASE_URL` (default `postgres://postgres:postgres@localhost:5432/krikbuzz_test`) and truncate that database first.

With Docker: copy `.env.example` to `.env`, set `TOKEN_SECRET`, then run `docker compose up --build`. The app is served on `http://localhost:8080` through nginx, over two app instances.

Admin accounts are the emails in `ADMIN_EMAILS`. Admins can call `POST /api/matches/demo/simulate` to advance the match immediately.

## Configuration

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string (required) |
| `REDIS_URL` | Enables multi-instance fan-out (G1) |
| `TOKEN_SECRET` | HMAC key for bearer tokens (set it in production) |
| `ADMIN_EMAILS` | Comma-separated emails that get the admin role |
| `TICK_MS` | Ball interval, default 3000 |
| `LLM_PROVIDER` | `none` (default), `groq` or `gemini` |
| `GROQ_API_KEY`, `GROQ_MODEL` | Groq key and model (default `llama-3.1-8b-instant`) |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Gemini key and model (default `gemini-1.5-flash`) |
| `LLM_TIMEOUT_MS` | Per-call LLM timeout, default 2000 |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push keys for wicket alerts |

## Endpoints

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | `{email,password,name}` → 201 `{token,user}` |
| POST | `/api/auth/login` | `{email,password}` → 200 `{token,user}`; 401 on failure |
| GET | `/api/matches` | `{ matches: [...] }` |
| GET | `/api/matches/:id` | scoreboard: runs, wickets, overs (legal balls), run rate, open over |
| GET | `/api/matches/:id/balls?since=<seq>` | `{ balls: [...] }`, every ball with seq greater than `since` |
| WS | `/ws?matchId=demo&since=<seq>` | replays missed balls, sends `{type:"ready"}`, then live messages |
| POST | `/api/matches/:id/predictions` | `{innings, over, bucket}`, bucket `0-5`, `6-10` or `11+`. 201; 409 if locked or duplicate |
| GET | `/api/matches/:id/leaderboard` | `{ leaderboard: [...] }` |
| GET | `/api/matches/:id/chat` | last 50 messages |
| POST | `/api/matches/:id/chat` | `{text}`. 201; 429 over 5 per 10 s; 422 if moderated |
| POST | `/api/matches/:id/ask` | `{question}` → `{ answer, source, intent }` |
| GET | `/api/matches/:id/summaries` | innings summaries, each with 3 highlights |
| POST | `/api/matches/:id/simulate` | admin only; `{count}` |
| GET | `/api/push/key` | VAPID public key and whether push is enabled |
| POST | `/api/push/subscribe` | stores a Web Push subscription; auth required |

WebSocket message types: `ball`, `ready`, `commentary` (an AI line that replaces the template), `chat`, `leaderboard`, `innings_end`, `match_end`.

## Requirement coverage

**M1 Auth and roles.** Passwords are hashed with scrypt and a per-user salt. Tokens are HMAC-signed and expire after 12 hours. Roles come from the database, never from the token. Admin-only routes return 403 to fans. Tested.

**M2 Live feed and data model.** Every delivery is a row in `balls` with a gapless `seq`. `seq` comes from `match_state.last_seq`, incremented under a row lock. The scoreboard counts legal balls only. Tested, including a check that the scoreboard agrees with a recount of the stored balls.

**M3 Realtime.** A ball reaches each client as soon as its transaction commits. Redis carries it between instances. On reconnect, `since` triggers the replay: the server reads missed balls from Postgres in order, queues any live ball that arrives during that read, flushes the queue without duplicates, then sends `ready`. Load-tested (see below).

**M4 Predictions.** The open over is `ceil(legalBalls / 6)`. The prediction insert takes `FOR SHARE` on the state row, and the simulator's ball insert takes `FOR UPDATE` on it. So a prediction cannot land after its over has started, even under concurrent load. One prediction per fan per over is enforced by the primary key. When an over ends, the simulator settles its open predictions in the same transaction: 10 points for the exact bucket, 3 for the adjacent one. An innings that ends mid-over voids its open predictions. The leaderboard broadcasts live.

**M5 Fan chat.** Chat is broadcast over the bus. The rate limit (5 messages per 10 seconds) is counted in Postgres, so it holds across instances, and blocked attempts count too. Moderation combines an LLM verdict (`{abusive: true}`) with a blocklist that always applies. A blocked message returns 422.

**M6 AI.**
- *(a) Commentary.* Every ball gets a deterministic template line, stored with the ball, so the feed never waits for a model. An LLM line is generated afterwards, in the background. It's accepted only if every number and name in it appears in that ball's facts and it has at most 20 words. Accepted lines replace the template in the client.
- *(b) Ask the match.* Intent comes from keyword rules first. Only if those fail does the LLM classify the question, and it can only pick from a fixed list. Every number and name in the answer is computed from stored balls. An LLM phrasing is used only if it passes the grounding check. A model that invents a number is caught, and the plain data answer is shown instead. Questions outside the list get an explicit refusal.

**M7 Product quality.** Mobile-first layout with loading, empty, error and offline states. Keyboard operable, labelled inputs, and `aria-live` regions for the scoreboard, feed, predictions and answers.

**G1 Two instances with Redis pub/sub.** Tested: a client on instance B receives a ball produced by instance A, and a chat message posted to A. Two instances simulating concurrently still advance the sequence exactly once per ball.

**G2 Innings summary.** Three highlights are computed from the innings' stored balls when it ends, and broadcast as `innings_end`.

**Bonus.**
- *Wicket push notifications.* Web Push with VAPID. The page subscribes, the service worker shows the notification, and expired subscriptions are removed. Subscription storage is tested. Delivery through a real browser push service is not.
- *PWA offline scorecard.* The service worker caches the app shell and match data (network first, cache fallback). Chat, auth and Ask are never cached. The page shows an offline banner.
- *Voice Ask.* Uses the browser's speech recognition where it exists. The button stays hidden otherwise.

## Test results

Everything below was run in this build environment, with Postgres 16 and Redis 7 running locally.

**Automated tests: `npm test`, 40 of 40 passing in the latest verified local run (2026-12-27).**
- Unit tests for the pure logic: over counting, scoring, the prediction window, innings rules, stats, and the grounding validators.
- Integration tests against real Postgres: the API contract, roles, sequencing, the scorecard, replay after reconnect, the 1-second live check, predictions, persistence across a restart, chat limits and moderation, the Ask and commentary guardrails, PWA assets, and push subscription.
- Web Push coverage: a wicket sends a VAPID-signed, encrypted request to a fake HTTPS push service, and a 410 response removes the subscription. The fake service is local, so this does not prove delivery through a real browser push service.
- Multi-instance tests over Redis: fan-out across instances, and exactly-once sequencing under concurrent simulation.

**Browser smoke test: `npm run test:browser`, 11 of 11 passing** in headless Chrome at a 390px mobile viewport:
live connection, feed rendering, a live ball arriving without a reload, a prediction locking in, the leaderboard, posting chat, a grounded Ask answer, service worker registration and control, an offline reload that shows the last scorecard with an offline banner, no horizontal overflow, and labelled controls. No page errors.

The browser test found a real bug: the service worker wrote match data to its cache after the response had been sent, so nothing was stored and the offline scorecard was empty. It is fixed, and the test now checks it.

**Load test (`scripts/loadtest.js`).** 50 WebSocket fans across two instances sharing one Postgres and one Redis, a ball every second, 30 seconds:

| Measure | Result |
|---|---|
| Clients ready | 50 / 50 |
| Balls produced | 33 |
| Deliveries expected / received | 1650 / 1650 |
| Missing, duplicate, out-of-order | 0, 0, 0 |
| Latency p50 / p95 / p99 / max | 4 / 9 / 15 / 16 ms |
| Share delivered within 1 s | 100% |

The same test, run through the nginx load balancer in front of two instances, passed too: 30 fans, zero missing, duplicate or out-of-order deliveries. That shows WebSocket upgrades work through the proxy.

These are same-machine runs. They show the fan-out path meets the 1-second target at this scale. They are not a test over a public network or with phones on mobile links.

**Config checks.** The nginx config passes `nginx -t`. The compose file parses, with the five expected services and the environment wiring for both app instances.

## Not verified

- **Public deployment.** This build environment can't reach public hosting providers, so the 50-client check on a live link is still to do. Deploy the compose stack, or a managed Postgres and Redis plus two instances, then run `npm run loadtest -- --urls https://<your-host>`.
- **Docker image.** The Docker daemon runs here, but the sandbox can't reach Docker Hub to pull `node:22-alpine`, so the image hasn't been built. The Dockerfile's steps are checked: a production install with `npm ci --omit=dev` works, and `node server.js` starts from the same file layout. The compose file itself hasn't been run.
- **LLM providers.** There's no route to Groq or Gemini from here. The adapter and every fallback are tested with an injected fake model. Real provider calls, their latency and their output quality are unmeasured.
- **Push delivery through a real browser push service.** The send path is tested against a local fake endpoint. Whether FCM or Mozilla's service delivers it to a device is unverified.
- **Voice Ask.** The button only appears where the browser offers speech recognition. Headless Chrome has no microphone, so voice input was not exercised.
- **Real phones.** The browser tests ran in a mobile-sized Chrome viewport on desktop, not on a device.

## Known limits

- Ask loads the match's balls and computes the stats in Node. That's fine for one match, but it won't stay cheap across many. The next step is SQL aggregates.
- Moderation makes one LLM call per chat message. Under load it should move to asynchronous review, with the blocklist as the synchronous gate.
- The sequence lock serialises every ball write on one row. At one ball every few seconds that's fine. It limits write throughput, so multi-match scale needs one row per match (already the design) and sharding by match.
- Tokens are stateless and can't be revoked before they expire (12 hours).

## What breaks first at 100,000 fans

1. **Socket capacity per instance.** Each instance holds one socket per fan. At 100k, each instance needs its own budget of file descriptors, memory and send-loop CPU. The fix is more gateway instances, each subscribed to Redis, behind a load balancer. The G1 design already does this. The next step is a separate, horizontally scaled gateway tier.
2. **Replay reads.** A fan who reconnects late in a match reads up to the whole match from Postgres. At 100k reconnects that's a thundering herd of reads. The fix is a per-match in-memory ring of recent balls on each gateway, a snapshot endpoint for the scoreboard, and a short cache for `since` queries.
3. **Redis pub/sub is fire-and-forget.** A subscriber that drops a message doesn't get it back. Clients recover through `since` replay, which keeps this safe, but each lost message turns into a database read. Redis Streams with consumer offsets would make delivery exact.
4. **Prediction spikes.** Everyone predicts within the same second, all taking `FOR SHARE` on one row, while the simulator needs `FOR UPDATE` on that same row. Writes queue behind the lock. The fix is a batched prediction queue, with locking decided by the simulator's sequence number rather than by row locks.
5. **LLM and moderation in the request path.** Chat moderation calls a model for every message. Under a surge, timeouts pile up. The fix is an asynchronous moderation queue, plus cached verdicts for repeated messages.

## Walkthrough answers

**How does a reconnecting fan get the balls it missed?** The client sends the highest `seq` it has rendered. The server accepts the socket and registers it straight away, but live balls go into a per-client queue while the server reads `balls where seq > since` from Postgres in pages of 500 and sends them in order. It then flushes the queued live balls with a higher `seq`, and sends `ready`. Because the queue and the replay are both keyed on `seq`, a ball is never sent twice, skipped, or sent out of order. The client also drops any `seq` it has already shown.

**How do you stop the AI inventing stats?** The model never supplies numbers. Facts are computed from stored balls first, and the model can only choose from a fixed list of intents or rephrase those facts. Every model output is checked: each number and each player name in it must appear in the facts, and number words such as "ninety-nine" count as numbers. If the check fails, the plain data answer is shown instead. Questions the data can't answer are refused. The tests include a model that returns "999 runs", and check that it is rejected.

**What breaks first at 100,000 fans?** Per-instance socket capacity and the replay read path. See the list above.


## Test accounts

There is no pre-created public reviewer account. Reviewers can create their own fan account using the Sign Up form or the API:

```http
POST /api/auth/signup
Content-Type: application/json

{
  "email": "your-email@example.com",
  "password": "your-password-at-least-8-characters",
  "name": "Your Name"
}
```

A successful signup returns a bearer token and a user with the `fan` role. Use the same email and password in the Login form later. Do not use automated-test credentials on the public deployment. Admin access is controlled separately by server configuration.



## AI usage log

The AI Match Assistant and other AI-assisted features use the following workflow:

- **Question intent:** deterministic keyword and intent rules run first. Common spelling mistakes and Romanized Hinglish variants are normalized by the match-question logic.
- **Optional classification:** if deterministic intent matching does not identify a supported question and an LLM provider is configured, the adapter can classify it into the fixed intent list.
- **Grounded answers:** answer facts and statistics are calculated from stored match-ball data. Model-generated phrasing is accepted only after factual validation; otherwise the deterministic answer is used.
- **Commentary:** deterministic commentary is available immediately. Optional model commentary is generated separately and validated against the delivery facts.
- **Chat moderation:** an optional model verdict is combined with the local blocklist. If the model is unavailable, the blocklist remains the fallback.
- **Provider configuration:** `LLM_PROVIDER=none` is the default. Groq and Gemini require their respective environment variables and API keys. No API key is committed to this repository.
- **Limitations:** the assistant only answers supported match-data questions. It does not have unrestricted access to external facts or future match results. Romanized Hinglish support does not imply full Devanagari-language support.

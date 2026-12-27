# KrikBuzz Live - Architecture

## 1. System overview

KrikBuzz Live is a real-time cricket match application. A server-side simulator produces deliveries, the API persists match data in PostgreSQL, and WebSocket clients receive replayed and live events.

```mermaid
flowchart TB
    Browser[Browser / PWA]
    API[Node.js REST API]
    WS[WebSocket Hub]
    SIM[Match Simulator]
    AI[Optional LLM Adapter]
    PG[(PostgreSQL)]
    REDIS[(Redis Pub/Sub)]
    PUSH[Web Push]

    Browser -->|HTTP| API
    Browser <-->|WebSocket| WS
    API --> PG
    SIM --> PG
    SIM --> WS
    WS <--> REDIS
    API --> AI
    SIM --> AI
    API --> PUSH
    PG --> API
```

## 2. Main components

| Component | Responsibility |
|---|---|
| `server.js` | Starts and configures the application instance. |
| `src/app.js` | REST routes, authentication, authorization and request handling. |
| `src/db.js` | PostgreSQL schema, migrations, queries and persistence. |
| `src/logic.js` | Pure cricket scoring, innings, prediction and validation logic. |
| `src/hub.js` | WebSocket connections, replay ordering, live delivery and backpressure. |
| Simulator | Generates deliveries and persists match-state changes. |
| `src/llm.js` | Optional Groq/Gemini integration with deterministic fallbacks. |
| `src/push.js` | Web Push subscription and wicket notification handling. |
| Redis | Cross-instance pub/sub fan-out when configured. |

## 3. Data model

The schema is defined in `src/db.js`.

| Table | Purpose | Important fields / constraints |
|---|---|---|
| `users` | Fan and admin accounts | UUID primary key; unique email; role check; password hash. |
| `match_state` | Current match and innings state | Match ID primary key; score, wickets, legal balls, crease and sequence. |
| `balls` | Persisted delivery history | Sequence primary key; batter, bowler, runs, extras, wicket, score and commentary. |
| `predictions` | Fan over predictions and settlement | User foreign key; composite primary key per match, innings, over and user. |
| `chat_messages` | Persisted fan messages | Message UUID; user foreign key; text and timestamp. |
| `chat_attempts` | Chat rate-limit attempts | User ID and timestamp; indexed by user and time. |
| `innings_summaries` | Computed innings highlights | Composite primary key for match, match number and innings; JSONB highlights. |
| `push_subscriptions` | Browser push subscriptions | Endpoint primary key; user ID and JSONB subscription. |

### Main relationships

- One user can create multiple predictions and chat messages.
- Predictions and chat messages reference `users.id`.
- Match state and ball records are associated by match ID.
- An innings summary is identified by match ID, match number and innings.
- Push subscriptions associate a browser endpoint with a user.

The schema does not declare foreign keys for every match-related relationship; the descriptions above reflect application-level associations where applicable.

## 4. Important data flows

### Delivery and live updates

1. The simulator obtains a transaction and locks the match-state row.
2. It calculates the next delivery using shared scoring logic.
3. Match state and the ball record are persisted in PostgreSQL.
4. After commit, the live event is published to connected clients.
5. Redis distributes events across instances when configured.

### Reconnection and replay

A client supplies its last received sequence using the `since` query parameter. The server replays later persisted balls in sequence order, queues concurrent live events during replay, flushes the queue without duplicates, and then sends the ready event.

### Predictions

Prediction writes use a shared lock on the match-state row. Simulator writes use an update lock. This prevents a prediction from being accepted after the relevant over has started. Prediction uniqueness is enforced by a composite primary key.

### Authentication

Signup validates the email, name and minimum password length. Passwords are stored as salted scrypt hashes. Login verifies the password and returns a signed bearer token. Protected routes load the user and role from the database; admin-only operations enforce authorization on the server.

## 5. AI and factual safeguards

- Deterministic intent matching runs before optional model classification.
- The supported intent list constrains model classification.
- Match statistics are computed from stored delivery records.
- Model phrasing is checked against the computed facts.
- Invalid or unavailable model output falls back to deterministic behavior.
- Commentary is generated without delaying the persisted delivery.
- Moderation uses a local blocklist when an LLM verdict is unavailable.

The default provider is `none`. Groq and Gemini are optional and require configuration through environment variables.

## 6. Technology choices and trade-offs

| Choice | Benefit | Trade-off |
|---|---|---|
| PostgreSQL | Durable source of truth and transactional consistency. | Match-state row locking serializes delivery updates for a match. |
| Redis pub/sub | Cross-instance live event fan-out. | Pub/sub is not durable; reconnect replay relies on PostgreSQL. |
| WebSockets | Low-latency live updates. | Each application instance must manage its connected sockets and backpressure. |
| Deterministic scoring | Repeatable and testable cricket rules. | New scoring rules require explicit code changes. |
| Optional LLM adapter | Natural-language classification and generated phrasing. | External calls can fail, time out or add latency; deterministic fallback is required. |
| Stateless signed tokens | Simple bearer-token authentication. | Tokens cannot be individually revoked before expiry without additional state. |

## 7. Scaling considerations

The current design supports multiple application instances with Redis fan-out and PostgreSQL-backed replay. At larger fan counts, likely pressure points include socket capacity, replay reads, prediction bursts, and synchronous moderation calls.

Potential next steps include a dedicated WebSocket gateway tier, recent-ball caching, SQL aggregation for match statistics, asynchronous moderation, and durable event streaming if stronger delivery guarantees are required.

## 8. Verification and limitations

The latest reported local automated test run on 2026-12-27 passed 40 of 40 tests. This is a local test result, not a claim that every optional external integration or public deployment behavior has been independently verified.

See the README sections **Test results**, **Not verified**, and **Known limits** for test scope and outstanding verification details.

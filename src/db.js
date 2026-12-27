// Postgres persistence. The match-state row is locked FOR UPDATE by the simulator and FOR SHARE by
// prediction writes, so a prediction can never land after its over has started.
import pg from 'pg';
import { MATCH_ID, freshInnings, openOverFor, scoreOf } from './logic.js';

const SCHEMA = [
  `create table if not exists users (
     id uuid primary key,
     email text unique not null,
     name text not null,
     role text not null check (role in ('fan','admin')),
     password_hash text not null,
     created_at timestamptz not null default now())`,
  `create table if not exists match_state (
     match_id text primary key,
     match_no int not null, innings int not null, target int,
     legal int not null, runs int not null, wickets int not null,
     crease int[] not null, next_batter int not null, over_runs int not null,
     last_seq bigint not null)`,
  `create table if not exists balls (
     seq bigint primary key,
     match_id text not null, match_no int not null, innings int not null,
     over_no int not null, legal boolean not null, ball_no int,
     batter text not null, bowler text not null, runs int not null,
     extra text, total int not null, wicket_kind text, wicket_batter text,
     score jsonb not null, open_over int not null,
     commentary text not null, commentary_source text not null default 'template',
     ts bigint not null)`,
  `create index if not exists balls_match_innings on balls(match_id, match_no, innings)`,
  `create table if not exists predictions (
     match_id text not null, match_no int not null, innings int not null, over_no int not null,
     user_id uuid not null references users(id), bucket text not null,
     status text not null default 'open', points int, actual text, runs int,
     created_at timestamptz not null default now(),
     primary key (match_id, match_no, innings, over_no, user_id))`,
  `create table if not exists chat_messages (
     id uuid primary key, match_id text not null, user_id uuid not null references users(id),
     user_name text not null, text text not null, ts bigint not null)`,
  `create index if not exists chat_match_ts on chat_messages(match_id, ts)`,
  `create table if not exists chat_attempts (
     id bigserial primary key, user_id uuid not null, ts bigint not null)`,
  `create index if not exists chat_attempts_user on chat_attempts(user_id, ts)`,
  `create table if not exists innings_summaries (
     match_id text not null, match_no int not null, innings int not null,
     highlights jsonb not null, primary key (match_id, match_no, innings))`,
  `create table if not exists push_subscriptions (
     endpoint text primary key, user_id uuid not null, subscription jsonb not null)`,
];

export function createPool(connectionString) {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function migrate(pool) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('select pg_advisory_xact_lock(8421)'); // two instances starting together must not race
    for (const stmt of SCHEMA) await c.query(stmt);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export const rowToBall = (r) => ({
  seq: Number(r.seq),
  matchNo: r.match_no,
  innings: r.innings,
  over: r.over_no,
  legal: r.legal,
  ballNo: r.ball_no,
  batter: r.batter,
  bowler: r.bowler,
  runs: r.runs,
  extra: r.extra,
  total: r.total,
  extras: r.total - r.runs,
  type: 'ball',
  ballInOver: r.ball_no,
  wicket: r.wicket_kind ? { batter: r.wicket_batter, kind: r.wicket_kind } : null,
  score: r.score,
  openOver: r.open_over,
  commentary: r.commentary,
  commentarySource: r.commentary_source,
  ts: Number(r.ts),
});

const stateFromRow = (r) => ({
  matchNo: r.match_no,
  innings: r.innings,
  target: r.target,
  legal: r.legal,
  runs: r.runs,
  wickets: r.wickets,
  crease: r.crease,
  nextBatter: r.next_batter,
  overRuns: r.over_runs,
  lastSeq: Number(r.last_seq),
});

// Creates the match-state row on first use, then locks it. Pass 'update' or 'share'.
export async function lockState(c, mode = 'update') {
  await c.query(
    `insert into match_state (match_id, match_no, innings, target, legal, runs, wickets, crease, next_batter, over_runs, last_seq)
     values ($1,1,1,null,0,0,0,'{0,1}',2,0,0) on conflict (match_id) do nothing`,
    [MATCH_ID]
  );
  const lock = mode === 'share' ? 'for share' : 'for update';
  const r = await c.query(`select * from match_state where match_id = $1 ${lock}`, [MATCH_ID]);
  return stateFromRow(r.rows[0]);
}

export async function saveState(c, st, lastSeq) {
  await c.query(
    `update match_state set match_no=$2, innings=$3, target=$4, legal=$5, runs=$6, wickets=$7,
       crease=$8, next_batter=$9, over_runs=$10, last_seq=$11 where match_id=$1`,
    [MATCH_ID, st.matchNo, st.innings, st.target, st.legal, st.runs, st.wickets,
      st.crease, st.nextBatter, st.overRuns, lastSeq]
  );
}

export async function insertBall(c, b) {
  await c.query(
    `insert into balls (seq, match_id, match_no, innings, over_no, legal, ball_no, batter, bowler, runs,
       extra, total, wicket_kind, wicket_batter, score, open_over, commentary, ts)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [b.seq, MATCH_ID, b.matchNo, b.innings, b.over, b.legal, b.ballNo, b.batter, b.bowler, b.runs,
      b.extra, b.total, b.wicket?.kind ?? null, b.wicket?.batter ?? null, b.score, b.openOver, b.commentary, b.ts]
  );
}

export async function settleOver(c, matchNo, innings, overNo, runs, bucket, pts) {
  const open = await c.query(
    `select user_id, bucket from predictions
     where match_id=$1 and match_no=$2 and innings=$3 and over_no=$4 and status='open'`,
    [MATCH_ID, matchNo, innings, overNo]
  );
  for (const p of open.rows) {
    await c.query(
      `update predictions set status='scored', runs=$5, actual=$6, points=$7
       where match_id=$1 and match_no=$2 and innings=$3 and over_no=$4 and user_id=$8`,
      [MATCH_ID, matchNo, innings, overNo, runs, bucket, pts(p.bucket, bucket), p.user_id]
    );
  }
  return open.rowCount;
}

export async function voidOpen(c, matchNo, innings) {
  await c.query(
    `update predictions set status='void', points=0 where match_id=$1 and match_no=$2 and innings=$3 and status='open'`,
    [MATCH_ID, matchNo, innings]
  );
}

export async function ballsOfInnings(c, matchNo, innings) {
  const r = await c.query(
    `select * from balls where match_id=$1 and match_no=$2 and innings=$3 order by seq`,
    [MATCH_ID, matchNo, innings]
  );
  return r.rows.map(rowToBall);
}

export async function insertSummary(c, matchNo, innings, highlights) {
  await c.query(
    `insert into innings_summaries (match_id, match_no, innings, highlights) values ($1,$2,$3,$4)
     on conflict (match_id, match_no, innings) do update set highlights=excluded.highlights`,
    [MATCH_ID, matchNo, innings, JSON.stringify(highlights)]
  );
}

export function createDb(pool) {
  const q = (text, params) => pool.query(text, params);
  return {
    pool,
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('begin');
        const out = await fn(c);
        await c.query('commit');
        return out;
      } catch (e) {
        await c.query('rollback').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },

    async getState() {
      const r = await q('select * from match_state where match_id=$1', [MATCH_ID]);
      return r.rows[0] ? stateFromRow(r.rows[0]) : { ...freshInnings(1, 1), lastSeq: 0 };
    },

    async ballsAfter(since, limit = 500) {
      const r = await q('select * from balls where match_id=$1 and seq > $2 order by seq limit $3', [MATCH_ID, since, limit]);
      return r.rows.map(rowToBall);
    },

    async ballsForMatchNoAfter(matchNo, since, limit = 500) {
      const r = await q(
        'select * from balls where match_id=$1 and match_no=$2 and seq > $3 order by seq limit $4',
        [MATCH_ID, matchNo, since, limit]
      );
      return r.rows.map(rowToBall);
    },

    async ballsForMatchNo(matchNo) {
      const r = await q('select * from balls where match_id=$1 and match_no=$2 order by seq', [MATCH_ID, matchNo]);
      return r.rows.map(rowToBall);
    },

    async leaderboard(matchNo) {
      const r = await q(
        `select p.user_id, u.name,
           coalesce(sum(p.points) filter (where p.status='scored'), 0)::int as points,
           count(*)::int as predictions,
           count(*) filter (where p.status='scored')::int as settled,
           count(*) filter (where p.status='void')::int as void
         from predictions p join users u on u.id = p.user_id
         where p.match_id=$1 and p.match_no=$2
         group by p.user_id, u.name
         order by points desc, u.name`,
        [MATCH_ID, matchNo]
      );
      return r.rows.map((x) => ({ userId: x.user_id, name: x.name, points: x.points, predictions: x.predictions, settled: x.settled, void: x.void }));
    },

    async createUser(u) {
      await q('insert into users (id, email, name, role, password_hash) values ($1,$2,$3,$4,$5)',
        [u.id, u.email, u.name, u.role, u.passwordHash]);
    },

    async ensureAdmin(u) {
      await q(
        `insert into users (id, email, name, role, password_hash)
         values ($1,$2,$3,'admin',$4)
         on conflict (email) do update
         set name=excluded.name, role='admin', password_hash=excluded.password_hash`,
        [u.id, u.email, u.name, u.passwordHash]
      );
    },
    async userByEmail(email) {
      const r = await q('select * from users where email=$1', [email]);
      return r.rows[0] ?? null;
    },
    async userById(id) {
      const r = await q('select * from users where id=$1', [id]);
      return r.rows[0] ?? null;
    },

    async recordAttempt(userId, ts) {
      await q('insert into chat_attempts (user_id, ts) values ($1,$2)', [userId, ts]);
    },
    async countAttempts(userId, sinceTs) {
      const r = await q('select count(*)::int as n from chat_attempts where user_id=$1 and ts > $2', [userId, sinceTs]);
      return r.rows[0].n;
    },
    async insertChat(m) {
      await q('insert into chat_messages (id, match_id, user_id, user_name, text, ts) values ($1,$2,$3,$4,$5,$6)',
        [m.id, MATCH_ID, m.user.id, m.user.name, m.text, m.ts]);
    },
    async recentChat(limit = 50) {
      const r = await q(
        `select * from (select * from chat_messages where match_id=$1 order by ts desc limit $2) t order by ts`,
        [MATCH_ID, limit]
      );
      return r.rows.map((x) => ({ id: x.id, user: { id: x.user_id, name: x.user_name }, text: x.text, ts: Number(x.ts) }));
    },

    async summaries() {
      const r = await q('select * from innings_summaries where match_id=$1 order by match_no, innings', [MATCH_ID]);
      return r.rows.map((x) => ({ matchNo: x.match_no, innings: x.innings, highlights: x.highlights }));
    },

    async saveSubscription(userId, sub) {
      await q(
        `insert into push_subscriptions (endpoint, user_id, subscription) values ($1,$2,$3)
         on conflict (endpoint) do update set user_id=excluded.user_id, subscription=excluded.subscription`,
        [sub.endpoint, userId, JSON.stringify(sub)]
      );
    },
    async allSubscriptions() {
      const r = await q('select endpoint, subscription from push_subscriptions');
      return r.rows.map((x) => ({ endpoint: x.endpoint, subscription: x.subscription }));
    },
    async deleteSubscription(endpoint) {
      await q('delete from push_subscriptions where endpoint=$1', [endpoint]);
    },
    async truncateAll() {
      await q('truncate chat_messages, chat_attempts, predictions, balls, innings_summaries, push_subscriptions, match_state, users restart identity cascade');
    },
  };
}

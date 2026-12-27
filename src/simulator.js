// Ball simulator. Each delivery is one Postgres transaction that row-locks the match state, so
// two instances can never write the same seq. Only the advisory-lock holder runs the timer;
// admin "simulate" can call step() from any instance safely.
import {
  MATCH_ID, applyDelivery, afterInnings, randomDelivery, bucketFor, pointsFor, summarizeInnings, validateCommentary,
} from './logic.js';
import * as store from './db.js';
import * as llm from './llm.js';

const LEADER_KEY = 728341;

export function createSimulator({ pool, db, bus, push, log = console.error, rnd }) {
  let timer = null;
  let electTimer = null;
  let lockClient = null;
  let isLeader = false;

  async function step() {
    const c = await pool.connect();
    let result;
    try {
      await c.query('begin');
      const st = await store.lockState(c, 'update');
      const { state, ball, overEnded, inningsEnded } = applyDelivery(st, randomDelivery(rnd), rnd);
      const seq = st.lastSeq + 1;
      ball.seq = seq;
      ball.ts = Date.now();
      await store.insertBall(c, ball);

      if (overEnded) {
        await store.settleOver(c, st.matchNo, st.innings, overEnded.over, overEnded.runs,
          bucketFor(overEnded.runs), pointsFor);
      }

      let summary = null;
      if (inningsEnded) {
        await store.voidOpen(c, st.matchNo, st.innings);
        const inningsBalls = await store.ballsOfInnings(c, st.matchNo, st.innings);
        summary = summarizeInnings(inningsBalls, state);
        await store.insertSummary(c, st.matchNo, st.innings, summary);
      }
      const next = inningsEnded ? afterInnings(state) : state;
      await store.saveState(c, next, seq);
      await c.query('commit');
      result = { ball, overEnded, inningsEnded, summary, finishedMatch: inningsEnded && st.innings === 2 ? st.matchNo : null, st };
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw e;
    } finally {
      c.release();
    }

    // Everything below runs after commit, so no client ever sees a ball that was not stored.
    const { ball, overEnded, inningsEnded, summary, finishedMatch, st } = result;
    await bus.publish({ type: 'ball', ...ball, commentarySource: 'template' });
    if (overEnded) {
      await bus.publish({ type: 'leaderboard', leaderboard: await db.leaderboard(st.matchNo) });
    }
    if (inningsEnded) {
      await bus.publish({ type: 'innings_end', innings: st.innings, matchNo: st.matchNo, highlights: summary });
      if (finishedMatch) await bus.publish({ type: 'match_end', matchNo: finishedMatch });
    }
    if (ball.wicket) push.notifyWicket(ball).catch(log);
    enhanceCommentary(ball).catch(log); // never awaited: the feed does not wait for the model
    return ball;
  }

  async function enhanceCommentary(ball) {
    const facts = {
      batter: ball.batter,
      bowler: ball.bowler,
      runs: ball.runs,
      extra: ball.extra,
      wicket: ball.wicket?.kind ?? null,
      score: `${ball.score.runs}/${ball.score.wickets}`,
      overs: ball.score.overs,
    };
    const text = await llm.commentaryLine(facts);
    if (!validateCommentary(text, { ...facts, names: [ball.batter, ball.bowler] })) return;
    await pool.query('update balls set commentary=$2, commentary_source=$3 where match_id=$1 and seq=$4',
      [MATCH_ID, text, 'llm', ball.seq]);
    await bus.publish({ type: 'commentary', seq: ball.seq, text, source: 'llm' });
  }

  async function elect() {
    if (isLeader) return;
    try {
      if (!lockClient) {
        lockClient = await pool.connect();
        lockClient.on('error', () => { isLeader = false; lockClient = null; });
      }
      const r = await lockClient.query('select pg_try_advisory_lock($1) as ok', [LEADER_KEY]);
      isLeader = r.rows[0].ok;
    } catch (e) {
      log('leader election failed', e.message);
      lockClient?.release(true);
      lockClient = null;
      isLeader = false;
    }
  }

  return {
    step,
    get isLeader() { return isLeader; },
    start(tickMs) {
      elect();
      electTimer = setInterval(elect, 2000);
      timer = setInterval(() => {
        if (!isLeader) return;
        step().catch((e) => log('tick failed', e.message));
      }, tickMs);
    },
    async stop() {
      clearInterval(timer);
      clearInterval(electTimer);
      if (lockClient) {
        lockClient.release(true); // closing the session releases the advisory lock
        lockClient = null;
      }
      isLeader = false;
    },
  };
}

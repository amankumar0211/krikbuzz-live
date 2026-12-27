// "Ask the match". All numbers and names come from stored match data.
import {
  INTENTS, matchIntent, battingStats, bowlingStats, leaders, overLabel, validateAnswer,
} from './logic.js';
import * as llm from './llm.js';

export const REFUSAL =
  "I can't answer that from this match's data. I can tell you the score, run rate, top scorer, top bowler, boundary count and prediction leader.";

function factsFor(intent, { balls, state, leaderboard, question }) {
  switch (intent) {
    case 'top_scorer': {
      const top = leaders(battingStats(balls), 'runs');
      return top.length ? { intent, names: top.map(p => p.name), runs: top[0].runs, balls: top[0].balls } : { intent, none: true };
    }
    case 'top_bowler': {
      const top = leaders(bowlingStats(balls), 'wickets');
      return top.length ? { intent, names: top.map(p => p.name), wickets: top[0].wickets } : { intent, none: true };
    }
    case 'score':
      return { intent, runs: state.runs, wickets: state.wickets, overs: overLabel(state.legal), innings: state.innings, target: state.target ?? undefined };
    case 'run_rate': {
      const rr = state.legal ? +((state.runs * 6) / state.legal).toFixed(2) : 0;
      return { intent, runRate: rr, runs: state.runs, overs: overLabel(state.legal) };
    }
    case 'boundaries':
      return { intent, fours: balls.filter(b => b.runs === 4).length, sixes: balls.filter(b => b.runs === 6).length };
    case 'total_runs':
      return { intent, totalRuns: balls.reduce((sum, b) => sum + Number(b.total ?? (b.runs + (b.extras ?? 0))), 0) };
    case 'player_sixes': {
      const q = question.toLowerCase();
      const player = [...new Set(balls.map(b => b.batter).filter(Boolean))]
        .find(name => q.includes(name.toLowerCase()));
      return player
        ? { intent, names: [player], sixes: balls.filter(b => b.batter === player && b.runs === 6).length }
        : { intent, none: true };
    }
    case 'leaderboard': {
      const lead = leaderboard[0];
      return lead ? { intent, names: [lead.name], points: lead.points } : { intent, none: true };
    }
    default:
      return { intent: 'unsupported' };
  }
}

function render(f) {
  switch (f.intent) {
    case 'top_scorer':
      return f.none ? 'No batter has scored a run yet.'
        : `${f.names.join(' and ')}: ${f.runs} runs off ${f.balls} balls, the top scorer so far in this match.`;
    case 'top_bowler':
      return f.none ? 'No bowler has taken a wicket yet.'
        : `${f.names.join(' and ')}: ${f.wickets} wicket${f.wickets > 1 ? 's' : ''} so far.`;
    case 'score':
      return `Innings ${f.innings}: ${f.runs}/${f.wickets} after ${f.overs} overs${f.target ? `, target ${f.target}` : ''}.`;
    case 'run_rate':
      return `Innings run rate is ${f.runRate.toFixed(2)}: ${f.runs} runs in ${f.overs} overs.`;
    case 'boundaries':
      return `So far in this match there have been ${f.fours} fours and ${f.sixes} sixes.`;
    case 'total_runs':
      return `There have been ${f.totalRuns} total runs in this match so far.`;
    case 'player_sixes':
      return f.none ? 'I cannot verify that player from this match data.'
        : `${f.names[0]} has hit ${f.sixes} sixes so far.`;
    case 'leaderboard':
      return f.none ? 'Nobody has placed a prediction in this match yet.'
        : `${f.names[0]} leads the prediction board with ${f.points} points.`;
    default:
      return REFUSAL;
  }
}

export async function answerQuestion({ db, state, question }) {
  const deterministicIntent = matchIntent(question);
  let intent = deterministicIntent;

  if (!intent && llm.configured()) intent = await llm.classifyIntent(question);
  if (!intent || !INTENTS.includes(intent)) intent = 'unsupported';

  if (intent === 'unsupported') return { answer: REFUSAL, source: 'refusal', intent };

  const balls = await db.ballsForMatchNo(state.matchNo);
  const leaderboard = intent === 'leaderboard'
    ? await db.leaderboard(state.matchNo)
    : [];

  const facts = factsFor(intent, { balls, state, leaderboard, question });
  const plain = render(facts);

  if (deterministicIntent) return { answer: plain, source: 'data', intent };

  if (!facts.none && llm.configured()) {
    const phrased = await llm.phrase(question, facts);
    if (validateAnswer(phrased, facts, plain)) return { answer: phrased, source: 'llm', intent };
  }

  return { answer: plain, source: 'data', intent };
}

import { Redis } from '@upstash/redis';
import {
  createEmptyAnswers,
  createEmptyScores,
  getDefaultTeamName,
  QUESTION_DURATION_SECONDS,
  TEAM_COUNT,
  TOTAL_QUESTIONS,
} from '../src/gameConfig.js';
import { correctSequencesByActivity } from '../src/problemMeta.js';

const sessionCodeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let redisClient = null;

function getRedisClient() {
  if (redisClient) {
    return redisClient;
  }

  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

  if (!url || !token) {
    throw new Error(
      'Vercel Redis 연결 정보가 없습니다. Upstash Redis 연동 후 환경 변수를 다시 배포해 주세요.',
    );
  }

  redisClient = new Redis({ url, token });
  return redisClient;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function normalizeSessionCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function getMetaKey(code) {
  return `neuron-mission:session:${code}:meta`;
}

function getAnswerKey(code, teamNumber) {
  return `neuron-mission:session:${code}:answer:${teamNumber}`;
}

function getScoreKey(code, teamNumber) {
  return `neuron-mission:session:${code}:score:${teamNumber}`;
}

function buildDeadline() {
  return new Date(Date.now() + QUESTION_DURATION_SECONDS * 1000).toISOString();
}

function sanitizeTeamNames(teamNames) {
  const nextTeamNames = {};

  for (let teamNumber = 1; teamNumber <= TEAM_COUNT; teamNumber += 1) {
    const providedName = teamNames?.[teamNumber] || teamNames?.[String(teamNumber)] || '';
    nextTeamNames[String(teamNumber)] = String(providedName).trim() || getDefaultTeamName(teamNumber);
  }

  return nextTeamNames;
}

function sanitizeSequence(sequence) {
  if (!Array.isArray(sequence)) {
    return [];
  }

  return sequence.slice(0, 10).map((card, index) => ({
    id: Number(card?.id ?? index + 1),
    text: String(card?.text || '').trim(),
    type: card?.type === 'trap' ? 'trap' : 'correct',
  }));
}

function calculateScore(sequence, correctSequence, submittedAt, deadlineAt) {
  let score = 0;

  const hasAllCorrectCards = correctSequence.every((card) =>
    sequence.some((selectedCard) => selectedCard.text === card),
  );

  if (hasAllCorrectCards && sequence.length === correctSequence.length) {
    score += 1;
  }

  const submittedSequence = sequence.map((card) => card.text);
  const isCorrect = JSON.stringify(submittedSequence) === JSON.stringify(correctSequence);

  if (isCorrect) {
    score += 6;
  }

  const hasTrapCard = sequence.some((card) => card.type === 'trap');
  if (!hasTrapCard) {
    score += 1;
  }

  if (
    deadlineAt &&
    Number.isFinite(new Date(deadlineAt).getTime()) &&
    new Date(submittedAt).getTime() <= new Date(deadlineAt).getTime()
  ) {
    score += 2;
  }

  return {
    isCorrect,
    score,
  };
}

function createEmptyAnswerRow() {
  return Array(TOTAL_QUESTIONS).fill(null);
}

function createEmptyScoreRow() {
  return Array(TOTAL_QUESTIONS).fill(0);
}

async function readSession(code) {
  const redis = getRedisClient();
  const meta = await redis.get(getMetaKey(code));

  if (!meta) {
    return null;
  }

  const teamNumbers = Array.from({ length: TEAM_COUNT }, (_, index) => index + 1);
  const answers = createEmptyAnswers();
  const scores = createEmptyScores();

  const [answerRows, scoreRows] = await Promise.all([
    Promise.all(teamNumbers.map((teamNumber) => redis.get(getAnswerKey(code, teamNumber)))),
    Promise.all(teamNumbers.map((teamNumber) => redis.get(getScoreKey(code, teamNumber)))),
  ]);

  teamNumbers.forEach((teamNumber, index) => {
    answers[String(teamNumber)] = Array.isArray(answerRows[index])
      ? answerRows[index]
      : createEmptyAnswerRow();
    scores[String(teamNumber)] = Array.isArray(scoreRows[index])
      ? scoreRows[index]
      : createEmptyScoreRow();
  });

  return {
    ...meta,
    answers,
    scores,
  };
}

async function writeTeamState(code, teamNumber, answersRow, scoresRow) {
  const redis = getRedisClient();
  await Promise.all([
    redis.set(getAnswerKey(code, teamNumber), answersRow),
    redis.set(getScoreKey(code, teamNumber), scoresRow),
  ]);
}

async function resetAllTeams(code) {
  const writes = [];

  for (let teamNumber = 1; teamNumber <= TEAM_COUNT; teamNumber += 1) {
    writes.push(writeTeamState(code, teamNumber, createEmptyAnswerRow(), createEmptyScoreRow()));
  }

  await Promise.all(writes);
}

async function createNewSession(payload) {
  const redis = getRedisClient();
  const activityTab = payload?.activityTab === 'unconditional' ? 'unconditional' : 'conscious';
  const teamNames = sanitizeTeamNames(payload?.teamNames);

  for (let attempt = 0; attempt < 20; attempt += 1) {
    let sessionCode = '';

    for (let index = 0; index < 6; index += 1) {
      const randomIndex = Math.floor(Math.random() * sessionCodeAlphabet.length);
      sessionCode += sessionCodeAlphabet[randomIndex];
    }

    const metaKey = getMetaKey(sessionCode);
    const exists = await redis.exists(metaKey);
    if (exists) {
      continue;
    }

    const session = {
      activityTab,
      createdAt: new Date().toISOString(),
      currentQuestion: 0,
      phase: 'lobby',
      questionDeadlineAt: null,
      sessionCode,
      teamNames,
      updatedAt: new Date().toISOString(),
    };

    await redis.set(metaKey, session);
    await resetAllTeams(sessionCode);
    return {
      ...session,
      answers: createEmptyAnswers(),
      scores: createEmptyScores(),
    };
  }

  throw new Error('세션 코드를 만드는 데 실패했습니다.');
}

async function updateTeacherSession(code, teacherAction) {
  const redis = getRedisClient();
  const metaKey = getMetaKey(code);
  const session = await redis.get(metaKey);

  if (!session) {
    return null;
  }

  let nextSession = { ...session };

  switch (teacherAction) {
    case 'startGame':
      nextSession = {
        ...nextSession,
        currentQuestion: 0,
        phase: 'mission',
        questionDeadlineAt: buildDeadline(),
      };
      break;
    case 'showAnimation':
      nextSession = {
        ...nextSession,
        phase: 'animation',
        questionDeadlineAt: null,
      };
      break;
    case 'nextQuestion':
      if (nextSession.currentQuestion >= TOTAL_QUESTIONS - 1) {
        nextSession = {
          ...nextSession,
          phase: 'results',
          questionDeadlineAt: null,
        };
      } else {
        nextSession = {
          ...nextSession,
          currentQuestion: nextSession.currentQuestion + 1,
          phase: 'mission',
          questionDeadlineAt: buildDeadline(),
        };
      }
      break;
    case 'showResults':
      nextSession = {
        ...nextSession,
        phase: 'results',
        questionDeadlineAt: null,
      };
      break;
    case 'restart':
      nextSession = {
        ...nextSession,
        currentQuestion: 0,
        phase: 'lobby',
        questionDeadlineAt: null,
      };
      await resetAllTeams(code);
      break;
    default:
      throw new Error('알 수 없는 교사 작업입니다.');
  }

  nextSession.updatedAt = new Date().toISOString();
  await redis.set(metaKey, nextSession);
  return readSession(code);
}

async function submitAnswer(code, payload) {
  const redis = getRedisClient();
  const teamIndex = Number(payload?.teamIdx);
  const teamKey = String(teamIndex);

  if (!Number.isInteger(teamIndex) || teamIndex < 1 || teamIndex > TEAM_COUNT) {
    throw new Error('모둠 번호가 올바르지 않습니다.');
  }

  const session = await redis.get(getMetaKey(code));
  if (!session) {
    return null;
  }

  const questionIndex = session.currentQuestion;
  const problems = correctSequencesByActivity[session.activityTab] || correctSequencesByActivity.conscious;
  const correctSequence = problems[questionIndex];

  if (!correctSequence) {
    throw new Error('문제 정보를 찾을 수 없습니다.');
  }

  const [answersRow, scoresRow] = await Promise.all([
    redis.get(getAnswerKey(code, teamIndex)),
    redis.get(getScoreKey(code, teamIndex)),
  ]);

  const nextAnswersRow = Array.isArray(answersRow) ? answersRow : createEmptyAnswerRow();
  const nextScoresRow = Array.isArray(scoresRow) ? scoresRow : createEmptyScoreRow();

  const submittedAt = new Date().toISOString();
  const sanitizedSequence = sanitizeSequence(payload?.sequence);
  const { isCorrect, score } = calculateScore(
    sanitizedSequence,
    correctSequence,
    submittedAt,
    session.questionDeadlineAt,
  );

  nextAnswersRow[questionIndex] = {
    isCorrect,
    score,
    sequence: sanitizedSequence,
    submittedAt,
  };
  nextScoresRow[questionIndex] = score;

  await writeTeamState(code, teamIndex, nextAnswersRow, nextScoresRow);

  const fullSession = await readSession(code);
  if (fullSession) {
    fullSession.teamNames = {
      ...fullSession.teamNames,
      [teamKey]:
        fullSession.teamNames?.[teamKey] || fullSession.teamNames?.[teamIndex] || getDefaultTeamName(teamIndex),
    };
  }
  return fullSession;
}

export default {
  async fetch(request) {
    try {
      if (request.method === 'GET') {
        const url = new URL(request.url);
        const code = normalizeSessionCode(url.searchParams.get('code'));

        if (!code) {
          return json({ error: '세션 코드를 입력해 주세요.' }, 400);
        }

        const session = await readSession(code);

        if (!session) {
          return json({ error: '해당 세션을 찾을 수 없습니다.' }, 404);
        }

        return json({ session });
      }

      if (request.method !== 'POST') {
        return json({ error: '지원하지 않는 요청입니다.' }, 405);
      }

      const body = await request.json().catch(() => null);

      if (!body?.action) {
        return json({ error: '요청 형식이 올바르지 않습니다.' }, 400);
      }

      if (body.action === 'create') {
        const session = await createNewSession(body.payload);
        return json({ session }, 201);
      }

      const code = normalizeSessionCode(body.code);

      if (!code) {
        return json({ error: '세션 코드가 필요합니다.' }, 400);
      }

      if (body.action === 'teacherAction') {
        const updatedSession = await updateTeacherSession(code, body.teacherAction);

        if (!updatedSession) {
          return json({ error: '해당 세션을 찾을 수 없습니다.' }, 404);
        }

        return json({ session: updatedSession });
      }

      if (body.action === 'submitAnswer') {
        const updatedSession = await submitAnswer(code, body.payload);

        if (!updatedSession) {
          return json({ error: '해당 세션을 찾을 수 없습니다.' }, 404);
        }

        return json({ session: updatedSession });
      }

      return json({ error: '지원하지 않는 작업입니다.' }, 400);
    } catch (error) {
      return json({ error: error.message || '세션 처리 중 오류가 발생했습니다.' }, 500);
    }
  },
};

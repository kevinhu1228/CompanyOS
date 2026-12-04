import { describe, expect, test } from 'bun:test';
import { isParkedAnswerShownInCall, parseParkedQuestionAnswer } from '../turn/answered-question-step';
import { buildParkedAnswers } from './transcript';

type Turn = Parameters<typeof buildParkedAnswers>[0][number];

const askTurn = (question: string): Turn =>
  ({
    user: { blocks: [{ type: 'text', text: 'Write my portfolio' }] },
    blocks: [{ type: 'tool_call', name: 'question', input: { questions: [{ question }] } }],
  }) as unknown as Turn;

const answerTurn = (text: string): Turn =>
  ({ user: { blocks: [{ type: 'text', text, synthetic: true }] }, blocks: [] }) as unknown as Turn;

describe('buildParkedAnswers', () => {
  const answerText = 'You asked:\n> What should the  page\n> lead with?\nAbout me';

  test('a parked answer attaches to its question call, matched by question text', () => {
    const parked = buildParkedAnswers([askTurn('What should the page lead with?'), answerTurn(answerText)]);
    expect(parked.byQuestion.get('What should the page lead with?')?.answers).toEqual([['About me']]);
    expect(isParkedAnswerShownInCall(parked, parseParkedQuestionAnswer(answerText)!)).toBe(true);
  });

  test('the answer keeps its own row when its question call is not loaded', () => {
    const parked = buildParkedAnswers([answerTurn(answerText)]);
    expect(isParkedAnswerShownInCall(parked, parseParkedQuestionAnswer(answerText)!)).toBe(false);
  });

  test('a person\'s own message shaped like an answer is not read as one', () => {
    const own = { user: { blocks: [{ type: 'text', text: answerText }] }, blocks: [] } as unknown as Turn;
    expect(buildParkedAnswers([own]).byQuestion.size).toBe(0);
  });
});

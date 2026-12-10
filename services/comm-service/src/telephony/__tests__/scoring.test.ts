import { describe, expect, it } from 'vitest';
import { scoreCallTranscript } from '../scoring.js';
import { STUB_TRANSCRIPT } from '../transcription.js';

const GOOD_CALL =
  'Hello, this is Nadia from Nexus, thank you for taking my call. ' +
  'I am following up on the quotation we sent. Do you have five minutes? ' +
  'Which package did you have in mind? And how many users would that be? ' +
  'The annual licence covers twenty users and support, and the price includes onboarding. ' +
  'Would next Tuesday work for a short call with our engineer? ' +
  'Perfect, I will send an invitation and a written summary today. ' +
  'Thank you again for your time, and I look forward to Tuesday.';

const WEAK_CALL =
  'Hi. So the product does a lot of things and we have been building it for a while and it ' +
  'covers many areas of the business including sales and marketing and support and reporting ' +
  'and it is used by many customers in the region and beyond. That is it.';

describe('scoreCallTranscript', () => {
  it('rewards a call that opens, asks, discusses price and agrees a next step', () => {
    const result = scoreCallTranscript(GOOD_CALL);
    const codes = result.reasons.map((r) => r.code);
    expect(codes).toContain('OPENED_WITH_GREETING');
    expect(codes).toContain('DISCOVERY_QUESTIONS');
    expect(codes).toContain('NEXT_STEP_AGREED');
    expect(codes).toContain('PRICE_DISCUSSED');
    expect(result.score).toBeGreaterThanOrEqual(80);
  });

  it('scores a call with no questions and no next step lower', () => {
    const good = scoreCallTranscript(GOOD_CALL).score;
    const weak = scoreCallTranscript(WEAK_CALL).score;
    expect(weak).toBeLessThan(good);
    expect(weak).toBeLessThanOrEqual(55);
  });

  it('explains every point it moved', () => {
    const result = scoreCallTranscript(GOOD_CALL);
    expect(result.reasons.length).toBeGreaterThan(0);
    for (const reason of result.reasons) {
      expect(reason.code).toMatch(/^[A-Z_]+$/);
      expect(reason.detail.length).toBeGreaterThan(0);
      expect(typeof reason.delta).toBe('number');
    }
    const sum = result.reasons.reduce((total, r) => total + r.delta, 50);
    expect(result.score).toBe(Math.max(0, Math.min(100, Math.round(sum))));
  });

  it('penalises a customer asking to stop', () => {
    const withNegative = scoreCallTranscript(
      GOOD_CALL + ' Honestly the customer said stop calling, they are not interested.'
    );
    expect(withNegative.signals.hasNegativeLanguage).toBe(true);
    expect(withNegative.reasons.map((r) => r.code)).toContain('NEGATIVE_LANGUAGE');
    expect(withNegative.score).toBeLessThan(scoreCallTranscript(GOOD_CALL).score);
  });

  it('flags a monologue', () => {
    const long = 'word '.repeat(60) + '. Hello, next step is tomorrow.';
    expect(scoreCallTranscript(long).reasons.map((r) => r.code)).toContain('MONOLOGUE');
  });

  it('never leaves 0-100, and is stable for the same text', () => {
    const empty = scoreCallTranscript('');
    expect(empty.score).toBeGreaterThanOrEqual(0);
    expect(empty.score).toBeLessThanOrEqual(100);
    expect(scoreCallTranscript(GOOD_CALL)).toEqual(scoreCallTranscript(GOOD_CALL));
    expect(scoreCallTranscript(STUB_TRANSCRIPT).score).toBeGreaterThanOrEqual(70);
  });
});

/**
 * Call scoring.
 *
 * A deterministic read of the transcript: the score is the sum of named signals,
 * and every point that moved it is reported with the reason. A sales manager can
 * argue with a reason; a single number out of a model they cannot inspect is
 * worth nothing on a coaching call, and an unexplained score that changes between
 * two identical transcripts is worse than no score.
 *
 * Nothing here calls out, and nothing here pretends to judge the deal. It scores
 * the conversation: did the agent open, ask, agree a next step, and avoid the
 * things that end calls badly.
 */

export interface ScoreReason {
  code: string;
  detail: string;
  delta: number;
}

export interface ScoreSignals {
  wordCount: number;
  questionsAsked: number;
  longestSentenceWords: number;
  hasGreeting: boolean;
  hasNextStep: boolean;
  mentionsPrice: boolean;
  hasNegativeLanguage: boolean;
}

export interface CallScore {
  /** 0-100. */
  score: number;
  reasons: ScoreReason[];
  signals: ScoreSignals;
}

const GREETING = /\b(hello|hi\b|good morning|good afternoon|good evening|thank you for taking|مرحبا|أهلا|السلام عليكم)/i;
const NEXT_STEP =
  /\b(next step|follow up|follow-up|send (you|over)|schedule|book a|invitation|meeting|proposal|tomorrow|next week|سأرسل|موعد|اجتماع|متابعة)/i;
const PRICE = /\b(price|pricing|quotation|quote|cost|discount|offer|سعر|عرض سعر|خصم|تكلفة)/i;
const NEGATIVE =
  /\b(not interested|cancel|refund|complaint|angry|terrible|unacceptable|stop calling|لا أهتم|إلغاء|شكوى)/i;

function sentences(text: string): string[] {
  return text
    .split(/[.!?؟\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function words(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

export function scoreCallTranscript(transcript: string): CallScore {
  const text = (transcript ?? '').trim();
  const wordList = words(text);
  const sentenceList = sentences(text);
  const longest = sentenceList.reduce((max, s) => Math.max(max, words(s).length), 0);

  const signals: ScoreSignals = {
    wordCount: wordList.length,
    questionsAsked: (text.match(/[?؟]/g) ?? []).length,
    longestSentenceWords: longest,
    hasGreeting: GREETING.test(text.slice(0, 200)),
    hasNextStep: NEXT_STEP.test(text),
    mentionsPrice: PRICE.test(text),
    hasNegativeLanguage: NEGATIVE.test(text),
  };

  const reasons: ScoreReason[] = [];
  const add = (code: string, detail: string, delta: number) => {
    reasons.push({ code, detail, delta });
  };

  if (signals.hasGreeting) add('OPENED_WITH_GREETING', 'the call opens with a greeting', 5);
  else add('NO_GREETING', 'no greeting in the opening', -5);

  if (signals.questionsAsked >= 3) {
    add('DISCOVERY_QUESTIONS', signals.questionsAsked + ' questions asked', 15);
  } else if (signals.questionsAsked >= 1) {
    add('FEW_QUESTIONS', signals.questionsAsked + ' question(s) asked', 5);
  } else {
    add('NO_QUESTIONS', 'no questions asked', -10);
  }

  if (signals.hasNextStep) add('NEXT_STEP_AGREED', 'a next step or follow-up is named', 15);
  else add('NO_NEXT_STEP', 'no next step agreed', -10);

  if (signals.mentionsPrice) add('PRICE_DISCUSSED', 'price or offer is discussed', 5);

  if (signals.longestSentenceWords > 45) {
    add('MONOLOGUE', 'a sentence runs to ' + signals.longestSentenceWords + ' words', -10);
  }

  if (signals.wordCount >= 120) add('SUBSTANTIVE_CALL', signals.wordCount + ' words of transcript', 10);
  else if (signals.wordCount < 25) add('TOO_SHORT', 'only ' + signals.wordCount + ' words of transcript', -10);

  if (signals.hasNegativeLanguage) {
    add('NEGATIVE_LANGUAGE', 'the customer pushes back or asks to stop', -20);
  }

  const raw = 50 + reasons.reduce((sum, r) => sum + r.delta, 0);
  const score = Math.max(0, Math.min(100, Math.round(raw)));

  return { score, reasons, signals };
}

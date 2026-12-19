const YES_PATTERNS = [
  /\b(yes|yeah|yep|sure|interested|please call|call me|i am interested|okay|ok)\b/i,
  /\b(haan|ha|ji haan|bilkul|theek hai|interested hoon)\b/i,
];
const NO_PATTERNS = [
  /\b(no|not interested|don't call|do not call|stop|remove me|never)\b/i,
  /\b(nahi|nahin|mat karo|interest nahi)\b/i,
];
const UNCERTAIN_PATTERNS = [
  /\b(maybe|later|not sure|busy|call back|callback|think|depending)\b/i,
  /\b(shayad|baad me|pata nahi|soch)\b/i,
];

export function shouldSkipClassification({ durationSec, transcript }) {
  const duration = Number(durationSec || 0);
  const text = (transcript || '').trim();
  if (duration > 0 && duration < 3) {
    return { skip: true, reason: 'Skipped: call duration < 3 seconds (likely silence/no answer).' };
  }
  if (!text) {
    return { skip: true, reason: 'Skipped: empty transcript (silence/voicemail/no speech detected).' };
  }
  return { skip: false, reason: null };
}

function deterministicClassify(transcript) {
  const text = (transcript || '').trim();
  if (!text) return { intent: 'UNCERTAIN', reason: 'No transcript text available; defaulted to uncertain.' };

  const yes = YES_PATTERNS.some((r) => r.test(text));
  const no = NO_PATTERNS.some((r) => r.test(text));
  const uncertain = UNCERTAIN_PATTERNS.some((r) => r.test(text));

  if (yes && !no) return { intent: 'YES', reason: 'Detected positive/interest keywords (deterministic fallback).' };
  if (no && !yes) return { intent: 'NO', reason: 'Detected negative/not-interested keywords (deterministic fallback).' };
  if (uncertain) return { intent: 'UNCERTAIN', reason: 'Detected uncertain/callback keywords (deterministic fallback).' };
  if (yes && no) return { intent: 'UNCERTAIN', reason: 'Mixed positive and negative signals; marked uncertain.' };
  return { intent: 'UNCERTAIN', reason: 'No clear intent keywords found; defaulted to uncertain.' };
}

function safeJsonParse(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try { return JSON.parse(match[0]); } catch {}
  }
  return null;
}

async function classifyWithLLM(transcript) {
  const ollamaUrl = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '');
  const model = process.env.OLLAMA_MODEL || process.env.LLM_MODEL || 'qwen2.5:3b';

  const prompt = [
    "Classify the customer's intent from this call transcript.",
    'Return STRICT JSON only with keys: intent, reason.',
    'intent must be one of: YES, NO, UNCERTAIN.',
    'Rules: YES=clearly interested/wants callback/demo; NO=clearly not interested/do-not-call; UNCERTAIN=ambiguous, silent, callback later, unclear.',
    'Transcript: """' + String(transcript).slice(0, 4000) + '"""',
  ].join('\n');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(`${ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        system: 'You output strict JSON only. No markdown.',
        prompt,
        stream: false,
        format: 'json',
        options: { temperature: 0 },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama request failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    const data = await res.json();
    const content = String(data?.response || '').trim();
    const parsed = safeJsonParse(content);
    const intent = String(parsed?.intent || '').toUpperCase();
    if (!['YES', 'NO', 'UNCERTAIN'].includes(intent)) {
      throw new Error('Ollama returned invalid intent');
    }
    return {
      intent,
      reason: String(parsed?.reason || 'Classified by Ollama (qwen2.5:3b).').slice(0, 500),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function classifyIntent({ transcript, durationSec }) {
  const skip = shouldSkipClassification({ durationSec, transcript });
  if (skip.skip) {
    return { intent: 'UNCERTAIN', reason: skip.reason, skipped: true, source: 'rule' };
  }

  try {
    const llm = await classifyWithLLM(transcript);
    if (llm) return { ...llm, skipped: false, source: 'llm' };
  } catch (err) {
    const fallback = deterministicClassify(transcript);
    return {
      ...fallback,
      skipped: false,
      source: 'fallback',
      reason: `${fallback.reason} (LLM unavailable: ${err.message})`,
    };
  }

  const fallback = deterministicClassify(transcript);
  return { ...fallback, skipped: false, source: 'fallback' };
}

export function mapIntentToInterest(intent) {
  const v = String(intent || '').toUpperCase();
  if (v === 'YES') return 'yes';
  if (v === 'NO') return 'no';
  return 'uncertain';
}

const STOP_WORDS = new Set([
  "a", "about", "after", "again", "all", "am", "an", "and", "are", "as", "at",
  "be", "because", "been", "before", "being", "but", "by", "can", "could", "did",
  "do", "does", "dont", "for", "from", "had", "has", "have", "he", "her", "here",
  "him", "his", "how", "i", "if", "ill", "im", "in", "into", "is", "it", "its",
  "just", "me", "more", "my", "no", "not", "of", "oh", "on", "one", "or", "our",
  "out", "please", "she", "so", "some", "than", "that", "the", "their", "them",
  "then", "there", "these", "they", "this", "those", "through", "to", "too", "up",
  "us", "was", "we", "were", "what", "when", "where", "which", "who", "why", "will",
  "with", "would", "yeah", "yes", "you", "your",
]);

function normalizedWord(text) {
  return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export function chooseAutoEmphasis(events, lineOf, maxRatio = 0.12) {
  if (!events.length) return new Set();
  const occurrences = new Map();
  for (const event of events) {
    const word = normalizedWord(event.text);
    if (word.length >= 4 && !STOP_WORDS.has(word)) occurrences.set(word, (occurrences.get(word) || 0) + 1);
  }

  const candidates = [];
  for (let i = 0; i < events.length; i++) {
    const word = normalizedWord(events[i].text);
    const isLineEnd = i === events.length - 1 || lineOf[i + 1] !== lineOf[i];
    if (!isLineEnd || word.length < 4 || STOP_WORDS.has(word)) continue;
    const repeatBonus = occurrences.get(word) > 1 ? 1 : 0;
    candidates.push({ id: events[i].id, score: 3 + Math.min(2, (word.length - 4) * 0.25) + repeatBonus, index: i });
  }

  const limit = Math.max(1, Math.ceil(events.length * Math.min(0.12, Math.max(0, maxRatio))));
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  return new Set(candidates.slice(0, limit).map((candidate) => candidate.id));
}

export function toggleAutoEmphasis(events, lineOf) {
  const active = events.some((event) => event.emphasis && event.emphasisSource === "auto");
  if (active) {
    return {
      events: events.map((event) => {
        if (event.emphasisSource !== "auto") return { ...event };
        const { emphasis, emphasisSource, ...rest } = event;
        return rest;
      }),
      active: false,
      count: 0,
      changed: true,
    };
  }

  const chosen = chooseAutoEmphasis(events, lineOf);
  let count = 0;
  const updated = events.map((event) => {
    if (!chosen.has(event.id) || event.emphasis) return { ...event };
    count++;
    return { ...event, emphasis: true, emphasisSource: "auto" };
  });
  return { events: updated, active: count > 0, count, changed: count > 0 };
}

// SenseVoice has no word timestamps; estimate sentence times by character
// position. Splitting preserves every raw and translated character.
export const TURN_TARGET_MS = 30000;
export const TURN_MAX_MS = 60000;

export function sentenceCut(line, turnStartMs) {
  const text = line.text || line.raw || '';
  const duration = Math.max(1, line.endMs - line.startMs);
  for (const match of text.matchAll(/[。！？!?；;](?:[”’」』"'])?|\.(?=\s|$)/g)) {
    const offset = match.index + match[0].length;
    const at = line.startMs + duration * offset / Math.max(1, text.length);
    if (at - turnStartMs > TURN_MAX_MS) break;
    if (at - turnStartMs >= TURN_TARGET_MS) return { offset, at };
  }
  if (line.endMs - turnStartMs >= TURN_MAX_MS) {
    const at = Math.max(line.startMs, turnStartMs + TURN_MAX_MS);
    const offset = Math.max(1, Math.min(text.length, Math.round(text.length * (at - line.startMs) / duration)));
    return { offset, at };
  }
  return null;
}

export function splitCorrectedLine(line, cut, id) {
  const text = line.text || line.raw || '';
  if (cut.offset >= text.length) return [line];
  const fraction = cut.offset / text.length;
  const prefix = { ...line, text: text.slice(0, cut.offset), endMs: cut.at };
  const suffix = { ...line, id, text: text.slice(cut.offset), startMs: cut.at };
  if (Number.isFinite(line.modelTokens)) {
    prefix.modelTokens = Math.round(line.modelTokens * fraction);
    suffix.modelTokens = line.modelTokens - prefix.modelTokens;
    prefix.tokensEstimated = suffix.tokensEstimated = true;
  }
  if (suffix.speakerInference?.handoff) suffix.speakerInference = { ...suffix.speakerInference, handoff: false };
  for (const key of ['raw', 'translation']) {
    const value = line[key] || '';
    const index = Math.round(value.length * fraction);
    prefix[key] = value.slice(0, index);
    suffix[key] = value.slice(index);
  }
  return [prefix, suffix];
}

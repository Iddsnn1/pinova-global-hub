export type TranslationBatch = Record<string, string>;

const KEY_PATTERN = /^[a-zA-Z0-9_.-]{1,120}$/;
const MAX_ENTRIES = 90;
const MAX_SOURCE_LENGTH = 600;
const MAX_TRANSLATION_LENGTH = 1200;

/** Accept only small, plain UI-copy batches. Never pass user or account content to the translation provider. */
export function sanitizeTranslationBatch(value: unknown, allowedSources?: TranslationBatch): TranslationBatch | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length < 1 || entries.length > MAX_ENTRIES) return null;

  const clean: TranslationBatch = {};
  for (const [key, source] of entries) {
    if (!KEY_PATTERN.test(key) || typeof source !== 'string') return null;
    const text = source.trim();
    if (!text || text.length > MAX_SOURCE_LENGTH) return null;
    if (allowedSources && allowedSources[key] !== text) return null;
    clean[key] = text;
  }
  return clean;
}

/** Parse model output and whitelist keys so provider output cannot inject arbitrary UI strings. */
function getPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{[^{}]+\}/g)].map((match) => match[0]).sort();
}

export function parseTranslationResponse(raw: string, allowedKeys: string[], sourceEntries?: TranslationBatch): TranslationBatch {
  const normalized = raw.trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/i, '');
  const parsed: unknown = JSON.parse(normalized);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('TRANSLATION_RESPONSE_INVALID');
  }

  const source = parsed as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  const result: TranslationBatch = {};
  for (const [key, value] of Object.entries(source)) {
    if (!allowed.has(key) || typeof value !== 'string') continue;
    const translated = value.trim();
    if (!translated || translated.length > MAX_TRANSLATION_LENGTH) continue;
    if (sourceEntries && JSON.stringify(getPlaceholders(sourceEntries[key] || '')) !== JSON.stringify(getPlaceholders(translated))) continue;
    result[key] = translated;
  }
  return result;
}

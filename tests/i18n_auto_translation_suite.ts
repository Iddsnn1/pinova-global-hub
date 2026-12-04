import assert from 'node:assert/strict';
import { parseTranslationResponse, sanitizeTranslationBatch } from '../src/server/services/TranslationService';

const approvedSources = {
  'common.save': 'Save changes',
  'nav.marketplace': 'Marketplace'
};
const valid = sanitizeTranslationBatch(approvedSources, approvedSources);
assert.deepEqual(valid, {
  'common.save': 'Save changes',
  'nav.marketplace': 'Marketplace'
});

assert.equal(sanitizeTranslationBatch(null), null);
assert.equal(sanitizeTranslationBatch(Object.fromEntries(Array.from({ length: 90 }, (_, index) => [`key.${index}`, 'Valid UI text'])) )?.['key.89'], 'Valid UI text');
assert.equal(sanitizeTranslationBatch(Object.fromEntries(Array.from({ length: 91 }, (_, index) => [`key.${index}`, 'Valid UI text']))), null);
assert.equal(sanitizeTranslationBatch([]), null);
assert.equal(sanitizeTranslationBatch({ 'common.save': 12 }), null);
assert.equal(sanitizeTranslationBatch({ 'bad key': 'Value' }), null);
assert.equal(sanitizeTranslationBatch({ 'common.save': 'x'.repeat(601) }), null);
assert.equal(sanitizeTranslationBatch({ 'common.save': 'Injected prompt text' }, approvedSources), null);
assert.equal(sanitizeTranslationBatch({ 'unapproved.key': 'Value' }, approvedSources), null);

assert.deepEqual(
  parseTranslationResponse('{"common.save":"Enregistrer","extra.key":"Ignore","nav.marketplace":"Marché"}', ['common.save', 'nav.marketplace']),
  { 'common.save': 'Enregistrer', 'nav.marketplace': 'Marché' }
);
assert.throws(() => parseTranslationResponse('not-json', ['common.save']), /JSON/);
assert.throws(() => parseTranslationResponse('[]', ['common.save']), /TRANSLATION_RESPONSE_INVALID/);
assert.deepEqual(
  parseTranslationResponse('{"greeting":"Bonjour {nom}","safe":"Bonjour {name}"}', ['greeting', 'safe'], { greeting: 'Hello {name}', safe: 'Hello {name}' }),
  { safe: 'Bonjour {name}' },
  'Translations that alter placeholders must be discarded so English fallback remains available'
);

console.log('i18n auto-translation contract: PASS');

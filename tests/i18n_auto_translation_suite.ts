import assert from 'node:assert/strict';
import { parseTranslationResponse, sanitizeTranslationBatch } from '../src/server/services/TranslationService';

const valid = sanitizeTranslationBatch({
  'common.save': 'Save changes',
  'nav.marketplace': 'Marketplace'
});
assert.deepEqual(valid, {
  'common.save': 'Save changes',
  'nav.marketplace': 'Marketplace'
});

assert.equal(sanitizeTranslationBatch(null), null);
assert.equal(sanitizeTranslationBatch([]), null);
assert.equal(sanitizeTranslationBatch({ 'common.save': 12 }), null);
assert.equal(sanitizeTranslationBatch({ 'bad key': 'Value' }), null);
assert.equal(sanitizeTranslationBatch({ 'common.save': 'x'.repeat(601) }), null);

assert.deepEqual(
  parseTranslationResponse('{"common.save":"Enregistrer","extra.key":"Ignore","nav.marketplace":"Marché"}', ['common.save', 'nav.marketplace']),
  { 'common.save': 'Enregistrer', 'nav.marketplace': 'Marché' }
);
assert.throws(() => parseTranslationResponse('not-json', ['common.save']), /JSON/);
assert.throws(() => parseTranslationResponse('[]', ['common.save']), /TRANSLATION_RESPONSE_INVALID/);

console.log('i18n auto-translation contract: PASS');

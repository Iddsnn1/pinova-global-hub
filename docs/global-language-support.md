# PiNova Global Language Support

PiNova uses English as the source interface dictionary and automatically detects the subscriber's saved language preference or browser language preferences.

## Runtime behavior

- A saved language choice takes priority.
- Otherwise, the app checks the browser's preferred languages and uses a supported language match.
- If the browser language is not in the bundled catalog, PiNova creates a locale entry for that language and requests translations for missing interface dictionary entries.
- Generated translations are cached in the existing browser-local translation store.
- If translation is unavailable, the interface safely falls back to English.
- Right-to-left layout is enabled for known RTL language codes.
- A newly detected language does not receive a guessed fiat currency or exchange rate; Pi-denominated amounts remain available until a currency is configured.

## Translation service

The server exposes `POST /api/i18n/translate`. It accepts only small batches of static interface dictionary strings, validates the language tag and key names, rate-limits requests, and whitelists returned keys. It uses the server-side `GEMINI_API_KEY`; the key is never sent to the browser.

For Preview runtime testing, configure `GEMINI_API_KEY` as a Vercel **Preview** secret. Do not expose it in client-side `VITE_*` variables or commit it to the repository.

## Protected interface copy

Checkout, escrow, dispute, receipt, PSTP, and selected payment-action labels remain on reviewed source copy until reviewed translations are supplied. This prevents unreviewed machine translation from changing transaction or security instructions.

## Current scope

Automatic translation covers keys in `src/data/locales/en.ts`. Hard-coded interface strings outside the localization dictionary must be migrated to translation keys for complete app-wide language coverage. Product descriptions, user-generated content, and private account data are not sent to the translation provider.

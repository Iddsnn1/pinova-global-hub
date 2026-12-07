import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';
import { formatPiAmount } from '../utils/formatters';
import { LanguageMeta, TextDirection, TranslationDictionary, TranslationAuditLog } from '../types/i18n';
import { INITIAL_SUPPORTED_LANGUAGES } from '../data/i18nLanguages';
import { getTranslation, LOCALES } from '../data/locales';

type TranslationStatus = 'idle' | 'translating' | 'ready' | 'partial' | 'unavailable';

const RTL_LANGUAGE_CODES = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'ug', 'yi']);

const MANUAL_REVIEW_KEYS = new Set([
  'cart.escrowFee',
  'cart.networkFee',
  'cart.totalPi',
  'cart.escrowProtectionFee',
  'cart.totalPaymentRequired',
  'cart.checkout',
  'cart.checkoutWithCart',
  'cart.proceedCheckout',
  'cart.paymentLockedNote',
  'product.escrowProtected',
  'product.buyNow',
  'utility.payUtility',
  'utility.validateAccount',
  'buyer.confirmDelivery',
  'buyer.raiseDispute',
  'seller.escrowPending',
  'marketplace.officialPiPayments',
  'marketplace.escrowProtection',
  'education.paymentMethods',
  'education.piEscrow',
  'education.fees',
  'education.piPay',
  'education.receiptValidation',
  'education.verifyReceipt',
  'utilities.secureReceipts',
  'utilities.receiptDetails',
  'orders.adminDisputes',
  'home.escrowProtection',
  'home.payment',
  'home.delivery',
  'home.pstpFramework',
  'home.pstpSecurity',
  'future.paymentVerification',
  'future.paymentVerificationBefore',
  'future.paymentVerificationAfter',
  'future.pstpExtension',
  'future.pstpSpecs',
  'profile.walletProtectionDescription',
  'profile.securityDescription',
  'profile.enterpriseSecurity',
  'profile.pstpCenter',
  'profile.pstpDescription',
  'footer.pstpStandard',
  'footer.transparencyHeading',
  'footer.transparencyBody',
  'footer.operationalHeading',
  'footer.operationalBody',
  'admin.disputes',
  'admin.disputeManagement',
  'admin.exportDisputeReport',
  'admin.acknowledgeResolve',
  'admin.disputeGovernance',
  'admin.disputeGovernanceDescription',
  'admin.complianceReviewQueue',
  'admin.complianceReviewDescription',
  'admin.complianceUnavailable',
  'admin.complianceAuthNotice',
  'admin.approveMerchant',
  'admin.requestChanges',
  'admin.sellerAccessRequires',
  'admin.noMerchantApplications',
  'admin.applicationsAppear',
  'nav.pstpShield',
  'nav.profileSecurity',
  'nav.escrowOrderHistory',
  'nav.walletBalancePstp',
  'nav.securityTrust',
  'nav.pstpShieldEscrow',
  'nav.piWallet'
]);

const MANUAL_REVIEW_PREFIXES = ['checkout.', 'pstp.', 'receipt.', 'security.'];

function requiresManualReview(key: string): boolean {
  return MANUAL_REVIEW_KEYS.has(key) || MANUAL_REVIEW_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function createBrowserLanguageMeta(localeTag: string): LanguageMeta {
  const normalized = localeTag.replace('_', '-');
  let languageCode = normalized.split('-')[0].toLowerCase();
  let regionCode = 'GLOBAL';
  try {
    const locale = new Intl.Locale(normalized);
    languageCode = locale.language.toLowerCase();
    regionCode = locale.region || 'GLOBAL';
  } catch {
    // Keep the normalized language subtag when Intl.Locale cannot parse the browser value.
  }

  let name = languageCode;
  let nativeName = languageCode;
  try {
    name = new Intl.DisplayNames(['en'], { type: 'language' }).of(languageCode) || languageCode;
    nativeName = new Intl.DisplayNames([languageCode], { type: 'language' }).of(languageCode) || name;
  } catch {
    // Language names are a convenience only; translation still uses the language code.
  }

  const isRtl = RTL_LANGUAGE_CODES.has(languageCode);
  return {
    code: languageCode,
    name,
    nativeName,
    flag: '🌐',
    dir: isRtl ? 'rtl' : 'ltr',
    enabled: true,
    regionCode,
    localCurrencyCode: '',
    localCurrencySymbol: '',
    exchangeRateToUsd: 0,
    dateFormat: 'locale',
    timeFormat: '24h',
    completionPercentage: 0,
    isRtl
  };
}

interface LanguageContextType {
  currentLanguage: LanguageMeta;
  languages: LanguageMeta[];
  dir: TextDirection;
  isRTL: boolean;
  translationStatus: TranslationStatus;
  setLanguage: (code: string) => void;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  formatDate: (date: string | Date | number, options?: Intl.DateTimeFormatOptions) => string;
  formatNumber: (num: number, options?: Intl.NumberFormatOptions) => string;
  formatCurrency: (piAmount: number, piRateUsd?: number, showEstimatedFiat?: boolean) => {
    piFormatted: string;
    fiatFormatted: string;
    combined: string;
  };
  // Admin Methods
  toggleLanguageStatus: (code: string, enabled: boolean) => void;
  updateTranslationKey: (langCode: string, key: string, newValue: string, updatedBy?: string) => void;
  addNewLanguage: (newLang: LanguageMeta, initialDict?: TranslationDictionary) => void;
  exportTranslationsJSON: (langCode: string) => string;
  importTranslationsJSON: (langCode: string, jsonString: string) => boolean;
  getMissingKeysCount: (langCode: string) => number;
  auditLogs: TranslationAuditLog[];
}

const STORAGE_KEY_LANG = 'pinova_preferred_language';
const STORAGE_KEY_CUSTOM_DICTS = 'pinova_custom_translations';
const STORAGE_KEY_LANG_LIST = 'pinova_languages_meta';

const LanguageContext = createContext<LanguageContextType | undefined>(undefined);

export const LanguageProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Load languages list from storage or default
  const [languages, setLanguages] = useState<LanguageMeta[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_LANG_LIST);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.warn('Failed to parse saved languages metadata');
    }
    return INITIAL_SUPPORTED_LANGUAGES;
  });

  // Dynamic custom translations dictionary override map
  const [customDicts, setCustomDicts] = useState<Record<string, TranslationDictionary>>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_CUSTOM_DICTS);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.warn('Failed to parse saved custom translations');
    }
    return {};
  });

  // Translation audit logs
  const [auditLogs, setAuditLogs] = useState<TranslationAuditLog[]>([]);

  // Detect initial language
  const detectInitialLanguage = (): LanguageMeta => {
    try {
      const savedCode = localStorage.getItem(STORAGE_KEY_LANG);
      if (savedCode) {
        const found = languages.find((l) => l.code === savedCode && l.enabled);
        if (found) return found;
      }

      const browserLocales = Array.from(new Set([
        ...(Array.isArray(navigator.languages) ? navigator.languages : []),
        navigator.language || (navigator as any).userLanguage || ''
      ].filter(Boolean)));

      let firstUncataloguedLocale: string | null = null;

      // Respect the complete browser preference list before creating a dynamic locale.
      // An unsupported first preference must not hide a later supported language.
      for (const browserLocale of browserLocales) {
        const normalized = browserLocale.replace('_', '-');
        const direct = languages.find((l) => l.code.toLowerCase() === normalized.toLowerCase() && l.enabled);
        if (direct) return direct;

        const prefix = normalized.split('-')[0].toLowerCase();
        const prefixMatch = languages.find((l) => l.code.toLowerCase() === prefix && l.enabled);
        if (prefixMatch) return prefixMatch;

        if (!firstUncataloguedLocale && prefix && /^[a-z]{2,3}$/.test(prefix)) {
          firstUncataloguedLocale = normalized;
        }
      }

      if (firstUncataloguedLocale) {
        return createBrowserLanguageMeta(firstUncataloguedLocale);
      }
    } catch (err) {
      console.warn('Language detection error:', err);
    }

    // Default to English
    return languages.find((l) => l.code === 'en') || languages[0];
  };

  const [currentLanguage, setCurrentLanguage] = useState<LanguageMeta>(detectInitialLanguage);
  const [translationStatus, setTranslationStatus] = useState<TranslationStatus>('idle');

  // Register a browser-detected language that is not in the preloaded language catalog.
  useEffect(() => {
    setLanguages((prev) => prev.some((language) => language.code === currentLanguage.code)
      ? prev
      : [...prev, currentLanguage]);
  }, [currentLanguage]);

  // Automatically fill missing interface translations. Only bundled UI copy is sent to the
  // server; personal data, product content, payment data, and account information are excluded.
  useEffect(() => {
    const languageCode = currentLanguage.code;
    if (languageCode === 'en') {
      setTranslationStatus('ready');
      return;
    }

    const baseDictionary = LOCALES[languageCode] || {};
    const savedDictionary = customDicts[languageCode] || {};
    const sourceEntries = Object.entries(LOCALES.en || {});
    const pendingEntries = sourceEntries.filter(([key]) =>
      !baseDictionary[key] &&
      !savedDictionary[key] &&
      !requiresManualReview(key)
    );
    const reviewCount = sourceEntries.filter(([key]) =>
      requiresManualReview(key) &&
      !baseDictionary[key] &&
      !savedDictionary[key]
    ).length;

    if (pendingEntries.length === 0) {
      setTranslationStatus(reviewCount > 0 ? 'partial' : 'ready');
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const waitBeforeRetry = (milliseconds: number): Promise<void> => new Promise((resolve, reject) => {
      if (controller.signal.aborted) {
        reject(new DOMException('Translation cancelled', 'AbortError'));
        return;
      }
      const timeout = window.setTimeout(() => {
        controller.signal.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      const onAbort = () => {
        window.clearTimeout(timeout);
        reject(new DOMException('Translation cancelled', 'AbortError'));
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });

    const requestTranslationBatch = async (batch: TranslationDictionary): Promise<any> => {
      const retryableStatuses = new Set([429, 500, 502, 503, 504]);
      const maxRetries = 3;

      for (let attempt = 0; ; attempt += 1) {
        const response = await fetch('/api/i18n/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ languageCode, entries: batch }),
          signal: controller.signal
        });

        if (response.ok) return response.json();

        const retryAfterHeader = response.headers.get('Retry-After');
        const retryAfterSeconds = retryAfterHeader ? Number(retryAfterHeader) : NaN;
        const retryAfterDate = retryAfterHeader && Number.isNaN(retryAfterSeconds)
          ? Date.parse(retryAfterHeader)
          : NaN;
        const retryAfterMs = Number.isFinite(retryAfterSeconds)
          ? Math.max(0, retryAfterSeconds * 1000)
          : Number.isFinite(retryAfterDate)
            ? Math.max(0, retryAfterDate - Date.now())
            : 0;

        if (!retryableStatuses.has(response.status) || attempt >= maxRetries) {
          throw new Error(`TRANSLATION_HTTP_${response.status}`);
        }

        const backoffMs = Math.min(10000, 1000 * (2 ** attempt));
        await waitBeforeRetry(Math.max(backoffMs, retryAfterMs));
      }
    };

    const translateMissingEntries = async () => {
      setTranslationStatus('translating');
      let translatedCount = 0;
      try {
        for (let offset = 0; offset < pendingEntries.length; offset += 90) {
          // Stay below the server's 10-requests-per-minute limiter when a full
          // language dictionary requires more than ten batches.
          if (offset > 0) await waitBeforeRetry(6100);
          const batch = Object.fromEntries(pendingEntries.slice(offset, offset + 90));
          const payload = await requestTranslationBatch(batch);
          const rawTranslations = payload?.translations;
          if (!rawTranslations || typeof rawTranslations !== 'object' || Array.isArray(rawTranslations)) {
            throw new Error('TRANSLATION_RESPONSE_INVALID');
          }

          const safeTranslations = Object.fromEntries(
            Object.entries(rawTranslations).filter(([key, value]) =>
              Object.prototype.hasOwnProperty.call(batch, key) &&
              typeof value === 'string' &&
              value.trim().length > 0 &&
              value.length <= 1200
            )
          ) as TranslationDictionary;

          if (Object.keys(safeTranslations).length > 0) {
            translatedCount += Object.keys(safeTranslations).length;
            setCustomDicts((prev) => ({
              ...prev,
              [languageCode]: {
                ...(prev[languageCode] || {}),
                ...safeTranslations
              }
            }));
          }
        }

        if (!cancelled) {
          setTranslationStatus(translatedCount === pendingEntries.length && reviewCount === 0 ? 'ready' : 'partial');
        }
      } catch (error) {
        if (!cancelled && (error as Error)?.name !== 'AbortError') {
          console.warn('[PiNova i18n] Automatic translation unavailable; English fallback remains active.', error);
          setTranslationStatus(translatedCount > 0 ? 'partial' : 'unavailable');
        }
      }
    };

    void translateMissingEntries();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [currentLanguage.code]);

  // Apply RTL and HTML attributes on language change
  useEffect(() => {
    const dir = currentLanguage.dir || (currentLanguage.isRtl ? 'rtl' : 'ltr');
    document.documentElement.setAttribute('dir', dir);
    document.documentElement.setAttribute('lang', currentLanguage.code);

    if (dir === 'rtl') {
      document.body.classList.add('rtl-mode');
    } else {
      document.body.classList.remove('rtl-mode');
    }

    try {
      localStorage.setItem(STORAGE_KEY_LANG, currentLanguage.code);
    } catch (e) {}
  }, [currentLanguage]);

  // Persist custom dicts
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_CUSTOM_DICTS, JSON.stringify(customDicts));
    } catch (e) {}
  }, [customDicts]);

  // Persist languages list
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_LANG_LIST, JSON.stringify(languages));
    } catch (e) {}
  }, [languages]);

  const setLanguage = (code: string) => {
    const target = languages.find((l) => l.code === code && l.enabled);
    if (target) {
      setCurrentLanguage(target);
    }
  };

  // Translation function
  const t = (key: string, params?: Record<string, string | number>, fallback?: string): string => {
    // Never let cached machine output override reviewed English copy for protected actions.
    let text = requiresManualReview(key)
      ? getTranslation(currentLanguage.code, key)
      : getTranslation(currentLanguage.code, key, customDicts);
    if (!text && fallback) text = fallback;

    if (params) {
      Object.keys(params).forEach((pKey) => {
        text = text.replace(new RegExp(`{\\s*${pKey}\\s*}`, 'g'), String(params[pKey]));
      });
    }
    return text;
  };

  // Regional Date Formatting
  const formatDate = (dateInput: string | Date | number, options?: Intl.DateTimeFormatOptions): string => {
    try {
      const dateObj = new Date(dateInput);
      if (isNaN(dateObj.getTime())) return String(dateInput);

      const locale = currentLanguage.code === 'ha' ? 'ha-NG' : currentLanguage.code === 'ar' ? 'ar-SA' : currentLanguage.code;
      return new Intl.DateTimeFormat(locale, options || {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      }).format(dateObj);
    } catch (e) {
      return new Date(dateInput).toLocaleDateString();
    }
  };

  // Regional Number Formatting
  const formatNumber = (num: number, options?: Intl.NumberFormatOptions): string => {
    try {
      const locale = currentLanguage.code;
      return new Intl.NumberFormat(locale, options).format(num);
    } catch (e) {
      return num.toLocaleString();
    }
  };

  // Regional Currency & Pi Formatting
  const formatCurrency = (piAmount: number, piRateUsd = 314159.00, showEstimatedFiat = true) => {
    const piFormatted = `${formatPiAmount(piAmount, { minDecimals: 2 })} π`;
    
    // Calculate local fiat estimation
    const totalUsd = piAmount * piRateUsd;
    const hasLocalCurrency = Boolean(currentLanguage.localCurrencyCode && currentLanguage.exchangeRateToUsd > 0);
    const localFiatValue = totalUsd * (hasLocalCurrency ? currentLanguage.exchangeRateToUsd : 0);
    const fiatFormatted = hasLocalCurrency
      ? `${currentLanguage.localCurrencySymbol}${localFiatValue.toLocaleString(currentLanguage.code, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2
        })} ${currentLanguage.localCurrencyCode}`
      : '';

    const combined = showEstimatedFiat && hasLocalCurrency ? `${piFormatted} (~${fiatFormatted})` : piFormatted;

    return {
      piFormatted,
      fiatFormatted,
      combined
    };
  };

  // Admin Methods
  const toggleLanguageStatus = (code: string, enabled: boolean) => {
    setLanguages((prev) =>
      prev.map((l) => (l.code === code ? { ...l, enabled } : l))
    );
  };

  const updateTranslationKey = (
    langCode: string,
    key: string,
    newValue: string,
    updatedBy = 'Admin'
  ) => {
    const oldValue = getTranslation(langCode, key, customDicts);
    setCustomDicts((prev) => ({
      ...prev,
      [langCode]: {
        ...(prev[langCode] || {}),
        [key]: newValue
      }
    }));

    setAuditLogs((prev) => [
      {
        id: `LOG-${Date.now()}`,
        langCode,
        keyUpdated: key,
        oldValue,
        newValue,
        updatedBy,
        timestamp: new Date().toISOString()
      },
      ...prev
    ]);
  };

  const addNewLanguage = (newLang: LanguageMeta, initialDict?: TranslationDictionary) => {
    setLanguages((prev) => {
      if (prev.some((l) => l.code === newLang.code)) return prev;
      return [...prev, newLang];
    });

    if (initialDict) {
      setCustomDicts((prev) => ({
        ...prev,
        [newLang.code]: initialDict
      }));
    }
  };

  const exportTranslationsJSON = (langCode: string): string => {
    const masterKeys = Object.keys(LOCALES['en'] || {});
    const exportDict: Record<string, string> = {};

    masterKeys.forEach((k) => {
      exportDict[k] = getTranslation(langCode, k, customDicts);
    });

    return JSON.stringify(exportDict, null, 2);
  };

  const importTranslationsJSON = (langCode: string, jsonString: string): boolean => {
    try {
      const parsed = JSON.parse(jsonString);
      if (typeof parsed === 'object' && parsed !== null) {
        setCustomDicts((prev) => ({
          ...prev,
          [langCode]: {
            ...(prev[langCode] || {}),
            ...parsed
          }
        }));
        return true;
      }
    } catch (e) {
      console.error('Failed to import JSON translations', e);
    }
    return false;
  };

  const getMissingKeysCount = (langCode: string): number => {
    const masterKeys = Object.keys(LOCALES['en'] || {});
    let missing = 0;
    masterKeys.forEach((k) => {
      const val = getTranslation(langCode, k, customDicts);
      if (!val || val === k) missing++;
    });
    return missing;
  };

  const dir = currentLanguage.dir || (currentLanguage.isRtl ? 'rtl' : 'ltr');
  const isRTL = dir === 'rtl';

  const value = useMemo(
    () => ({
      currentLanguage,
      languages,
      dir,
      isRTL,
      translationStatus,
      setLanguage,
      t,
      formatDate,
      formatNumber,
      formatCurrency,
      toggleLanguageStatus,
      updateTranslationKey,
      addNewLanguage,
      exportTranslationsJSON,
      importTranslationsJSON,
      getMissingKeysCount,
      auditLogs
    }),
    [currentLanguage, languages, dir, isRTL, translationStatus, customDicts, auditLogs]
  );

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
};

export const useTranslation = () => {
  const context = useContext(LanguageContext);
  if (!context) {
    throw new Error('useTranslation must be used within a LanguageProvider');
  }
  return context;
};

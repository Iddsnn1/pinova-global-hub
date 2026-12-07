import React, { useState, useEffect, useMemo } from 'react';
import { useTranslation } from '../../context/LanguageContext';
import { 
  X, 
  Smartphone, 
  Wifi, 
  Zap, 
  Tv, 
  Globe, 
  Droplets, 
  GraduationCap, 
  BookOpen, 
  Gift, 
  Ticket, 
  Coins, 
  Gamepad2, 
  Film, 
  Shield, 
  Building2, 
  Plane, 
  ShoppingBag,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Search,
  ChevronRight,
  ShieldCheck,
  Lock,
  ArrowLeft,
  Sparkles,
  Check,
  Flag,
  UserCheck,
  CreditCard,
  FileText,
  MapPin,
  ChevronDown
} from 'lucide-react';
import { 
  UtilityCategoryType, 
  UtilityServiceProvider, 
  UtilityProviderPackage, 
  PiConversionConfig,
  UtilityTransactionReceipt
} from '../../types/utility';
import { UTILITY_CATEGORY_META, SAMPLE_UTILITY_PROVIDERS } from '../../data/utilityData';
import { AIRTIME_COUNTRIES } from '../../data/airtimeData';
import { ALL_GLOBAL_COUNTRIES } from '../../data/countriesData';
import { createPiPayment } from '../../lib/piSdk';
import { DigitalReceiptModal } from './DigitalReceiptModal';
import { formatPiAmount } from '../../utils/formatters';
import { ProviderValidationFactory } from '../../modules/utility/providerValidation';
import { supportsServiceDiscovery } from '../../lib/utility/serviceDiscovery';
import { resolveElectricityProviders } from '../../lib/utility/electricityDiscovery';
import { TransportDiscovery } from './discovery/TransportDiscovery';
import { WaterDiscovery } from './discovery/WaterDiscovery';
import { GovernmentDiscovery } from './discovery/GovernmentDiscovery';
import { EducationDiscovery } from './discovery/EducationDiscovery';
import { EducationHub } from '../education/EducationHub';
import { ElectricityDiscovery } from './discovery/ElectricityDiscovery';
import { EventsDiscovery } from './discovery/EventsDiscovery';
import { getSubdivisionInfo } from '../../data/countrySubdivisions';

interface FlexibleUtilityModalProps {
  onClose?: () => void;
  piConversionConfig: PiConversionConfig;
  userBalancePi?: number;
  buyerUsername?: string;
  onTransactionSuccess?: (receipt: UtilityTransactionReceipt) => void;
  defaultCategory?: UtilityCategoryType;
  initialCountryCode?: string;
  initialState?: string;
  isEmbedded?: boolean;
}

// Helper: Get flag emoji for country
function getCountryFlagEmoji(countryCodeOrName: string): string {
  if (!countryCodeOrName) return '🌐';
  const code = countryCodeOrName.trim().toUpperCase();
  if (code === 'GLOBAL' || code === 'GLOBAL SERVICES' || countryCodeOrName === 'Global') return '🌐';
  if (code === 'PAN-AFRICA' || code === 'WEST AFRICA') return '🌍';
  if (code.length === 2 && /^[A-Z]{2}$/.test(code)) {
    return String.fromCodePoint(...code.split('').map(c => 127397 + c.charCodeAt(0)));
  }
  if (countryCodeOrName === 'Nigeria') return '🇳🇬';
  if (countryCodeOrName === 'Kenya') return '🇰🇪';
  if (countryCodeOrName === 'United Arab Emirates' || countryCodeOrName === 'UAE') return '🇦🇪';
  if (countryCodeOrName === 'United Kingdom' || countryCodeOrName === 'UK') return '🇬🇧';
  if (countryCodeOrName === 'United States' || countryCodeOrName === 'USA') return '🇺🇸';
  if (countryCodeOrName === 'Saudi Arabia') return '🇸🇦';
  if (countryCodeOrName === 'Turkey' || countryCodeOrName === 'Türkiye') return '🇹🇷';
  if (countryCodeOrName === 'Ghana') return '🇬🇭';
  if (countryCodeOrName === 'India') return '🇮🇳';
  if (countryCodeOrName === 'South Africa') return '🇿🇦';
  if (countryCodeOrName === 'Philippines') return '🇵🇭';
  if (countryCodeOrName === 'Indonesia') return '🇮🇩';
  if (countryCodeOrName === 'Vietnam') return '🇻🇳';
  return '🌐';
}

// Helper: Get default designations for category if provider doesn't specify
function getDefaultDesignationsForCategory(category: UtilityCategoryType): string[] {
  switch (category) {
    case 'airtime': return ['Prepaid (VTU Top-Up)', 'Postpaid Line Settlement', 'Network PIN Voucher'];
    case 'data': return ['SME Data Bundle', 'Direct 4G/5G Top-Up', 'Corporate Unlimited', 'Night Streamer Pack'];
    case 'electricity': return ['Prepaid Meter Token', 'Postpaid Utility Bill'];
    case 'cable': return ['Decoder Subscription', 'Bouquet Upgrade', 'Monthly Package Renewal'];
    case 'internet': return ['Residential Satellite', 'Priority Broadband', 'Fiber Wi-Fi Pass'];
    case 'water': return ['Prepaid Water Meter', 'Postpaid Municipal Bill'];
    case 'exam': return ['Result Checker PIN', 'Candidate Registration e-PIN', 'Verification Token'];
    case 'education': return ['Tuition Fee Portal', 'Acceptance Fee Deposit', 'Hostel / Accommodation Fee'];
    case 'giftcard': return ['Store Region Voucher', 'Digital Gift Code'];
    case 'voucher': return ['Retail Voucher', 'Store Credit Code'];
    case 'betting': return ['Player Wallet Deposit', 'Bonus Promo Top-Up'];
    case 'gaming': return ['Direct In-Game Top-Up (UID)', 'Redemption Voucher Code'];
    case 'streaming': return ['Individual Subscription', 'Family Plan Voucher', 'Annual Pass'];
    case 'insurance': return ['Policy Premium Renewal', 'Health Cover Deposit'];
    case 'government': return ['Federal Tax / TSA Levy', 'Passport Renewal RRR', 'Municipal Permit'];
    case 'transport': return ['Flight e-Voucher', 'Railway Transit Ticket', 'Bus Express Pass'];
    case 'events': return ['VIP Access Pass', 'Regular Event Ticket', 'Early Bird Delegate'];
    case 'ecommerce': return ['Store Credit Voucher', 'Retail Gift Certificate'];
    default: return ['Standard Utility Service'];
  }
}

export const FlexibleUtilityModal: React.FC<FlexibleUtilityModalProps> = ({
  onClose,
  piConversionConfig,
  userBalancePi = 1250.00,
  buyerUsername = 'Pioneer_User',
  onTransactionSuccess,
  defaultCategory = 'airtime',
  initialCountryCode = 'GLOBAL',
  initialState,
  isEmbedded = false
}) => {
  const { t } = useTranslation();
  // Navigation & Category state
  const [selectedCategory, setSelectedCategory] = useState<UtilityCategoryType>(defaultCategory);
  
  // Country & State Selection State
  const [selectedCountryCode, setSelectedCountryCode] = useState<string>(initialCountryCode || 'GLOBAL');
  const [selectedState, setSelectedState] = useState<string>(initialState || '');
  const [countrySearchQuery, setCountrySearchQuery] = useState<string>('');

  // Synchronize state when defaultCategory, initialCountryCode or initialState props change
  useEffect(() => {
    if (defaultCategory) {
      setSelectedCategory(defaultCategory);
      setSelectedProvider(null);
      setSelectedPackage(null);
      setAccountNumber('');
    }
  }, [defaultCategory]);

  useEffect(() => {
    if (initialCountryCode) {
      setSelectedCountryCode(initialCountryCode);
    }
    if (initialState !== undefined) {
      setSelectedState(initialState);
    }
  }, [initialCountryCode, initialState]);

  // Provider & Designation State
  const [selectedProvider, setSelectedProvider] = useState<UtilityServiceProvider | null>(null);
  const [selectedDesignation, setSelectedDesignation] = useState<string>('');

  // Purchase Mode & Plan State
  const [purchaseMode, setPurchaseMode] = useState<'custom' | 'package'>('custom');
  const [customAmountInput, setCustomAmountInput] = useState<string>('');
  const [selectedPackage, setSelectedPackage] = useState<UtilityProviderPackage | null>(null);
  const [fxQuote, setFxQuote] = useState<{ currency: string; amount: number; amountUsd: number; referencePiAmount: number; token: string; expiresAt: string } | null>(null);
  const [fxQuoteLoading, setFxQuoteLoading] = useState(false);
  const [fxQuoteError, setFxQuoteError] = useState<string | null>(null);

  // Customer Account & Validation State
  const [accountNumber, setAccountNumber] = useState('');
  const [isValidatingAccount, setIsValidatingAccount] = useState(false);
  const [accountValidationResult, setAccountValidationResult] = useState<{
    valid: boolean;
    name?: string;
    message?: string;
    requiresManualVerification?: boolean;
    verificationMethod?: string;
    disclaimer?: string;
  } | null>(null);

  // Review & Processing State
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [generatedReceipt, setGeneratedReceipt] = useState<UtilityTransactionReceipt | null>(null);

  // Canonical full global country catalog derived from ALL_GLOBAL_COUNTRIES and SAMPLE_UTILITY_PROVIDERS
  const allGlobalCountries = useMemo(() => {
    const map = new Map<string, { code: string; name: string; flag: string; dialCode?: string }>();

    // Global Services default first
    map.set('GLOBAL', { code: 'GLOBAL', name: 'Global Services', flag: '🌐', dialCode: '' });

    // Canonical ALL_GLOBAL_COUNTRIES (190+ authoritative countries)
    ALL_GLOBAL_COUNTRIES.forEach((c) => {
      map.set(c.code, { code: c.code, name: c.name, flag: c.flag, dialCode: c.dialCode });
    });

    // Populate with any remaining entries from AIRTIME_COUNTRIES
    AIRTIME_COUNTRIES.forEach((c) => {
      if (!map.has(c.code)) {
        map.set(c.code, { code: c.code, name: c.name, flag: c.flag, dialCode: c.dialCode });
      }
    });

    // Populate any remaining provider countries
    SAMPLE_UTILITY_PROVIDERS.forEach((p) => {
      if (!p.enabled) return;
      const code = (p.countryCode || (p.country === 'Global' ? 'GLOBAL' : p.country.slice(0, 2))).toUpperCase();
      if (!map.has(code)) {
        map.set(code, {
          code,
          name: p.country,
          flag: getCountryFlagEmoji(code || p.country)
        });
      }
    });

    return Array.from(map.values());
  }, []);

  const selectedCountryCurrency = ALL_GLOBAL_COUNTRIES.find((country) => country.code === selectedCountryCode)?.currency;

  const selectedCountryObj = useMemo(() => {
    return allGlobalCountries.find((c) => c.code === selectedCountryCode) || {
      code: selectedCountryCode,
      name: selectedCountryCode === 'GLOBAL' ? 'Global Services' : selectedCountryCode,
      flag: getCountryFlagEmoji(selectedCountryCode)
    };
  }, [allGlobalCountries, selectedCountryCode]);

  const filteredGlobalCountries = useMemo(() => {
    if (!countrySearchQuery.trim()) return allGlobalCountries;
    const q = countrySearchQuery.toLowerCase().trim();
    return allGlobalCountries.filter((c) =>
      c.name.toLowerCase().includes(q) ||
      c.code.toLowerCase().includes(q) ||
      (c.dialCode && c.dialCode.includes(q))
    );
  }, [allGlobalCountries, countrySearchQuery]);

  // Derive all available providers for selected category (memoized)
  const categoryProviders = useMemo(() => {
    return SAMPLE_UTILITY_PROVIDERS.filter(
      (p) => p.category === selectedCategory && p.enabled
    );
  }, [selectedCategory]);

  // Filter providers for country and state (memoized)
  const availableProvidersForCountry = useMemo(() => {
    const activeCode = (selectedCountryCode || 'GLOBAL').toUpperCase();

    if (selectedCategory === 'electricity') {
      const elecRes = resolveElectricityProviders(
        { countryCode: activeCode, state: selectedState },
        categoryProviders
      );
      return elecRes.availableProviders;
    }

    const countryMatches = categoryProviders.filter(p => {
      const pCode = (p.countryCode || (p.country === 'Global' ? 'GLOBAL' : p.country.slice(0, 2))).toUpperCase();
      if (activeCode === 'GLOBAL') {
        return true;
      }
      return pCode === activeCode || pCode === 'GLOBAL';
    });

    if (selectedState && selectedState.trim()) {
      const stateMatches = countryMatches.filter(p => 
        p.state && (
          p.state.toLowerCase() === selectedState.toLowerCase() ||
          p.state.toLowerCase().includes(selectedState.toLowerCase())
        )
      );
      if (stateMatches.length > 0) {
        const otherMatches = countryMatches.filter(p => !p.state || p.state === 'National' || p.state === 'Nationwide');
        return [...stateMatches, ...otherMatches];
      }
    }

    return countryMatches;
  }, [categoryProviders, selectedCategory, selectedCountryCode, selectedState]);

  // Initialise or gracefully adapt Provider / Designation when category or location changes
  useEffect(() => {
    if (availableProvidersForCountry.length > 0) {
      const isCurrentStillValid = selectedProvider && availableProvidersForCountry.some(p => p.id === selectedProvider.id);
      if (!isCurrentStillValid) {
        const firstProv = availableProvidersForCountry[0];
        setSelectedProvider(firstProv);

        const desigs = firstProv.designations || getDefaultDesignationsForCategory(selectedCategory);
        setSelectedDesignation(desigs[0] || 'Standard Service');

        if (firstProv.supportsCustomAmount) {
          setPurchaseMode('custom');
        } else if (firstProv.supportsFixedPackages && firstProv.packages.length > 0) {
          setPurchaseMode('package');
          setSelectedPackage(firstProv.packages[0]);
        }
        setAccountValidationResult(null);
      }
    } else {
      setSelectedProvider(null);
    }
  }, [availableProvidersForCountry, selectedCategory]);

  // Handle Provider selection
  const handleSelectProvider = (prov: UtilityServiceProvider) => {
    setSelectedProvider(prov);
    setErrorMessage(null);
    setAccountValidationResult(null);

    const desigs = prov.designations || getDefaultDesignationsForCategory(selectedCategory);
    if (!selectedDesignation || !desigs.includes(selectedDesignation)) {
      setSelectedDesignation(desigs[0] || 'Standard Service');
    }

    if (purchaseMode === 'package') {
      if (prov.supportsFixedPackages && prov.packages.length > 0) {
        setSelectedPackage(prov.packages[0]);
      } else if (prov.supportsCustomAmount) {
        setPurchaseMode('custom');
      }
    } else if (purchaseMode === 'custom') {
      if (!prov.supportsCustomAmount && prov.supportsFixedPackages && prov.packages.length > 0) {
        setPurchaseMode('package');
        setSelectedPackage(prov.packages[0]);
      }
    }
  };

  // Handle Custom Amount changes preserving raw user strings (e.g. "0", "0.", "0.1", "1", "1.5", "10.25")
  const handleCustomAmountChange = (raw: string) => {
    if (raw === '') {
      setCustomAmountInput('');
      return;
    }
    // Allow only numeric digits and at most one decimal point
    const sanitized = raw.replace(/[^0-9.]/g, '');
    const parts = sanitized.split('.');
    let cleaned = sanitized;
    if (parts.length > 2) {
      cleaned = parts[0] + '.' + parts.slice(1).join('');
    }
    setCustomAmountInput(cleaned);
    if (purchaseMode !== 'custom') {
      setPurchaseMode('custom');
    }
  };

  // Handle preset dollar clicks
  const handleSelectPresetAmount = (amt: number) => {
    setPurchaseMode('custom');
    setCustomAmountInput(amt.toString());
  };

  // Handle Package Selection
  const handleSelectPackage = (pkg: UtilityProviderPackage) => {
    setPurchaseMode('package');
    setSelectedPackage(pkg);
  };

  // Icon mapping helper
  const renderCategoryIcon = (catKey: string, className = "w-5 h-5") => {
    switch (catKey) {
      case 'airtime': return <Smartphone className={className} />;
      case 'data': return <Wifi className={className} />;
      case 'electricity': return <Zap className={className} />;
      case 'cable': return <Tv className={className} />;
      case 'internet': return <Globe className={className} />;
      case 'water': return <Droplets className={className} />;
      case 'exam': return <GraduationCap className={className} />;
      case 'education': return <BookOpen className={className} />;
      case 'giftcard': return <Gift className={className} />;
      case 'voucher': return <Ticket className={className} />;
      case 'betting': return <Coins className={className} />;
      case 'gaming': return <Gamepad2 className={className} />;
      case 'streaming': return <Film className={className} />;
      case 'insurance': return <Shield className={className} />;
      case 'government': return <Building2 className={className} />;
      case 'transport': return <Plane className={className} />;
      case 'events': return <Ticket className={className} />;
      case 'ecommerce': return <ShoppingBag className={className} />;
      default: return <Zap className={className} />;
    }
  };

  // Utility specific field labels
  const getUtilityFieldLabel = (): string => {
    if (selectedCategory === 'airtime' || selectedCategory === 'data') return t('utilities.field.mobileNumber');
    if (selectedCategory === 'electricity') return t('utilities.field.meterNumber');
    if (selectedCategory === 'cable') return t('utilities.field.smartcardNumber');
    if (selectedCategory === 'internet') return t('utilities.field.accountPhoneNumber');
    if (selectedCategory === 'education' || selectedCategory === 'exam') return t('utilities.field.studentCandidateDetails');
    if (selectedCategory === 'water') return t('utilities.field.customerMeterAccount');
    if (selectedCategory === 'government') return t('utilities.field.invoiceReference');
    return selectedProvider?.accountLabel || t('utilities.field.accountDetails');
  };

  // Provider title
  const getProviderSelectionTitle = (): string => {
    if (selectedCategory === 'airtime' || selectedCategory === 'data') return t('utilities.providerTitle.network');
    if (selectedCategory === 'electricity') return t('utilities.providerTitle.electricity');
    if (selectedCategory === 'cable') return t('utilities.providerTitle.cableTv');
    if (selectedCategory === 'education' || selectedCategory === 'exam') return t('utilities.providerTitle.education');
    if (selectedCategory === 'giftcard') return t('utilities.providerTitle.giftCard');
    return t('utilities.providerTitle.service');
  };

  // Account Validation Handler via Provider Abstraction Adapter
  const handleValidateAccount = async () => {
    const fieldLabel = getUtilityFieldLabel();
    if (!accountNumber.trim()) {
      setErrorMessage(`Please enter your ${fieldLabel} first.`);
      return;
    }

    if (!selectedProvider) {
      setErrorMessage('Please select a utility service provider.');
      return;
    }

    setErrorMessage(null);
    setIsValidatingAccount(true);

    try {
      const adapter = ProviderValidationFactory.getAdapter(
        selectedProvider.id,
        selectedProvider.hasDirectValidationApi ?? false
      );

      const result = await adapter.validateAccount(accountNumber, selectedProvider.name);

      setAccountValidationResult({
        valid: result.valid,
        name: result.accountName || `Verified Account #${accountNumber}`,
        message: result.statusMessage,
        requiresManualVerification: result.requiresManualVerification,
        verificationMethod: result.verificationMethod,
        disclaimer: result.disclaimer
      });
    } catch {
      setAccountValidationResult({
        valid: false,
        message: 'Live account verification is unavailable. No verification is claimed; please retry when the provider validation service is available.',
        requiresManualVerification: true,
        verificationMethod: 'UNCONFIGURED',
        disclaimer: 'Account details have not been verified by the provider.'
      });
    } finally {
      setIsValidatingAccount(false);
    }
  };

  // Dynamic Pi Calculation
  const getActiveFiatPrice = (): number => {
    if (purchaseMode === 'package' && selectedPackage) {
      return selectedPackage.fiatPrice;
    }
    if (!customAmountInput || customAmountInput.trim() === '') {
      return 0;
    }
    const parsed = parseFloat(customAmountInput);
    return !isNaN(parsed) && isFinite(parsed) && parsed > 0 ? parsed : 0;
  };

  const activeFiatAmount = getActiveFiatPrice();
  const activeFiatCurrency = (purchaseMode === 'package' && selectedPackage ? selectedPackage.currency : selectedCountryCurrency?.code || selectedProvider?.currency || '').trim().toUpperCase();
  const activeFiatSymbol = purchaseMode === 'package' && selectedPackage ? (selectedPackage.currency === 'USD' ? '$' : selectedPackage.currency) : (selectedCountryCurrency?.symbol || (activeFiatCurrency === 'USD' ? '$' : activeFiatCurrency));
  const presetAmounts = selectedCountryCode === 'NG' ? [500, 1000, 2000, 5000, 10000] : [5, 10, 25, 50, 100];

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setFxQuote(null);
    setFxQuoteError(null);

    if (!Number.isFinite(activeFiatAmount) || activeFiatAmount <= 0 || !activeFiatCurrency) {
      setFxQuoteLoading(false);
      return () => controller.abort();
    }

    setFxQuoteLoading(true);
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/api/fx/quote-to-pi', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ amount: activeFiatAmount, currency: activeFiatCurrency }),
          signal: controller.signal
        });
        const payload = await response.json();
        if (!response.ok || payload?.success !== true || !payload?.quote || typeof payload?.fxQuoteToken !== 'string' || !payload.fxQuoteToken || typeof payload?.fxQuoteExpiresAt !== 'string') {
          throw new Error(payload?.message || 'Live currency conversion is unavailable.');
        }
        if (!cancelled) {
          setFxQuote({
            currency: String(payload.quote.currency || '').toUpperCase(),
            amount: Number(payload.quote.amount),
            amountUsd: Number(payload.quote.amountUsd),
            referencePiAmount: Number(payload.quote.referencePiAmount),
            token: payload.fxQuoteToken,
            expiresAt: payload.fxQuoteExpiresAt
          });
        }
      } catch (error: any) {
        if (!cancelled && error?.name !== 'AbortError') setFxQuoteError(error?.message || 'Live currency conversion is unavailable.');
      } finally {
        if (!cancelled) setFxQuoteLoading(false);
      }
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [activeFiatAmount, activeFiatCurrency]);

  const hasCurrentFxQuote = !!fxQuote && !!fxQuote.token && Date.parse(fxQuote.expiresAt) > Date.now() && fxQuote.currency === activeFiatCurrency && fxQuote.amount === activeFiatAmount && Number.isFinite(fxQuote.referencePiAmount) && fxQuote.referencePiAmount > 0;
  const calculatedPiAmount = hasCurrentFxQuote ? fxQuote!.referencePiAmount : 0;
  const minPiThreshold = piConversionConfig.minPurchasePi || 0.00000001;
  const isWithinLimits =
    calculatedPiAmount >= minPiThreshold &&
    calculatedPiAmount <= (piConversionConfig.maxPurchasePi || 1000.00);

  // Execute Pi Payment
  const handleExecutePayment = async () => {
    let finalPiAmount = calculatedPiAmount;

    if (!selectedProvider) return;
    if (!accountNumber.trim()) {
      setErrorMessage(`Please enter your ${getUtilityFieldLabel()}.`);
      return;
    }
    if (purchaseMode === 'custom' && Number(getActiveFiatPrice()) <= 0) {
      setErrorMessage('Please enter a valid amount greater than $0.');
      return;
    }
    if (purchaseMode === 'package' && !selectedPackage) {
      setErrorMessage('Please select a package plan.');
      return;
    }
    if (!isWithinLimits) {
      setErrorMessage(`Calculated Pi amount (${formatPiAmount(finalPiAmount)} π) is outside allowable limits.`);
      return;
    }
    if (!accountValidationResult?.valid) {
      setErrorMessage('Live provider/account verification is required before payment. No unverified utility payment will be submitted.');
      return;
    }
    if (fxQuoteLoading || !hasCurrentFxQuote) {
      setErrorMessage(fxQuoteError || 'Waiting for a current server-verified currency quote. No payment was started.');
      return;
    }

    setErrorMessage(null);
    setIsProcessingPayment(true);

    const activeFiat = getActiveFiatPrice();
    const memoText = `${selectedProvider.name} (${selectedDesignation}) - ${activeFiat.toFixed(2)} ${activeFiatCurrency}`;

    try {
      const quoteResponse = await fetch('/api/fx/quote-to-pi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ amount: activeFiat, currency: activeFiatCurrency })
      });
      const quotePayload = await quoteResponse.json();
      if (!quoteResponse.ok || quotePayload?.success !== true || !quotePayload?.quote || typeof quotePayload?.fxQuoteToken !== 'string' || !quotePayload.fxQuoteToken || typeof quotePayload?.fxQuoteExpiresAt !== 'string' || String(quotePayload.quote.currency || '').toUpperCase() !== activeFiatCurrency) {
        throw new Error(quotePayload?.message || 'Could not refresh the currency quote. No payment was started.');
      }
      finalPiAmount = Number(quotePayload.quote.referencePiAmount);
      if (!Number.isFinite(finalPiAmount) || finalPiAmount < minPiThreshold || finalPiAmount > (piConversionConfig.maxPurchasePi || 1000.00)) {
        throw new Error('The refreshed Pi reference amount is outside allowable limits. No payment was started.');
      }
      setFxQuote({ currency: activeFiatCurrency, amount: activeFiat, amountUsd: Number(quotePayload.quote.amountUsd), referencePiAmount: finalPiAmount, token: quotePayload.fxQuoteToken, expiresAt: quotePayload.fxQuoteExpiresAt });

      const paymentResult = await createPiPayment({
        amountPi: finalPiAmount,
        memo: memoText,
        metadata: {
          category: selectedCategory,
          countryCode: selectedCountryCode,
          state: selectedState,
          providerId: selectedProvider.id,
          providerName: selectedProvider.name,
          designation: selectedDesignation,
          accountNumber,
          accountName: accountValidationResult?.name || 'Verified Customer',
          fiatAmount: activeFiat,
          fiatCurrency: activeFiatCurrency,
          fxQuoteToken: quotePayload.fxQuoteToken,
          fxQuoteExpiresAt: quotePayload.fxQuoteExpiresAt,
          piRateApplied: piConversionConfig.piRateUsd,
          packageName: selectedPackage?.name || 'Custom Purchase'
        }
      });

      if (paymentResult && paymentResult.success) {
        const isFulfilled = paymentResult.fulfillmentStatus === 'FULFILLED';
        const token = isFulfilled ? (paymentResult.data?.tokenOrCode || paymentResult.data?.providerReference) : undefined;
        
        const transactionId = paymentResult.data?.transactionId;
        const piPaymentId = paymentResult.paymentId;
        const piTxid = paymentResult.txid;
        if (!transactionId || !piPaymentId || !piTxid) {
          setErrorMessage('Payment was not accepted because the server did not return complete payment identifiers. No synthetic receipt was created.');
          return;
        }
        const receipt: UtilityTransactionReceipt = {
          transactionId,
          piPaymentId,
          piTxid,
          category: selectedCategory,
          providerId: selectedProvider.id,
          providerName: selectedProvider.name,
          accountNumber,
          accountName: accountValidationResult?.name || 'Verified Customer',
          piAmount: finalPiAmount,
          fiatAmount: activeFiat,
          fiatCurrency: activeFiatCurrency,
          timestamp: new Date().toISOString(),
          status: isFulfilled ? 'SUCCESS' : 'PROCESSING',
          tokenOrCode: token,
          packageName: selectedPackage?.name,
          appliedPiRateUsd: piConversionConfig.piRateUsd,
          orderProtectionGuaranteed: paymentResult.data?.orderProtectionGuaranteed === true,
          buyerUsername: buyerUsername || 'Pioneer_User'
        };

        setGeneratedReceipt(receipt);
        if (onTransactionSuccess) {
          onTransactionSuccess(receipt);
        }
      } else {
        setErrorMessage(paymentResult?.message || 'Payment process cancelled or incomplete.');
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Payment execution failed. Please check wallet connectivity.');
    } finally {
      setIsProcessingPayment(false);
    }
  };

  const activeDesignations = selectedProvider?.designations || getDefaultDesignationsForCategory(selectedCategory);

  const contentInner = (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl w-full max-w-4xl overflow-hidden shadow-2xl flex flex-col">
      
      {/* Modal Header */}
      {!isEmbedded && (
        <div className="bg-gradient-to-r from-slate-950 via-purple-950 to-slate-900 p-4 sm:p-5 text-white flex items-center justify-between border-b border-purple-900/40">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-500/20 border border-purple-500/30 flex items-center justify-center">
              {renderCategoryIcon(selectedCategory, "w-5 h-5 text-amber-400")}
            </div>
            <div>
              <div className="text-xs font-black text-amber-300 uppercase tracking-wider">
                {t('utilities.globalServices')}
              </div>
              <h2 className="text-base sm:text-lg font-black text-white">
                {t(`utilities.category.${selectedCategory}.name`, undefined, UTILITY_CATEGORY_META[selectedCategory]?.title || selectedCategory)}
              </h2>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs font-bold px-2.5 py-1 rounded-xl bg-slate-800 text-amber-300 border border-amber-500/30">
              Configured Rate: 1 π = ${piConversionConfig.piRateUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
            </span>
            {onClose && (
              <button
                onClick={onClose}
                className="p-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main Flow Container */}
      <div className="p-4 sm:p-6 space-y-6 overflow-y-auto max-h-[80vh]">
        
        {/* DISCOVERY ENGINES FOR COMPLEX CATEGORIES */}
        {supportsServiceDiscovery(selectedCategory) ? (
          <div className="space-y-5">
            {selectedCategory === 'transport' && (
              <TransportDiscovery
                providers={SAMPLE_UTILITY_PROVIDERS}
                selectedCountryCode={selectedCountryCode}
                initialState={selectedState}
                onCountryChange={(code) => {
                  setSelectedCountryCode(code);
                  setSelectedState('');
                }}
                onStateChange={(st) => setSelectedState(st)}
                piConversionConfig={piConversionConfig}
                userBalancePi={userBalancePi}
                buyerUsername={buyerUsername}
                onTransactionSuccess={onTransactionSuccess}
                onSelectOption={(provider, routeMeta) => {
                  handleSelectProvider(provider);
                  const paxName = routeMeta.passengerDetails ? `${routeMeta.passengerDetails.givenName} ${routeMeta.passengerDetails.familyName}` : '';
                  const paxStr = paxName ? ` [Pax: ${paxName}]` : '';
                  setSelectedDesignation(`${routeMeta.tripDetails}${paxStr}`);
                  setPurchaseMode('custom');
                  const cleanFare = typeof routeMeta.fiatFare === 'number' && Number.isFinite(routeMeta.fiatFare) && routeMeta.fiatFare > 0
                    ? routeMeta.fiatFare
                    : 25.0;
                  setCustomAmountInput(cleanFare.toFixed(2));
                  setAccountNumber(
                    routeMeta.passengerDetails?.passportNumber 
                      ? `PAX-DOC-${routeMeta.passengerDetails.passportNumber}`
                      : `PASSENGER-REF-${routeMeta.originCode}-${routeMeta.destinationCode}`
                  );
                }}
              />
            )}

            {selectedCategory === 'electricity' && (
              <ElectricityDiscovery
                providers={SAMPLE_UTILITY_PROVIDERS}
                selectedCountryCode={selectedCountryCode}
                initialState={selectedState}
                piConversionConfig={piConversionConfig}
                userBalancePi={userBalancePi}
                buyerUsername={buyerUsername}
                onCountryChange={(code) => {
                  setSelectedCountryCode(code);
                  setSelectedState('');
                }}
                onStateChange={(st) => setSelectedState(st)}
                onSelectElectricityService={(provider) => {
                  handleSelectProvider(provider);
                }}
                onTransactionSuccess={onTransactionSuccess}
              />
            )}

            {selectedCategory === 'water' && (
              <WaterDiscovery
                providers={SAMPLE_UTILITY_PROVIDERS}
                selectedCountryCode={selectedCountryCode}
                initialState={selectedState}
                piConversionConfig={piConversionConfig}
                userBalancePi={userBalancePi}
                buyerUsername={buyerUsername}
                onCountryChange={(code) => {
                  setSelectedCountryCode(code);
                  setSelectedState('');
                }}
                onStateChange={(st) => setSelectedState(st)}
                onSelectWaterService={(provider, designation) => {
                  handleSelectProvider(provider);
                  setSelectedDesignation(designation);
                }}
                onTransactionSuccess={onTransactionSuccess}
              />
            )}

            {selectedCategory === 'government' && (
              <GovernmentDiscovery
                providers={SAMPLE_UTILITY_PROVIDERS}
                selectedCountryCode={selectedCountryCode}
                initialState={selectedState}
                piConversionConfig={piConversionConfig}
                userBalancePi={userBalancePi}
                buyerUsername={buyerUsername}
                onCountryChange={(code) => {
                  setSelectedCountryCode(code);
                  setSelectedState('');
                }}
                onStateChange={(st) => setSelectedState(st)}
                onSelectGovernmentAgency={(provider, serviceName) => {
                  handleSelectProvider(provider);
                  setSelectedDesignation(serviceName);
                }}
                onTransactionSuccess={onTransactionSuccess}
              />
            )}

            {selectedCategory === 'education' && (
              <div className="p-4 sm:p-6">
                <EducationHub
                  onBackToUtilities={() => {
                    if (onClose) onClose();
                  }}
                />
              </div>
            )}

            {selectedCategory === 'events' && (
              <EventsDiscovery
                selectedCountryCode={selectedCountryCode}
                piConversionConfig={piConversionConfig}
                userBalancePi={userBalancePi}
                buyerUsername={buyerUsername}
                onCountryChange={(code) => {
                  setSelectedCountryCode(code);
                  setSelectedState('');
                }}
                onTransactionSuccess={onTransactionSuccess}
              />
            )}
          </div>
        ) : (
          /* STANDARD UTILITY FLOW */
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            
            {/* Left Column: Location, Provider, Service Details, Package / Amount */}
            <div className="lg:col-span-7 space-y-5">
              
              {/* SERVICE AVAILABILITY & REGION SELECTION */}
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/80 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <label className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                      <Globe className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
                      Service availability
                    </label>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Search or select from 190+ countries to see available utility networks and local service providers.
                    </p>
                  </div>
                  
                  <div className="flex items-center gap-1.5 self-start sm:self-auto">
                    {selectedCountryCode !== 'GLOBAL' && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedCountryCode('GLOBAL');
                          setSelectedState('');
                          setCountrySearchQuery('');
                          setErrorMessage(null);
                          setAccountNumber('');
                          setAccountValidationResult(null);
                        }}
                        className="text-[11px] font-extrabold px-2.5 py-1 rounded-xl bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 hover:bg-purple-100 dark:hover:bg-purple-900/60 transition-colors"
                      >
                        Reset to Global
                      </button>
                    )}
                    <span className="text-xs font-extrabold px-3 py-1.5 rounded-xl bg-purple-50 dark:bg-purple-950/80 border border-purple-200 dark:border-purple-800 text-purple-900 dark:text-purple-200 flex items-center gap-1.5 shadow-sm">
                      <span className="text-base leading-none">{selectedCountryObj.flag}</span>
                      <span>{selectedCountryObj.name}</span>
                      {selectedState ? (
                        <span className="text-amber-600 dark:text-amber-400 font-bold border-l border-purple-300 dark:border-purple-700 pl-1.5">
                          · {selectedState}
                        </span>
                      ) : (
                        <span className="text-slate-400 border-l border-purple-300 dark:border-purple-700 pl-1.5">
                          · All Regions
                        </span>
                      )}
                    </span>
                  </div>
                </div>

                {/* Quick Discovery Button & Search Bar for All Global Countries */}
                <div className="flex flex-col sm:flex-row gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCountryCode('GLOBAL');
                      setSelectedState('');
                      setCountrySearchQuery('');
                      setErrorMessage(null);
                      setAccountNumber('');
                      setAccountValidationResult(null);
                    }}
                    className={`px-3 py-2 rounded-xl text-xs font-extrabold transition-all flex items-center justify-center gap-1.5 border shrink-0 ${
                      selectedCountryCode === 'GLOBAL'
                        ? 'bg-purple-600 text-white border-purple-600 shadow-sm'
                        : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:border-purple-400'
                    }`}
                  >
                    <span>🌐</span>
                    <span>{t('utilities.globalServices')}</span>
                  </button>

                  <div className="relative flex-1">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      placeholder={t('utilities.searchCountriesPlaceholder')}
                      value={countrySearchQuery}
                      onChange={(e) => setCountrySearchQuery(e.target.value)}
                      className="w-full pl-9 pr-8 py-2 rounded-xl text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500/30 transition-all"
                    />
                    {countrySearchQuery && (
                      <button
                        type="button"
                        onClick={() => setCountrySearchQuery('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-0.5"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Search Results Filter (if searching) */}
                {countrySearchQuery.trim() !== '' && (
                  <div className="p-2.5 bg-white dark:bg-slate-900 rounded-xl border border-purple-200 dark:border-purple-900/50 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-bold text-slate-500">
                      <span>{t('utilities.countrySearchResultsCount', { count: filteredGlobalCountries.length })}</span>
                      <button
                        type="button"
                        onClick={() => setCountrySearchQuery('')}
                        className="text-purple-600 dark:text-purple-400 hover:underline text-[10px]"
                      >
                        {t('utilities.clearCountrySearch')}
                      </button>
                    </div>
                    {filteredGlobalCountries.length === 0 ? (
                      <div className="text-xs text-amber-500 py-2 text-center">
                        {t('utilities.noCountriesFound', { query: countrySearchQuery })}.
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 max-h-36 overflow-y-auto pr-1">
                        {filteredGlobalCountries.slice(0, 24).map((c) => {
                          const isSelected = selectedCountryCode === c.code;
                          return (
                            <button
                              key={c.code}
                              type="button"
                              onClick={() => {
                                setSelectedCountryCode(c.code);
                                setSelectedState('');
                                setCountrySearchQuery('');
                                setErrorMessage(null);
                                setAccountNumber('');
                                setAccountValidationResult(null);
                              }}
                              className={`p-1.5 rounded-lg text-left text-xs font-bold transition-all flex items-center gap-1.5 border truncate ${
                                isSelected
                                  ? 'bg-purple-600 text-white border-purple-600'
                                  : 'bg-slate-50 dark:bg-slate-800/80 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-purple-400'
                              }`}
                            >
                              <span className="text-sm leading-none shrink-0">{c.flag}</span>
                              <span className="truncate">{c.name}</span>
                              <span className="text-[10px] opacity-70 ml-auto font-mono shrink-0">{c.code}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Country Dropdown & Region Subdivisions */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <select
                      value={selectedCountryCode}
                      onChange={(e) => {
                        const newCode = e.target.value;
                        setSelectedCountryCode(newCode);
                        setSelectedState('');
                        setErrorMessage(null);
                        setAccountNumber('');
                        setAccountValidationResult(null);
                      }}
                      className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-purple-500"
                    >
                      {allGlobalCountries.map((c) => (
                        <option key={`country-${c.code}`} value={c.code}>
                          {c.flag} {c.name} {c.code !== 'GLOBAL' ? `(${c.code})` : ''}{c.dialCode ? ` [${c.dialCode}]` : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  {(() => {
                    const subInfo = getSubdivisionInfo(selectedCountryCode);
                    if (subInfo.subdivisions && subInfo.subdivisions.length > 0) {
                      return (
                        <div>
                          <select
                            value={selectedState}
                            onChange={(e) => setSelectedState(e.target.value)}
                            className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-purple-500"
                          >
                            <option value="">All {subInfo.subdivisionName ? `${subInfo.subdivisionName}s` : 'Regions'} / Nationwide</option>
                            {subInfo.subdivisions.map((st) => (
                              <option key={st} value={st}>{st}</option>
                            ))}
                          </select>
                        </div>
                      );
                    }
                    return (
                      <div className="flex items-center px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-[11px] font-semibold text-slate-500">
                        <span>{t('utilities.nationwideCoverage')}</span>
                      </div>
                    );
                  })()}
                </div>
              </div>

              {/* PROVIDER SELECTION (MUST BE AFTER UTILITY SELECTION) */}
              <div className="space-y-2">
                <label className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-300 block">
                  {getProviderSelectionTitle()}
                </label>

                {availableProvidersForCountry.length === 0 ? (
                  <div className="p-5 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-center space-y-3">
                    <AlertCircle className="w-7 h-7 text-amber-500 mx-auto" />
                    <div>
                      <h4 className="font-bold text-xs text-amber-600 dark:text-amber-400">
                        {selectedCategory === 'airtime'
                          ? `Mobile Airtime is not currently available for ${selectedCountryObj.name}.`
                          : selectedCategory === 'data'
                          ? `Mobile Data is not currently available for ${selectedCountryObj.name}.`
                          : `No ${UTILITY_CATEGORY_META[selectedCategory]?.title || selectedCategory} providers are currently configured for ${selectedCountryObj.name}.`}
                      </h4>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                        Telecom carrier integrations and local gateways are expanding continuously across global regions.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCountryCode('GLOBAL');
                        setSelectedState('');
                        setCountrySearchQuery('');
                        setErrorMessage(null);
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-purple-600 text-white text-xs font-bold shadow-md hover:bg-purple-700 transition-colors"
                    >
                      <Globe className="w-3.5 h-3.5" />
                      <span>{t('utilities.exploreGlobalServices')}</span>
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {availableProvidersForCountry.map((prov) => {
                      const isSelected = selectedProvider?.id === prov.id;
                      return (
                        <div
                          key={prov.id}
                          onClick={() => handleSelectProvider(prov)}
                          className={`p-3 rounded-2xl border transition-all cursor-pointer flex items-center justify-between gap-3 ${
                            isSelected
                              ? 'bg-purple-50 dark:bg-purple-950/60 border-purple-600 ring-2 ring-purple-500/30'
                              : 'bg-slate-50 dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 hover:border-purple-400'
                          }`}
                        >
                          <div className="flex items-center gap-2.5">
                            <img
                              src={prov.logo}
                              alt={prov.name}
                              referrerPolicy="no-referrer"
                              className="w-9 h-9 rounded-xl object-cover border border-slate-200 dark:border-slate-700 shrink-0"
                            />
                            <div>
                              <h4 className="font-bold text-xs text-slate-900 dark:text-slate-100 line-clamp-1">{prov.name}</h4>
                              <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                                <span className="text-[10px] text-slate-500 font-semibold">{getCountryFlagEmoji(prov.countryCode || prov.country)} {prov.country}</span>
                                {prov.state && (
                                  <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700/50">
                                    {prov.state}
                                  </span>
                                )}
                                {prov.enabled === false && (
                                  <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 border border-amber-300 dark:border-amber-700/50">
                                    Gateway Pending
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {isSelected && <Check className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0" />}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* UPSTREAM GATEWAY INTEGRATION STATUS NOTICE (IF SERVICE PENDING) */}
              {selectedProvider && selectedProvider.enabled === false && (
                <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/80 text-amber-900 dark:text-amber-200 text-xs space-y-1.5">
                  <div className="flex items-center gap-2 font-black text-amber-800 dark:text-amber-300">
                    <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span>Upstream Gateway Integration Pending</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                    Direct automated API vending for <strong>{selectedProvider.name}</strong> is currently pending official portal gateway onboarding. Direct checkout is temporarily paused to protect Pioneers from unfulfillable orders.
                  </p>
                </div>
              )}

              {/* DESIGNATION / SERVICE PLAN TYPE (IF APPLICABLE) */}
              {selectedProvider && activeDesignations.length > 0 && (
                <div className="space-y-2 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
                  <label className="text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300 block">
                    Service Plan / Designation
                  </label>

                  <div className="flex flex-wrap gap-2">
                    {activeDesignations.map((desig) => {
                      const isSelected = selectedDesignation === desig;
                      return (
                        <button
                          key={desig}
                          type="button"
                          onClick={() => {
                            setSelectedDesignation(desig);
                            setErrorMessage(null);
                            setAccountValidationResult(null);
                          }}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all ${
                            isSelected
                              ? 'bg-purple-600 text-white border-purple-600 shadow-sm'
                              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-purple-500'
                          }`}
                        >
                          {desig}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* SERVICE DETAILS / ACCOUNT INPUT & VERIFICATION */}
              {selectedProvider && (
                <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 space-y-3">
                  <div className="flex justify-between items-center">
                    <label className="text-xs font-bold text-slate-900 dark:text-slate-100">
                      Enter {getUtilityFieldLabel()}
                    </label>
                    <span className="text-[10px] text-purple-600 dark:text-purple-400 font-bold uppercase">{t('utilities.required')}</span>
                  </div>

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={accountNumber}
                      onChange={(e) => {
                        setAccountNumber(e.target.value);
                        setAccountValidationResult(null);
                      }}
                      placeholder={selectedProvider.accountPlaceholder || `Enter ${getUtilityFieldLabel()}`}
                      className="flex-1 px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-purple-500"
                    />

                    <button
                      type="button"
                      onClick={handleValidateAccount}
                      disabled={isValidatingAccount || !accountNumber.trim()}
                      className="px-4 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs font-bold transition-all flex items-center gap-1.5 shrink-0 shadow-sm"
                    >
                      {isValidatingAccount ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : (
                        <span>{t('utilities.verifyAccount')}</span>
                      )}
                    </button>
                  </div>

                  {accountValidationResult && (
                    <div className={`p-3 rounded-xl text-xs space-y-1 ${
                      accountValidationResult.valid
                        ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20'
                        : 'bg-rose-500/10 text-rose-500 border border-rose-500/20'
                    }`}>
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span className="font-bold">{accountValidationResult.name}</span>
                      </div>
                      <p className="text-[11px] opacity-90 pl-6">{accountValidationResult.message}</p>
                    </div>
                  )}
                </div>
              )}

              {/* PACKAGE OR CUSTOM AMOUNT SELECTION */}
              {selectedProvider && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                      {t('utilities.selectPackageAmount')}
                    </label>

                    <div className="flex bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-700">
                      {selectedProvider.supportsCustomAmount && (
                        <button
                          type="button"
                          onClick={() => setPurchaseMode('custom')}
                          className={`px-3 py-1 rounded-lg text-[11px] font-bold transition-all ${
                            purchaseMode === 'custom'
                              ? 'bg-purple-600 text-white shadow-sm'
                              : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          Custom Amount
                        </button>
                      )}

                      {((selectedProvider.supportsFixedPackages && selectedProvider.packages.length > 0) || (selectedCategory === 'airtime' && selectedCountryCode === 'NG')) && (
                        <button
                          type="button"
                          onClick={() => {
                            setPurchaseMode('package');
                            if (selectedCategory === 'airtime' && selectedCountryCode === 'NG') {
                              setSelectedPackage({
                                id: 'ng-airtime-500',
                                name: '₦500',
                                description: 'Nigerian airtime top-up',
                                fiatPrice: 500,
                                currency: 'NGN',
                                validity: 'Instant'
                              });
                            } else if (!selectedPackage && selectedProvider.packages.length > 0) {
                              setSelectedPackage(selectedProvider.packages[0]);
                            }
                          }}
                          className={`px-3 py-1 rounded-lg text-[11px] font-bold transition-all ${
                            purchaseMode === 'package'
                              ? 'bg-purple-600 text-white shadow-sm'
                              : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          Packages
                        </button>
                      )}
                    </div>
                  </div>

                  {purchaseMode === 'custom' && (
                    <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
                      <div className="flex justify-between text-xs">
                        <span className="font-bold text-slate-700 dark:text-slate-300">{t('utilities.enterPurchaseAmount')}</span>
                        <span className="text-slate-400 font-medium">{activeFiatCurrency || 'Local currency'} ({activeFiatSymbol})</span>
                      </div>

                      <div className="relative">
                        <span className="absolute left-3.5 top-2.5 text-base font-black text-slate-400">{activeFiatSymbol}</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={customAmountInput}
                          onChange={(e) => handleCustomAmountChange(e.target.value)}
                          placeholder="0.00"
                          className="w-full pl-8 pr-4 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-black text-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-purple-500"
                        />
                      </div>

                    </div>
                  )}

                  {purchaseMode === 'package' && (((selectedCategory === 'airtime' && selectedCountryCode === 'NG') || selectedProvider.packages.length > 0)) && (
                    <div className="space-y-2.5">
                      {selectedCategory === 'airtime' && selectedCountryCode === 'NG' && (
                        <p className="text-xs text-slate-500 dark:text-slate-400">{t('utilities.chooseFixedAirtimeAmount')}</p>
                      )}
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                      {(selectedCategory === 'airtime' && selectedCountryCode === 'NG'
                        ? presetAmounts.map((amt) => ({
                            id: `ng-airtime-${amt}`,
                            name: `₦${amt.toLocaleString()}`,
                            description: 'Nigerian airtime top-up',
                            fiatPrice: amt,
                            currency: 'NGN',
                            validity: 'Instant'
                          }))
                        : selectedProvider.packages
                      ).map((pkg) => {
                        const isSelected = selectedPackage?.id === pkg.id;
                        return (
                          <div
                            key={pkg.id}
                            onClick={() => handleSelectPackage(pkg)}
                            className={`p-3.5 rounded-2xl border transition-all cursor-pointer relative space-y-1 ${
                              isSelected
                                ? 'bg-purple-50 dark:bg-purple-950/60 border-purple-600 ring-2 ring-purple-500/30 shadow-sm'
                                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-purple-400'
                            }`}
                          >
                            {pkg.badge && (
                              <span className="absolute top-2 right-2 px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider bg-amber-400 text-slate-950">
                                {pkg.badge}
                              </span>
                            )}

                            <h5 className="font-bold text-xs text-slate-900 dark:text-slate-100">{pkg.name}</h5>
                            <p className="text-[10px] text-slate-400 line-clamp-1">{pkg.description}</p>
                            <div className="pt-2 flex items-center justify-between text-xs border-t border-slate-100 dark:border-slate-800">
                              <span className="font-bold text-slate-500">{pkg.fiatPrice.toFixed(2)} {pkg.currency}</span>
                              <span className="text-[10px] font-semibold text-slate-400">Pi equivalent calculated live at review</span>
                            </div>
                          </div>
                        );
                      })}
                      </div>
                    </div>
                  )}
                </div>
              )}

            </div>

            {/* Right Column: Order Review Summary & Pay with Pi */}
            <div className="lg:col-span-5 space-y-5">
              <div className="p-5 rounded-3xl bg-slate-900 text-white border border-purple-500/30 shadow-2xl space-y-5 sticky top-0">
                
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                  <span className="font-extrabold text-xs text-white flex items-center gap-1.5">
                    <FileText className="w-4 h-4 text-amber-400" />
                    Order Review
                  </span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-300">
                    Pi-Native
                  </span>
                </div>

                <div className="space-y-2 bg-slate-950 p-3.5 rounded-2xl border border-slate-800 text-xs">
                  <div className="flex justify-between items-center text-slate-300">
                    <span>{t('utilities.serviceArea')}:</span>
                    <span className="font-bold text-white flex items-center gap-1">
                      {selectedCountryObj.flag} {selectedCountryObj.name}
                      {selectedState ? ` · ${selectedState}` : ''}
                    </span>
                  </div>

                  <div className="flex justify-between items-center text-slate-300">
                    <span>{t('utilities.provider')}:</span>
                    <span className="font-bold text-purple-300">{selectedProvider?.name || 'Not Selected'}</span>
                  </div>

                  <div className="flex justify-between items-center text-slate-300">
                    <span>{t('utilities.service')}:</span>
                    <span className="font-bold text-amber-300">{selectedDesignation || 'Standard'}</span>
                  </div>

                  <div className="flex justify-between items-center text-slate-300">
                    <span>{getUtilityFieldLabel()}:</span>
                    <span className="font-mono font-bold text-white truncate max-w-[140px]">{accountNumber || '—'}</span>
                  </div>

                  {accountValidationResult?.name && (
                    <div className="flex justify-between items-center text-slate-300">
                      <span>{t('utilities.verifiedName')}:</span>
                      <span className="font-bold text-emerald-400 truncate max-w-[140px]">{accountValidationResult.name}</span>
                    </div>
                  )}

                  <div className="flex justify-between items-center text-slate-300">
                    <span>{t('utilities.packageValue')}:</span>
                    <span className="font-bold text-white">
                      {purchaseMode === 'package' 
                        ? (selectedPackage ? `${selectedPackage.name} (${selectedPackage.fiatPrice.toFixed(2)} ${selectedPackage.currency})` : 'Package') 
                        : (getActiveFiatPrice() > 0 ? `${activeFiatSymbol}${getActiveFiatPrice().toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${activeFiatCurrency}` : 'Choose amount')}
                    </span>
                  </div>

                  {hasCurrentFxQuote && (
                    <div className="flex justify-between items-center text-slate-300">
                      <span>{t('utilities.usdEquivalent')}:</span>
                      <span className="font-mono font-bold text-white">${fxQuote!.amountUsd.toFixed(2)} USD</span>
                    </div>
                  )}

                  <div className="flex justify-between items-center text-slate-300 pt-2 border-t border-slate-800">
                    <span>{t('utilities.pinovaReference')}:</span>
                    <span className="font-mono font-bold text-purple-400">1 π = ${piConversionConfig.piRateUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD</span>
                  </div>
                </div>

                {/* Total Pi Display */}
                <div className="p-4 rounded-2xl bg-slate-950 border border-slate-800 space-y-1 text-center">
                  <span className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">Total Pi Cost</span>
                  <div className="text-2xl sm:text-3xl font-black text-amber-400 tracking-tight">
                    {hasCurrentFxQuote ? `${formatPiAmount(calculatedPiAmount)} π` : '—'}
                  </div>
                </div>

                {/* Live FX Quote Status */}
                {(fxQuoteLoading || fxQuoteError) && (
                  <div className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${fxQuoteError ? 'bg-rose-500/20 border-rose-500/40 text-rose-300' : 'bg-sky-500/10 border-sky-500/30 text-sky-200'}`}>
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{fxQuoteLoading ? 'Checking live currency conversion…' : fxQuoteError}</span>
                  </div>
                )}

                {/* Error Banner */}
                {errorMessage && (
                  <div className="p-3 rounded-xl bg-rose-500/20 border border-rose-500/40 text-xs text-rose-300 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{errorMessage}</span>
                  </div>
                )}

                {/* Order Guarantee */}
                <div className="p-3 rounded-xl bg-purple-950/80 border border-purple-800/80 flex items-center gap-2.5 text-[11px] text-purple-200">
                  <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>Protected by Pi Escrow. Instant digital fulfillment upon payment.</span>
                </div>

                {/* PAY WITH PI WALLET BUTTON */}
                <button
                  type="button"
                  onClick={handleExecutePayment}
                  disabled={isProcessingPayment || fxQuoteLoading || !hasCurrentFxQuote || !selectedProvider || selectedProvider.enabled === false || !accountNumber.trim() || !isWithinLimits || getActiveFiatPrice() <= 0}
                  className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-purple-600 via-indigo-600 to-amber-500 hover:opacity-95 disabled:opacity-50 text-white font-extrabold text-xs sm:text-sm shadow-xl shadow-purple-600/30 transition-all flex items-center justify-center gap-2"
                >
                  {selectedProvider?.enabled === false ? (
                    <>
                      <AlertCircle className="w-4 h-4 text-amber-300" />
                      <span>Gateway Onboarding Pending — Direct Vending Paused</span>
                    </>
                  ) : isProcessingPayment ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin text-white" />
                      <span>Processing with Pi Wallet...</span>
                    </>
                  ) : (
                    <>
                      <Lock className="w-4 h-4 text-amber-300" />
                      <span>{getActiveFiatPrice() <= 0 ? 'Enter amount to continue' : !hasCurrentFxQuote ? 'Waiting for verified quote' : `Pay ${formatPiAmount(calculatedPiAmount)} π with Pi Wallet`}</span>
                    </>
                  )}
                </button>

              </div>
            </div>

          </div>
        )}

      </div>
    </div>
  );

  return (
    <>
      {isEmbedded ? (
        contentInner
      ) : (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-6 bg-slate-950/80 backdrop-blur-md overflow-y-auto">
          {contentInner}
        </div>
      )}

      {/* Digital Receipt Modal Overlay on Success */}
      {generatedReceipt && (
        <DigitalReceiptModal
          receipt={generatedReceipt}
          onClose={() => {
            setGeneratedReceipt(null);
            if (!isEmbedded && onClose) {
              onClose();
            }
          }}
          onNewTransaction={() => {
            setGeneratedReceipt(null);
            setAccountNumber('');
            setAccountValidationResult(null);
          }}
        />
      )}
    </>
  );
};

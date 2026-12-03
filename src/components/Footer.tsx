import React from 'react';
import { ShieldCheck, Lock, Globe, Smartphone, Zap, Gift, Download, Heart, Store, ArrowRight } from 'lucide-react';
import { ProductCategory } from '../types';
import { useTranslation } from '../context/LanguageContext';
import { LanguageSelectorDropdown } from './i18n/LanguageSelectorDropdown';

interface FooterProps {
  onSelectCategory: (category: ProductCategory | 'all') => void;
  onOpenLanguageModal?: () => void;
  onOpenVendorApplication?: () => void;
  onOpenSellerStudio?: () => void;
}

export const Footer: React.FC<FooterProps> = ({ onSelectCategory, onOpenLanguageModal, onOpenVendorApplication, onOpenSellerStudio }) => {
  const { t } = useTranslation();

  return (
    <footer className="bg-slate-950 text-slate-400 border-t border-slate-900 pt-10 sm:pt-12 pb-8">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 space-y-10">
        
        {/* Main Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-7 sm:gap-8">
          
          {/* Column 1: Brand Info & Compliance */}
          <div className="space-y-3.5 sm:col-span-2 lg:col-span-1">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-purple-600 to-amber-500 flex items-center justify-center font-bold text-slate-950 text-lg">
                π
              </div>
              <span className="font-black text-lg text-white">{t('common.appName', undefined, 'PiNova Global Hub')}</span>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              {t('common.tagline', undefined, 'Enterprise global ecosystem & multi-vendor marketplace built for the Pi Network.')}
            </p>
            <div className="flex items-center gap-2 text-xs font-semibold text-emerald-400">
              <ShieldCheck className="w-4 h-4" />
              <span>{t('footer.pstpStandard')}</span>
            </div>

            {/* Permanent Transparency & Operational Notice */}
            <div className="pt-2 text-[11px] text-slate-400 leading-relaxed border-t border-slate-900 space-y-1.5">
              <p>
                <strong>{t('footer.transparencyHeading')}</strong> {t('footer.transparencyBody')}
              </p>
              <p>
                <strong>{t('footer.operationalHeading')}</strong> {t('footer.operationalBody')}
              </p>
            </div>

            {/* Language & Region Selection Bar */}
            <div className="pt-2">
              <div className="text-[11px] font-semibold text-slate-400 mb-1.5 flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('footer.languageRegion')}</span>
              </div>
              <div className="flex items-center gap-2">
                <LanguageSelectorDropdown variant="footer" />
                {onOpenLanguageModal && (
                  <button
                    onClick={onOpenLanguageModal}
                    className="px-3 py-2 text-xs font-semibold bg-slate-900 hover:bg-slate-800 border border-slate-800 text-amber-400 rounded-lg transition-colors flex items-center gap-1.5"
                  >
                    <span>{t('footer.allLanguages')}</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Column 2: Categories */}
          <div className="space-y-3">
            <h4 className="font-bold text-xs uppercase text-slate-200 tracking-wider">{t('footer.productCategories')}</h4>
            <ul className="space-y-2 text-xs">
              <li>
                <button onClick={() => onSelectCategory('physical')} className="hover:text-purple-400 transition-colors text-left">
                  {t('footer.physicalProducts')}
                </button>
              </li>
              <li>
                <button onClick={() => onSelectCategory('digital')} className="hover:text-purple-400 transition-colors text-left">
                  {t('footer.digitalDownloads')}
                </button>
              </li>
              <li>
                <button onClick={() => onSelectCategory('airtime')} className="hover:text-purple-400 transition-colors text-left">
                  {t('footer.airtimeData')}
                </button>
              </li>
              <li>
                <button onClick={() => onSelectCategory('utility')} className="hover:text-purple-400 transition-colors text-left">
                  {t('footer.electricityWater')}
                </button>
              </li>
              <li>
                <button onClick={() => onSelectCategory('giftcard')} className="hover:text-purple-400 transition-colors text-left">
                  {t('footer.giftCards')}
                </button>
              </li>
            </ul>
          </div>

          {/* Column 3: Pi Ecosystem Trust */}
          <div className="space-y-3">
            <h4 className="font-bold text-xs uppercase text-slate-200 tracking-wider">{t('footer.piIntegration')}</h4>
            <ul className="space-y-2.5 text-xs">
              <li className="flex items-center gap-1.5 text-slate-300">
                <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>{t('footer.piSdkProtocol')}</span>
              </li>
              <li className="flex items-center gap-1.5 text-slate-300">
                <Globe className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                <span>{t('footer.serverApprovals')}</span>
              </li>
              <li className="flex items-center gap-1.5 text-slate-300">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>{t('footer.blockchainAudit')}</span>
              </li>
            </ul>
          </div>

          {/* Column 4: Merchant / Seller Studio */}
          <div
            id="footer-seller-studio-portal-card"
            role="button"
            tabIndex={0}
            onClick={onOpenSellerStudio || onOpenVendorApplication}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                (onOpenSellerStudio || onOpenVendorApplication)?.();
              }
            }}
            className="space-y-3 p-4 rounded-2xl bg-slate-900/90 hover:bg-slate-850 border border-slate-800 hover:border-purple-500/50 h-fit cursor-pointer transition-all duration-200 group focus:outline-none focus:ring-2 focus:ring-purple-500/60 active:scale-[0.99]"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="w-6 h-6 rounded-lg bg-purple-500/10 text-purple-400 flex items-center justify-center group-hover:scale-110 transition-transform">
                  <Store className="w-3.5 h-3.5" />
                </div>
                <h4 className="font-bold text-xs text-white group-hover:text-purple-300 transition-colors">
                  {t('footer.merchantStudio')}
                </h4>
              </div>
              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-purple-950/80 text-purple-300 border border-purple-800/80">
                Portal
              </span>
            </div>
            
            <p className="text-[11px] text-slate-400 group-hover:text-slate-300 leading-relaxed transition-colors">
              {t('footer.sellerStudioDescription')}
            </p>
            
            <div className="pt-1 flex items-center gap-1.5 text-xs text-purple-400 group-hover:text-purple-300 font-bold transition-colors">
              <span>Seller Studio & Inventory {t('footer.portal')}</span>
              <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition-transform" />
            </div>
          </div>

        </div>

        {/* Bottom Line */}
        <div className="pt-6 border-t border-slate-900 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <p>{t('footer.copyright')}</p>
          <div className="flex items-center gap-4">
            <a href="/privacy-policy.html" className="hover:text-purple-300 transition-colors underline-offset-4 hover:underline">{t('footer.privacy')}</a>
            <a href="/terms-of-service.html" className="hover:text-purple-300 transition-colors underline-offset-4 hover:underline">{t('footer.terms')}</a>
            <a href="/pi-network-api-compliance.html" className="hover:text-purple-300 transition-colors underline-offset-4 hover:underline">{t('footer.apiCompliance')}</a>
          </div>
        </div>

      </div>
    </footer>
  );
};

import React, { useState, useEffect } from 'react';
import { AdmissionApplication, InstitutionProfile } from '../../types/education';
import { educationService } from '../../services/educationService';
import { educationDocumentService } from '../../services/educationDocumentService';
import { useTranslation } from '../../context/LanguageContext';
import {
  GraduationCap,
  Building2,
  FileCheck,
  CheckCircle2,
  Clock,
  Send,
  Upload,
  Sparkles,
  AlertCircle,
  FileText,
  ChevronRight,
  ShieldCheck,
  Award,
  Download
} from 'lucide-react';

interface AdmissionsPipelineProps {
  preselectedInstitution?: InstitutionProfile | null;
  onPayAcceptanceFee?: (application: AdmissionApplication) => void;
}

export const AdmissionsPipeline: React.FC<AdmissionsPipelineProps> = ({
  preselectedInstitution,
  onPayAcceptanceFee
}) => {
  const { t } = useTranslation();
  const [applications, setApplications] = useState<AdmissionApplication[]>([]);
  const [loading, setLoading] = useState(true);
  const [isApplying, setIsApplying] = useState(false);

  // Form State for new application
  const [institutionId, setInstitutionId] = useState(preselectedInstitution?.id || '');
  const [institutionName, setInstitutionName] = useState(preselectedInstitution?.name || '');
  const [programmeId, setProgrammeId] = useState('');
  const [programmeName, setProgrammeName] = useState('');
  const [institutionOptions, setInstitutionOptions] = useState<InstitutionProfile[]>([]);
  const [institutionLoading, setInstitutionLoading] = useState(true);
  const [institutionError, setInstitutionError] = useState<string | null>(null);
  const [programmeOptions, setProgrammeOptions] = useState<import('../../types/education').EducationProgramme[]>([]);
  const [hierarchyLoading, setHierarchyLoading] = useState(false);
  const [programmeError, setProgrammeError] = useState<string | null>(null);
  const [providerUnavailable, setProviderUnavailable] = useState(false);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [documentType, setDocumentType] = useState<import('../../types/education').AdmissionDocument['type']>('other');
  const [documentUploading, setDocumentUploading] = useState(false);
  const [uploaded{t('education.admissions.documents')}, setUploadedDocuments] = useState<import('../../types/education').AdmissionDocument[]>([]);
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [downloadingDocumentId, setDownloadingDocumentId] = useState<string | null>(null);
  const [documentDownloadError, setDocumentDownloadError] = useState<string | null>(null);
  const [documentLoadError, setDocumentLoadError] = useState<string | null>(null);

  const handleDocumentDownload = async (document: import('../../types/education').AdmissionDocument) => {
    setDownloadingDocumentId(document.id);
    setDocumentDownloadError(null);
    try {
      const blob = await educationDocumentService.download(document.id);
      const objectUrl = URL.createObjectURL(blob);
      const anchor = window.document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = document.fileName || 'academic-document';
      anchor.style.display = 'none';
      window.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
    } catch (error: any) {
      setDocumentDownloadError(error?.message || 'Academic document download failed.');
    } finally {
      setDownloadingDocumentId(null);
    }
  };

  const loadDocuments = async () => {
    setDocumentsLoading(true);
    setDocumentLoadError(null);
    try {
      const documents = await educationDocumentService.list();
      setUploadedDocuments(documents);
    } catch (error: any) {
      setDocumentLoadError(error?.message || 'Previously uploaded academic documents could not be loaded.');
    } finally {
      setDocumentsLoading(false);
    }
  };

  useEffect(() => {
    void loadDocuments();
  }, []);

  useEffect(() => {
    loadApplications();
    let cancelled = false;
    setInstitutionLoading(true);
    setInstitutionError(null);
    setProviderUnavailable(false);
    (async () => {
      try {
        const institutions = await educationService.getInstitutions({ tier: 'tertiary', verificationStatus: 'VERIFIED' });
        if (cancelled) return;
        setInstitutionOptions(institutions);
        if (preselectedInstitution?.id) {
          setInstitutionId(preselectedInstitution.id);
          setInstitutionName(preselectedInstitution.name);
        } else if (institutions.length === 1) {
          setInstitutionId(institutions[0].id);
          setInstitutionName(institutions[0].name);
        }
        setProviderUnavailable(institutions.length === 0);
      } catch (error: any) {
        if (cancelled) return;
        setInstitutionOptions([]);
        setProviderUnavailable(true);
        setInstitutionError(error?.message || 'The authoritative institution directory is unavailable.');
      } finally {
        if (!cancelled) setInstitutionLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [preselectedInstitution?.id, preselectedInstitution?.name]);

  useEffect(() => {
    if (!institutionId) {
      setProgrammeOptions([]);
      setProgrammeId('');
      setProgrammeName('');
      return;
    }
    let cancelled = false;
    setHierarchyLoading(true);
    setProgrammeError(null);
    (async () => {
      try {
        const programmes = await educationService.getProgrammes(institutionId);
        if (cancelled) return;
        setProgrammeOptions(programmes);
        setProgrammeId('');
        setProgrammeName('');
      } catch (error: any) {
        if (!cancelled) {
          setProgrammeOptions([]);
          setProgrammeId('');
          setProgrammeName('');
          setProgrammeError(error?.message || 'The authoritative programme directory is unavailable.');
        }
      } finally {
        if (!cancelled) setHierarchyLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [institutionId]);

  const loadApplications = async () => {
    setLoading(true);
    try {
      const list = await educationService.getAdmissions();
      setApplications(list);
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  const handleApplySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!institutionId || !programmeId || !programmeName || !fullName || !email || !dateOfBirth) {
      setStatusMessage('Please select an authoritative institution and programme, then complete all mandatory candidate fields.');
      return;
    }

    setSubmitting(true);
    setStatusMessage(null);

    try {
      const newApp = await educationService.submitAdmission({
        institutionId,
        institutionName,
        programmeId,
        programmeName,
        educationTier: 'tertiary',
        applicantFullName: fullName,
        applicantEmail: email,
        applicantPhone: phone,
        dateOfBirth,
        documents: []
      });

      let documentNotice = '';
      if (documentFile) {
        setDocumentUploading(true);
        try {
          const uploaded = await educationService.uploadAcademicDocument({
            file: documentFile,
            documentType,
            applicationId: newApp.id
          });
          setUploadedDocuments((current) => [uploaded, ...current]);
          documentNotice = ` Academic document uploaded and marked {t('education.admissions.pendingVerification')}.`;
        } catch (documentError: any) {
          documentNotice = ` Application submitted, but document upload failed: ${documentError.message || 'unknown error'}`;
        } finally {
          setDocumentUploading(false);
        }
      }

      setStatusMessage(`Application ${newApp.applicationNumber} submitted successfully.${documentNotice}`);
      setIsApplying(false);
      setFullName('');
      setEmail('');
      setPhone('');
      setDocumentFile(null);
      await loadApplications();
    } catch (err: any) {
      setStatusMessage(err.message || 'Failed to submit admission application.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAcceptOffer = async (appId: string) => {
    try {
      const updated = await educationService.acceptOffer(appId);
      await loadApplications();
    } catch (e: any) {
      alert(e.message || 'Failed to accept offer');
    }
  };

  const statusProgress: Record<string, { label: string; color: string }> = {
    DRAFT: { label: t('education.admissions.draft'), color: 'text-slate-400 bg-slate-800' },
    SUBMITTED: { label: t('education.admissions.submitted'), color: 'text-blue-400 bg-blue-950 border-blue-800' },
    UNDER_REVIEW: { label: t('education.admissions.underReview'), color: 'text-amber-400 bg-amber-950 border-amber-800' },
    ADDITIONAL_INFO_REQUIRED: { label: t('education.admissions.infoRequired'), color: 'text-orange-400 bg-orange-950 border-orange-800' },
    ACCEPTED: { label: t('education.admissions.accepted'), color: 'text-emerald-400 bg-emerald-950 border-emerald-800' },
    OFFER_ISSUED: { label: t('education.admissions.offerIssued'), color: 'text-emerald-300 bg-emerald-900 border-emerald-500 font-bold animate-pulse' },
    OFFER_ACCEPTED: { label: t('education.admissions.offerAccepted'), color: 'text-emerald-400 bg-emerald-950 border-emerald-600' },
    REGISTRATION_COMPLETED: { label: t('education.admissions.enrolled'), color: 'text-teal-400 bg-teal-950 border-teal-800' },
    REJECTED: { label: t('education.admissions.rejected'), color: 'text-rose-400 bg-rose-950 border-rose-800' }
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="bg-gradient-to-r from-slate-900 via-slate-850 to-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-amber-400 uppercase tracking-wider bg-amber-950/60 border border-amber-800/60 px-2.5 py-0.5 rounded-full">
              {t('education.admissions.banner')}
            </span>
            <span className="text-xs text-slate-400">{t('education.admissions.credentials')}</span>
          </div>
          <h3 className="text-xl font-black text-white mt-1.5">{t('education.admissions.title')}</h3>
          <p className="text-xs text-slate-400 mt-0.5">
            {t('education.admissions.description')}
          </p>
        </div>

        <button
          onClick={() => setIsApplying(!isApplying)}
          className="px-5 py-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs transition shadow-lg shadow-amber-500/20 flex items-center gap-2"
        >
          <GraduationCap className="w-4 h-4" />
          <span>{isApplying ? t('education.admissions.viewApplications') : t('education.admissions.submitNew')}</span>
        </button>
      </div>

      {/* New Application Form */}
      {isApplying ? (
        <div className="bg-slate-900 border border-slate-700/80 rounded-2xl p-6 shadow-2xl space-y-6">
          <div className="border-b border-slate-800 pb-4">
            <h4 className="text-base font-bold text-white flex items-center gap-2">
              <GraduationCap className="w-5 h-5 text-amber-400" />
              <span>{t('education.admissions.submitTitle')}</span>
            </h4>
            <p className="text-xs text-slate-400 mt-1">
              {t('education.admissions.formDescription')}
            </p>
          </div>

          <form onSubmit={handleApplySubmit} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              {/* {t('education.admissions.targetInstitution')} */}
              <div>
                <label className="block text-slate-300 font-semibold mb-1">Target Institution</label>
                <select
                  value={institutionId}
                  onChange={(e) => {
                    const selected = institutionOptions.find((institution) => institution.id === e.target.value);
                    setInstitutionId(selected?.id || '');
                    setInstitutionName(selected?.name || '');
                  }}
                  disabled={institutionLoading || !!institutionError || institutionOptions.length === 0}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-amber-500 disabled:opacity-60"
                >
                  <option value="">{institutionLoading ? t('education.admissions.loadingInstitutions') : institutionError ? t('education.admissions.directoryUnavailable') : institutionOptions.length ? t('education.admissions.selectInstitution') : t('education.admissions.noInstitutions')}</option>
                  {institutionOptions.map((institution) => (
                    <option key={institution.id} value={institution.id}>{institution.name}</option>
                  ))}
                </select>
                {institutionError && <p role="alert" className="mt-1 text-[11px] text-rose-400">{institutionError}</p>}
                {!institutionLoading && !institutionError && institutionOptions.length === 0 && (
                  <p className="mt-1 text-[11px] text-slate-400">{t('education.admissions.noInstitutionsProvider')}</p>
                )}
              </div>

              {/* Programme */}
              <div>
                <label className="block text-slate-300 font-semibold mb-1">{t('education.admissions.desiredProgramme')}</label>
                <select
                  value={programmeId}
                  onChange={(e) => {
                    const selected = programmeOptions.find((programme) => programme.id === e.target.value);
                    setProgrammeId(selected?.id || '');
                    setProgrammeName(selected?.name || '');
                  }}
                  disabled={!institutionId || hierarchyLoading || programmeOptions.length === 0}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-amber-500 disabled:opacity-60"
                >
                  <option value="">{hierarchyLoading ? t('education.admissions.loadingProgrammes') : programmeError ? t('education.admissions.programmeUnavailable') : programmeOptions.length ? t('education.admissions.selectProgramme') : institutionId ? t('education.admissions.noProgrammes') : t('education.admissions.selectInstitutionFirst')}</option>
                  {programmeOptions.map((programme) => (
                    <option key={programme.id} value={programme.id}>{programme.name}{programme.code ? ' — ' + programme.code : ''}</option>
                  ))}
                </select>
                {programmeError && <p role="alert" className="mt-1 text-[11px] text-rose-400">{programmeError}</p>}
                {!hierarchyLoading && !programmeError && institutionId && programmeOptions.length === 0 && (
                  <p className="mt-1 text-[11px] text-slate-400">{t('education.admissions.noProgrammesForInstitution')}</p>
                )}
              </div>

              {/* {t('education.admissions.candidate')} Full Name */}
              <div>
                <label className="block text-slate-300 font-semibold mb-1">{t('education.admissions.applicantName')}</label>
                <input
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="e.g., Aliyu Mohammed Bello"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>

              {/* Email */}
              <div>
                <label className="block text-slate-300 font-semibold mb-1">{t('education.admissions.email')}</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="e.g., aliyu.bello@example.com"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>

              {/* Phone */}
              <div>
                <label className="block text-slate-300 font-semibold mb-1">{t('education.admissions.phone')}</label>
                <input
                  type="text"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="e.g., +234 803 123 4567"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>

              {/* {t('education.admissions.dob')} */}
              <div>
                <label className="block text-slate-300 font-semibold mb-1">Date of Birth</label>
                <input
                  type="date"
                  value={dateOfBirth}
                  onChange={(e) => setDateOfBirth(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

            {/* Academic Documents — uploaded only after an authoritative application is created */}
            <div className="bg-slate-950 p-4 rounded-xl border border-slate-700 text-xs space-y-3">
              <div className="flex items-center gap-2">
                <Upload className="w-5 h-5 text-amber-400" />
                <div>
                  <p className="text-slate-200 font-semibold">{t('education.admissions.documents')}</p>
                  <p className="text-[11px] text-slate-500">
                    {t('education.admissions.documentsHelp')}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <select
                  value={documentType}
                  onChange={(e) => setDocumentType(e.target.value as import('../../types/education').AdmissionDocument['type'])}
                  className="w-full bg-slate-900 border border-slate-800 rounded-xl p-3 text-slate-200"
                >
                  <option value="other">{t('education.admissions.otherDocument')}</option>
                  <option value="birth_certificate">{t('education.admissions.birthCertificate')}</option>
                  <option value="passport_photo">{t('education.admissions.passportPhoto')}</option>
                  <option value="previous_transcript">{t('education.admissions.transcript')}</option>
                  <option value="ssce_result">{t('education.admissions.ssce')}</option>
                  <option value="recommendation_letter">{t('education.admissions.recommendation')}</option>
                </select>
                <input
                  type="file"
                  accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                  onChange={(e) => setDocumentFile(e.target.files?.[0] || null)}
                  className="w-full text-slate-300 text-xs"
                />
              </div>
              {documentFile && (
                <p className="text-[11px] text-slate-400">
                  {t('education.admissions.selected')} {documentFile.name} ({Math.ceil(documentFile.size / 1024)} KB). {t('education.admissions.uploadAfterSubmit')}
                </p>
              )}
              {documentDownloadError && (
                <p role="alert" className="text-[11px] text-rose-400">{documentDownloadError}</p>
              )}
              {uploadedDocuments.length > 0 && (
                <div className="space-y-1">
                  {uploadedDocuments.map((doc) => (
                    <div key={doc.id} className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                      <FileCheck className="w-3.5 h-3.5 text-amber-400" />
                      <span className="flex-1">{doc.fileName} — pending verification</span>
                      <button
                        type="button"
                        onClick={() => handleDocumentDownload(doc)}
                        disabled={downloadingDocumentId === doc.id}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-amber-300 hover:bg-slate-800 disabled:opacity-50"
                      >
                        <Download className="w-3 h-3" />
                        {downloadingDocumentId === doc.id ? t('education.admissions.downloading') : t('education.admissions.download')}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-slate-950 border border-slate-800 p-3 rounded-xl text-xs text-slate-400">
              Application submission and any institution fee are provider-controlled. No fee is marked paid until an authoritative admissions/payment integration confirms it.
            </div>

            {statusMessage && (
              <div className="p-3 rounded-xl bg-slate-950 border border-amber-500/40 text-xs text-amber-300">
                {statusMessage}
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setIsApplying(false)}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold"
              >
                {t('education.admissions.cancel')}
              </button>
              <button
                type="submit"
                disabled={submitting || providerUnavailable || !institutionId || !programmeId || !programmeName}
                className="px-6 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black transition shadow-md shadow-amber-500/20 flex items-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{submitting ? (documentUploading ? t('education.admissions.uploading') : t('education.admissions.submitting')) : providerUnavailable ? t('education.admissions.providerUnavailable') : t('education.admissions.submit')}</span>
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Applicant-owned private academic documents */}
      <section className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3" aria-labelledby="uploaded-academic-documents">
        <div className="flex items-center justify-between gap-3">
          <h4 id="uploaded-academic-documents" className="text-sm font-bold text-slate-200 flex items-center gap-2">
            <FileCheck className="w-4 h-4 text-amber-400" /> {t('education.admissions.myDocuments')}
          </h4>
          <span className="text-[11px] text-slate-500">{t('education.admissions.privateStorage')}</span>
        </div>
        {documentDownloadError && <p role="alert" className="text-xs text-rose-400">{documentDownloadError}</p>}
        {documentsLoading ? (
          <p className="text-xs text-slate-500">{t('education.admissions.loadingDocuments')}</p>
        ) : documentLoadError ? (
          <div className="space-y-2">
            <p role="alert" className="text-xs text-rose-400">Could not load your academic documents: {documentLoadError}</p>
            <button type="button" onClick={() => void loadDocuments()} className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-amber-300 hover:bg-slate-800">{t('education.admissions.retryDocuments')}</button>
          </div>
        ) : uploadedDocuments.length === 0 ? (
          <p className="text-xs text-slate-500">{t('education.admissions.noDocuments')}</p>
        ) : (
          <ul className="space-y-2">
            {uploadedDocuments.map((doc) => (
              <li key={doc.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-800 bg-slate-950 p-3 text-xs">
                <FileText className="w-4 h-4 text-amber-400" />
                <span className="min-w-0 flex-1 text-slate-300 break-all">{doc.fileName}</span>
                <span className="text-[10px] text-slate-500">{doc.verificationStatus || 'Pending verification'}</span>
                <button
                  type="button"
                  onClick={() => handleDocumentDownload(doc)}
                  disabled={downloadingDocumentId === doc.id}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-2 text-amber-300 hover:bg-slate-800 disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  {downloadingDocumentId === doc.id ? 'Downloading…' : 'Download'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Applications List */}
      <div className="space-y-4">
        <h4 className="text-sm font-bold text-slate-300 uppercase tracking-wider flex items-center gap-2">
          <FileText className="w-4 h-4 text-amber-400" />
          <span>{t('education.admissions.applications')} ({applications.length})</span>
        </h4>

        {loading ? (
          <div className="space-y-3">
            {[1, 2].map((i) => (
              <div key={i} className="bg-slate-900 border border-slate-800 rounded-2xl p-5 h-32 animate-pulse" />
            ))}
          </div>
        ) : applications.length === 0 ? (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-10 text-center">
            <GraduationCap className="w-10 h-10 text-slate-600 mx-auto mb-2" />
            <p className="text-xs text-slate-400">{t('education.admissions.noApplications')}</p>
          </div>
        ) : (
          <div className="space-y-4">
            {applications.map((app) => {
              const statusCfg = statusProgress[app.status] || {
                label: app.status,
                color: 'text-slate-300 bg-slate-800'
              };
              const hasOffer = app.status === 'OFFER_ISSUED';
              const isAccepted = app.status === 'OFFER_ACCEPTED';

              return (
                <div
                  key={app.id}
                  className="bg-slate-900 border border-slate-800 hover:border-slate-700/80 rounded-2xl p-5 shadow-lg space-y-4 transition"
                >
                  <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2 pb-3 border-b border-slate-800">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs text-amber-400 font-semibold">{app.applicationNumber}</span>
                        <span className={`text-[10px] px-2.5 py-0.5 rounded-full border ${statusCfg.color}`}>
                          {statusCfg.label}
                        </span>
                      </div>
                      <h4 className="text-base font-bold text-white mt-1">{app.programmeName}</h4>
                      <p className="text-xs text-slate-400 flex items-center gap-1 mt-0.5">
                        <Building2 className="w-3 h-3" />
                        <span>{app.institutionName}</span>
                      </p>
                    </div>

                    <div className="text-left sm:text-right text-xs">
                      <span className="text-slate-400 block">Candidate</span>
                      <span className="font-semibold text-white">{app.applicantFullName}</span>
                      <span className="text-[11px] text-slate-400 block">{app.applicantEmail}</span>
                    </div>
                  </div>

                  {/* Documents & Details */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-950 p-3 rounded-xl border border-slate-800/80 text-xs">
                    <div>
                      <span className="text-slate-500 text-[10px] block">{t('education.admissions.submittedOn')}</span>
                      <span className="text-slate-300 font-medium">
                        {new Date(app.submittedAt).toLocaleDateString()}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 text-[10px] block">{t('education.admissions.applicationFee')}</span>
                      {app.applicationFeePaid ? (
                        <span className="text-emerald-400 font-semibold font-mono">
                          {app.applicationFeePi != null ? app.applicationFeePi.toFixed(12) : 'Verified'} π — Paid
                        </span>
                      ) : (
                        <span className="text-slate-400 font-medium">{t('education.admissions.providerControlled')}</span>
                      )}
                    </div>
                    <div>
                      <span className="text-slate-500 text-[10px] block">Documents</span>
                      <span className="text-slate-300 font-medium">{app.documents.length} {t('education.admissions.documentsCount')}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 text-[10px] block">{t('education.admissions.decisionTimeline')}</span>
                      <span className="text-slate-300 font-medium">
                        {hasOffer ? t('education.admissions.offerAvailable') : isAccepted ? t('education.admissions.enrolmentFinal') : t('education.admissions.awaitingDecision')}
                      </span>
                    </div>
                  </div>

                  {/* Offer Details if Issued */}
                  {hasOffer && app.offerDetails && (
                    <div className="bg-emerald-950/40 border border-emerald-500/40 p-4 rounded-xl space-y-3">
                      <div className="flex justify-between items-start">
                        <div>
                          <div className="flex items-center gap-1.5 text-emerald-400 font-bold text-xs">
                            <Sparkles className="w-4 h-4" />
                            <span>{t('education.admissions.provisionalOffer')}</span>
                          </div>
                          <p className="text-xs text-slate-300 mt-1">
                            {app.institutionName} {t('education.admissions.offerReported')} {app.programmeName}.
                          </p>
                        </div>

                        <div className="text-right text-xs">
                          <span className="text-slate-400 block">{t('education.admissions.acceptanceFee')}</span>
                          <span className="font-bold text-amber-400 font-mono">
                            ${app.offerDetails.acceptanceFeeFiat} USD
                          </span>
                        </div>
                      </div>

                      <div className="flex justify-end gap-2 pt-1 border-t border-emerald-900/60">
                        <button
                          onClick={() => handleAcceptOffer(app.id)}
                          className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold rounded-lg transition shadow-md shadow-emerald-600/20 flex items-center gap-1.5"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          <span>{t('education.admissions.acceptOffer')}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {isAccepted && (
                    <div className="bg-slate-950 p-3 rounded-xl border border-emerald-600/30 flex items-center justify-between text-xs text-emerald-300">
                      <span className="flex items-center gap-1.5">
                        <ShieldCheck className="w-4 h-4 text-emerald-400" />
                        <span>{t('education.admissions.confirmed')}</span>
                      </span>
                      <span className="font-mono text-slate-400">{t('education.admissions.statusVerified')}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

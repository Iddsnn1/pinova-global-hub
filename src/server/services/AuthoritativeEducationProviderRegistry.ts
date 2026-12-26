export type AuthoritativeEducationProviderId =
  | 'NUC' | 'NBTE' | 'JAMB_CAPS' | 'TRCN_NG'
  | 'GTEC_GH' | 'CTVET_GH' | 'CUE_KE' | 'KNQA_KE' | 'TVETA_KE' | 'NCHE_UG' | 'TVET_COUNCIL_UG' | 'TCU_TZ' | 'NACTVET_TZ' | 'HEC_RW'
  | 'CHE_ZA' | 'SAQA_ZA' | 'QCTO_ZA' | 'UGC_IN' | 'NAD_DIGILOCKER_IN'
  | 'US_ED_DAPIP' | 'OFS_UK' | 'EQAR_DEQAR';

export type AuthoritativeProviderCapability =
  | 'INSTITUTION_REGISTRY'
  | 'APPROVED_PROGRAMMES'
  | 'ADMISSION_PROCESSING'
  | 'ADMISSION_STATUS'
  | 'QUALIFICATION_RECOGNITION'
  | 'AWARD_VERIFICATION'
  | 'TEACHER_REGISTRATION_VERIFICATION'
  | 'TVET_INSTITUTION_REGISTRY'
  | 'TVET_TRAINER_REGISTRY';

export type AuthoritativeProviderAccessStatus =
  | 'PUBLIC_REGISTER'
  | 'PUBLIC_DATASET'
  | 'PUBLIC_API'
  | 'REGISTRATION_REQUIRED'
  | 'PARTNER_ACCESS_PENDING'
  | 'PARTNER_API_CONFIGURED'
  | 'UNCONFIGURED';

export interface AuthoritativeEducationProviderDescriptor {
  id: AuthoritativeEducationProviderId;
  countryCode: string;
  authorityName: string;
  officialBaseUrl: string;
  capabilities: AuthoritativeProviderCapability[];
  /** Backwards-compatible credential state; never means that an adapter is live. */
  integrationStatus: 'UNCONFIGURED' | 'CONFIGURED';
  accessStatus: AuthoritativeProviderAccessStatus;
  accessMethod: 'PUBLIC_REGISTER' | 'DOWNLOADABLE_DATASET' | 'PUBLIC_API' | 'PARTNER_API' | 'PORTAL_WORKFLOW';
  notes: string;
}

const PROVIDERS: Record<AuthoritativeEducationProviderId, AuthoritativeEducationProviderDescriptor> = {
  NUC: {
    id: 'NUC', countryCode: 'NG', authorityName: 'National Universities Commission',
    officialBaseUrl: 'https://www.nuc.edu.ng/project/accreditation/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official university system and accreditation reports are public. No public developer API contract or PiNova credentials verified; seek a formal data-sharing agreement.'
  },
  NBTE: {
    id: 'NBTE', countryCode: 'NG', authorityName: 'National Board for Technical Education',
    officialBaseUrl: 'https://www.digitalnbte.nbte.gov.ng/Public', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES', 'TVET_INSTITUTION_REGISTRY'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Public TVET institution/programme and document verification routes exist. Automated access must use an approved feed/API, not unapproved scraping.'
  },
  JAMB_CAPS: {
    id: 'JAMB_CAPS', countryCode: 'NG', authorityName: 'Joint Admissions and Matriculation Board — CAPS',
    officialBaseUrl: 'https://jamb.gov.ng/Caps', capabilities: ['ADMISSION_PROCESSING', 'ADMISSION_STATUS', 'INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PARTNER_ACCESS_PENDING', accessMethod: 'PARTNER_API',
    notes: 'This URL is JAMB’s official CAPS overview, not an API endpoint. Candidate-specific status and accept/reject actions require the candidate e-Facility workflow; institutional integrations require formal partner onboarding, consent rules, sandbox credentials and an API specification. Do not automate private portal logins.'
  },
  TRCN_NG: {
    id: 'TRCN_NG', countryCode: 'NG', authorityName: 'Teachers Registration Council of Nigeria',
    officialBaseUrl: 'https://www.trcn.gov.ng/developers/partner-api',
    capabilities: ['TEACHER_REGISTRATION_VERIFICATION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PARTNER_ACCESS_PENDING', accessMethod: 'PARTNER_API',
    notes: 'Official partner API documentation describes authenticated inter-agency verification. Requires approved partner onboarding, scoped credentials and lawful purpose; not a higher-education institution accreditation source.'
  },
  GTEC_GH: {
    id: 'GTEC_GH', countryCode: 'GH', authorityName: 'Ghana Tertiary Education Commission',
    officialBaseUrl: 'https://gtec.edu.gh/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES', 'QUALIFICATION_RECOGNITION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official institution and programme verification guidance is public. No third-party API contract verified; request an authorised data feed.'
  },
  CTVET_GH: {
    id: 'CTVET_GH', countryCode: 'GH', authorityName: 'Commission for Technical and Vocational Education and Training (Ghana)',
    officialBaseUrl: 'https://ctvet.gov.gh/', capabilities: ['TVET_INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official institution and programme accreditation registers are publicly viewable. No public third-party API contract verified; confirm current accreditation and expiry with CTVET.'
  },
  CUE_KE: {
    id: 'CUE_KE', countryCode: 'KE', authorityName: 'Commission for University Education (Kenya)',
    officialBaseUrl: 'https://www.cue.or.ke/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official university register and UEMIS workflows identified. UEMIS institutional access is not a public API; request regulator-approved integration.'
  },
  KNQA_KE: {
    id: 'KNQA_KE', countryCode: 'KE', authorityName: 'Kenya National Qualifications Authority',
    officialBaseUrl: 'https://knqa.go.ke/', capabilities: ['QUALIFICATION_RECOGNITION', 'AWARD_VERIFICATION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PARTNER_ACCESS_PENDING', accessMethod: 'PARTNER_API',
    notes: 'National Qualifications Database includes qualifications and learner achievements; access is subject to subscription, standards and data-protection requirements.'
  },
  TVETA_KE: {
    id: 'TVETA_KE', countryCode: 'KE', authorityName: 'Technical and Vocational Education and Training Authority (Kenya)',
    officialBaseUrl: 'https://tveta.go.ke/accredited-institutions', capabilities: ['TVET_INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES', 'TVET_TRAINER_REGISTRY'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official register exposes institution licensing status, approved courses and professional registers for trainers. No public developer API contract verified; recheck licence expiry and status at source.'
  },
  NCHE_UG: {
    id: 'NCHE_UG', countryCode: 'UG', authorityName: 'National Council for Higher Education (Uganda)',
    officialBaseUrl: 'https://unche.or.ug/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES', 'QUALIFICATION_RECOGNITION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official licensed-institution register and IMIS portal identified. Public can view information; institutional document workflows require registered institution officers.'
  },
  TVET_COUNCIL_UG: {
    id: 'TVET_COUNCIL_UG', countryCode: 'UG', authorityName: 'Uganda TVET Council',
    officialBaseUrl: 'https://tvet.go.ug/tvet-institutions', capabilities: ['TVET_INSTITUTION_REGISTRY'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official public institution register displays registration status. No public machine API contract verified; confirm the current registration status with the Council.'
  },
  TCU_TZ: {
    id: 'TCU_TZ', countryCode: 'TZ', authorityName: 'Tanzania Commission for Universities',
    officialBaseUrl: 'https://www.tcu.go.tz/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES', 'QUALIFICATION_RECOGNITION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official registered-universities and programme information identified. No public developer API contract verified; request authorised machine-readable data.'
  },
  NACTVET_TZ: {
    id: 'NACTVET_TZ', countryCode: 'TZ', authorityName: 'National Council for Technical and Vocational Education and Training (Tanzania)',
    officialBaseUrl: 'https://nactvet.go.tz/registered-institutions', capabilities: ['TVET_INSTITUTION_REGISTRY'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official register lists registered technical, vocational, folk-development and related institutions. No public developer API contract verified.'
  },
  HEC_RW: {
    id: 'HEC_RW', countryCode: 'RW', authorityName: 'Higher Education Council (Rwanda)',
    officialBaseUrl: 'https://www.hec.gov.rw/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES', 'QUALIFICATION_RECOGNITION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official accredited-institution and programme information identified. No public API contract verified.'
  },
  CHE_ZA: {
    id: 'CHE_ZA', countryCode: 'ZA', authorityName: 'Council on Higher Education (South Africa)',
    officialBaseUrl: 'https://www.che.ac.za/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PARTNER_ACCESS_PENDING', accessMethod: 'PARTNER_API',
    notes: 'CHE quality-assurance and HEQCIS information is controlled; data access and any integration require approved institutional/regulator arrangements.'
  },
  SAQA_ZA: {
    id: 'SAQA_ZA', countryCode: 'ZA', authorityName: 'South African Qualifications Authority',
    officialBaseUrl: 'https://www.saqa.org.za/', capabilities: ['QUALIFICATION_RECOGNITION', 'AWARD_VERIFICATION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PARTNER_ACCESS_PENDING', accessMethod: 'PARTNER_API',
    notes: 'NLRD contains qualification and learner achievement records. Individual verification/data access requires authorised channels and a lawful basis; no general public API assumed.'
  },
  QCTO_ZA: {
    id: 'QCTO_ZA', countryCode: 'ZA', authorityName: 'Quality Council for Trades and Occupations (South Africa)',
    officialBaseUrl: 'https://qcto.org.za/databases-of-sdps.html', capabilities: ['TVET_INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official databases list accredited Skills Development Providers and Assessment Centres. The register is embedded and loaded on demand; no public developer API contract verified.'
  },
  UGC_IN: {
    id: 'UGC_IN', countryCode: 'IN', authorityName: 'University Grants Commission (India)',
    officialBaseUrl: 'https://www.ugc.gov.in/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_REGISTER', accessMethod: 'PUBLIC_REGISTER',
    notes: 'Official recognition and regulatory information is published by UGC. Treat recognition as separate from verification of an individual award.'
  },
  NAD_DIGILOCKER_IN: {
    id: 'NAD_DIGILOCKER_IN', countryCode: 'IN', authorityName: 'National Academic Depository / DigiLocker',
    officialBaseUrl: 'https://nad.digilocker.gov.in/', capabilities: ['AWARD_VERIFICATION'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PARTNER_ACCESS_PENDING', accessMethod: 'PARTNER_API',
    notes: 'Academic award repository and verifier workflows are available subject to onboarding and learner consent. Partner credentials are not configured.'
  },
  US_ED_DAPIP: {
    id: 'US_ED_DAPIP', countryCode: 'US', authorityName: 'U.S. Department of Education — DAPIP',
    officialBaseUrl: 'https://ope.ed.gov/dapip/', capabilities: ['INSTITUTION_REGISTRY'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_DATASET', accessMethod: 'DOWNLOADABLE_DATASET',
    notes: 'Official DAPIP downloadable dataset contains information reported by recognised accrediting and state approval agencies; the Department says it is not audited and does not endorse institutions. Preserve dataset retrieval timestamp, accrediting agency, source provenance and this limitation; contact the relevant agency for the most current status.'
  },
  OFS_UK: {
    id: 'OFS_UK', countryCode: 'GB', authorityName: 'Office for Students (England)',
    officialBaseUrl: 'https://www.officeforstudents.org.uk/', capabilities: ['INSTITUTION_REGISTRY'],
    integrationStatus: 'UNCONFIGURED', accessStatus: 'PUBLIC_DATASET', accessMethod: 'DOWNLOADABLE_DATASET',
    notes: 'Official provider register and published provider datasets identified. Scope is England, not all UK nations; individual award checks require the awarding body.'
  },
  EQAR_DEQAR: {
    id: 'EQAR_DEQAR', countryCode: 'EU', authorityName: 'European Quality Assurance Register — DEQAR',
    officialBaseUrl: 'https://www.eqar.eu/qa-results/connect-to-api/', capabilities: ['INSTITUTION_REGISTRY', 'APPROVED_PROGRAMMES'],
     integrationStatus: 'UNCONFIGURED', accessStatus: 'REGISTRATION_REQUIRED', accessMethod: 'PUBLIC_API',
    notes: 'DEQAR documents a REST Web API for institutions, quality-assurance reports, countries and registered QA agencies. Access requires prior registration with EQAR and issued credentials; free access is not anonymous. This is a regional QA source, not a replacement for national legal recognition or learner award verification.'
  }
};

export function getAuthoritativeEducationProvider(
  id: AuthoritativeEducationProviderId
): AuthoritativeEducationProviderDescriptor {
  return PROVIDERS[id];
}

export function listAuthoritativeEducationProviders(): AuthoritativeEducationProviderDescriptor[] {
  return Object.values(PROVIDERS);
}

export function getAuthoritativeEducationProvidersForCountry(
  countryCode: string
): AuthoritativeEducationProviderDescriptor[] {
  const normalized = countryCode.trim().toUpperCase();
  return listAuthoritativeEducationProviders().filter((provider) => provider.countryCode === normalized);
}

export function getAuthoritativeEducationProvidersForCapability(
  capability: AuthoritativeProviderCapability
): AuthoritativeEducationProviderDescriptor[] {
  return listAuthoritativeEducationProviders().filter((provider) => provider.capabilities.includes(capability));
}

/** Backwards-compatible Nigeria-only lookup used by existing verification flows. */
export function getNigeriaAuthoritativeProviderForCapability(
  capability: AuthoritativeProviderCapability
): AuthoritativeEducationProviderDescriptor[] {
  return getAuthoritativeEducationProvidersForCountry('NG').filter((provider) => provider.capabilities.includes(capability));
}

import {
  getAuthoritativeEducationProvider,
  getAuthoritativeEducationProvidersForCountry,
  getAuthoritativeEducationProvidersForCapability,
  getNigeriaAuthoritativeProviderForCapability,
  listAuthoritativeEducationProviders
} from '../src/server/services/AuthoritativeEducationProviderRegistry';

const ok = (value: boolean, name: string) => {
  if (!value) throw new Error('FAILED: ' + name);
  console.log('[PASS] ' + name);
};

const providers = listAuthoritativeEducationProviders();
ok(providers.length >= 16, 'Registry includes Nigeria and multiple international jurisdictions');
ok(providers.some((p) => p.id === 'NUC' && p.countryCode === 'NG'), 'NUC remains registered in Nigeria');
ok(providers.some((p) => p.id === 'NBTE' && p.countryCode === 'NG'), 'NBTE remains registered in Nigeria');
ok(providers.some((p) => p.id === 'JAMB_CAPS' && p.countryCode === 'NG'), 'JAMB CAPS remains registered in Nigeria');
ok(providers.some((p) => p.id === 'TRCN_NG' && p.countryCode === 'NG'), 'TRCN teacher-registration authority is separately registered in Nigeria');
ok(providers.every((p) => p.integrationStatus === 'UNCONFIGURED'), 'No unverified provider credentials are treated as configured');
ok(providers.every((p) => p.officialBaseUrl.startsWith('https://')), 'Every provider points to an HTTPS official source');

const nuc = getAuthoritativeEducationProvider('NUC');
ok(nuc.authorityName === 'National Universities Commission', 'NUC authority is explicit');
ok(nuc.capabilities.includes('INSTITUTION_REGISTRY'), 'NUC is an institution-registry provider');
ok(nuc.capabilities.includes('APPROVED_PROGRAMMES'), 'NUC is an approved-programme provider');
ok(nuc.accessStatus === 'PUBLIC_REGISTER', 'NUC public registry is distinguished from a partner API');
ok(nuc.officialBaseUrl === 'https://www.nuc.edu.ng/project/accreditation/', 'NUC links directly to its official accreditation information');

const dapip = getAuthoritativeEducationProvider('US_ED_DAPIP');
ok(dapip.accessStatus === 'PUBLIC_DATASET' && dapip.accessMethod === 'DOWNLOADABLE_DATASET', 'DAPIP is represented as a public downloadable dataset');
ok(dapip.notes.includes('not audited') && dapip.notes.includes('retrieval timestamp'), 'DAPIP data limitations and source provenance are explicit');

const jamb = getAuthoritativeEducationProvider('JAMB_CAPS');
ok(jamb.accessStatus === 'PARTNER_ACCESS_PENDING', 'JAMB restricted admission integration is explicitly pending authorisation');
ok(jamb.officialBaseUrl === 'https://jamb.gov.ng/Caps', 'JAMB links to its official CAPS overview rather than assuming the candidate portal is an API');
ok(jamb.notes.includes('not an API endpoint') && jamb.notes.includes('Do not automate private portal logins'), 'JAMB candidate workflow and partner API boundaries are explicit');

const eu = getAuthoritativeEducationProvider('EQAR_DEQAR');
ok(eu.accessStatus === 'REGISTRATION_REQUIRED' && eu.accessMethod === 'PUBLIC_API', 'DEQAR API is distinguished as documented but registration-gated');

const nigeria = getAuthoritativeEducationProvidersForCountry('ng');
ok(nigeria.length === 4, 'Country lookup is case-insensitive and returns Nigeria authorities');
const admissionProviders = getNigeriaAuthoritativeProviderForCapability('ADMISSION_PROCESSING');
ok(admissionProviders.length === 1 && admissionProviders[0].id === 'JAMB_CAPS', 'Nigeria admission processing is not ambiguously assigned');
const awardProviders = getAuthoritativeEducationProvidersForCapability('AWARD_VERIFICATION');
ok(awardProviders.some((p) => p.id === 'NAD_DIGILOCKER_IN'), 'Global award-verification providers can be discovered by capability');

const tvetProviders = getAuthoritativeEducationProvidersForCapability('TVET_INSTITUTION_REGISTRY');
ok(tvetProviders.some((p) => p.id === 'NBTE'), 'NBTE is included in the TVET institution registry capability');
for (const id of ['CTVET_GH', 'TVETA_KE', 'TVET_COUNCIL_UG', 'NACTVET_TZ', 'QCTO_ZA']) {
  ok(tvetProviders.some((p) => p.id === id), id + ' is discoverable as an official TVET register');
}
const tvetTrainerProviders = getAuthoritativeEducationProvidersForCapability('TVET_TRAINER_REGISTRY');
ok(tvetTrainerProviders.length === 1 && tvetTrainerProviders[0].id === 'TVETA_KE', 'TVET trainer register is kept distinct from national teacher registration');

const teacherProviders = getAuthoritativeEducationProvidersForCapability('TEACHER_REGISTRATION_VERIFICATION');
ok(teacherProviders.length === 1 && teacherProviders[0].id === 'TRCN_NG', 'Teacher registration verification is distinct from higher-education accreditation');
ok(teacherProviders[0].accessStatus === 'PARTNER_ACCESS_PENDING', 'TRCN is not treated as live without partner credentials');

console.log('Global authoritative education provider registry safety gate: GREEN');

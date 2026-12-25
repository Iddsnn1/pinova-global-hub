# PiNova Global Education Authority Integration Matrix

**Status:** research baseline; no authority credentials or production integrations are configured by this document.  
**Scope:** authoritative institution/provider recognition, programme accreditation, admission status, and learner-award verification.  
**Rule:** a public directory is not an API; an API is not permission to access personal student records.

## Integration model

PiNova must keep four separate verification domains:

1. **Institution recognition** — whether the provider is legally recognised/licensed.
2. **Programme approval** — whether the specific campus, programme, mode and intake are approved, including validity dates.
3. **Admission verification** — whether a named applicant has an admission offer/status; always restricted to the candidate/institution and approved purpose.
4. **Award verification** — whether a certificate/qualification was actually issued and is authentic; require learner consent or another lawful basis.

Each country adapter must declare its authority, jurisdiction, capabilities, official source, access method, access status, data freshness, and evidence URL. Never infer programme accreditation from institution recognition, or infer admission/award validity from either.

## Country and authority research

| Country | Authority / source | Verified route available from public official material | Integration status and next step |
|---|---|---|---|
| Nigeria | NUC — https://enuc.nuc.edu.ng/nus and https://www.nuc.edu.ng/accreditation-tech-report-view/ | Official university system directory and programme accreditation reports. | Public registry/reporting confirmed; no public developer API contract confirmed. Seek NUC data-sharing/API agreement and documented export before automated sync. |
| Nigeria | NBTE — https://www.digitalnbte.nbte.gov.ng/Public | Public register supports institution, programme and official-document checks, including QR/code verification and accreditation expiry status. | Public verification route confirmed. Obtain written partner API/bulk-data specification from NBTE before server-to-server access. NBTE DMS integration claims must be verified against an official partner contract and endpoint specification. |
| Nigeria | JAMB CAPS — https://jamb.gov.ng/Caps | Official admissions processing system; institutional officers and candidates have defined roles in the workflow. | No public third-party API documented in the reviewed material. Request institutional/agency onboarding, scopes, consent rules, test credentials and rate limits. Do not automate candidate portal login or scrape private records. |
| Nigeria | TRCN partner API — https://www.trcn.gov.ng/developers/partner-api | Official authenticated, signed inter-agency REST API with partner onboarding, scoped access and webhook model. | Useful Nigerian reference architecture for how a regulator may onboard agencies; this is teacher registration verification, not a substitute for NUC/NBTE/JAMB data. |
| Ghana | GTEC — https://gtec.edu.gh/ | Official regulator publishes accreditation warnings and directs applicants to verify institutions, learning centres and programmes with the Commission. | Official verification channel confirmed; no public API contract confirmed. Request approved register export/API and formal partner access. |
| Kenya | CUE — https://www.cue.or.ke/ | Official approved-universities/programmes material and online services, including UEMIS and recognition/equation of qualifications. | Public lists and official portals confirmed; no public API contract confirmed. Approach CUE for UEMIS/partner integration and data-sharing terms. |
| Uganda | NCHE — https://unche.or.ug/institutions/ | Official licensed-institutions register includes institution category, accreditation status, campuses and programmes. | Public registry confirmed; no public API contract confirmed. Ask NCHE for machine-readable data feed and verification service. |
| Tanzania | TCU — https://www.tcu.go.tz/services/accreditation/universities-registered-tanzania | Official registered-universities list, institution status and programme links; regulator also evaluates local/foreign awards. | Public register and downloadable material confirmed; no public API contract confirmed. Request an authorised feed/API and award-verification process. |
| Rwanda | HEC — https://www.hec.gov.rw/accredited-institutions | Official accredited-institutions directory; HEC states it handles accreditation, programme approval and foreign qualification equivalence. | Public register confirmed; no public API contract confirmed. Request official data feed and qualification verification workflow. |
| South Africa | CHE / DHET / SAQA — https://www.che.ac.za/, https://www.dhet.gov.za/, https://saqa.org.za/ | Recognition is split across quality councils; SAQA provides qualification/NQF search and VeriSearch/NLRD verification route. | Multiple-authority adapter required. SAQA third-party learner verification requires an exact query; obtain consent and formal verifier access. Do not treat SAQA qualification registration as provider accreditation. |
| India | UGC / NAD-DigiLocker — https://www.ugc.gov.in/ and https://nad.digilocker.gov.in/ | UGC describes NAD as the storehouse of academic awards; NAD supports institution award publishing and verifier checks with student consent. | Strong digital-award integration route. Apply for eligible verifier/partner onboarding and consent-based DigiLocker/NAD access; UGC recognition and NAD award verification remain distinct. |
| United States | U.S. Department of Education OPE DAPIP — https://ope.ed.gov/dapip/ | Official database contains institution/programme information reported by recognised accrediting and state agencies; downloadable data files are offered. The Department itself does not accredit institutions and warns data may not be fully current/audited. | Download/import route confirmed; schedule source refresh and preserve reporting agency + retrieval date. For award checks, integrate the institution or relevant accreditor separately. |
| United Kingdom (England) | Office for Students Register — https://www.officeforstudents.org.uk/ | Official provider register and published provider datasets; UKPRN is a useful stable provider identifier. | Register/dataset route confirmed; no general student-award API confirmed. Import provider data with source dates; award verification requires awarding body/issuer permission. |
| United Kingdom (UK-wide) | HESA — https://www.hesa.ac.uk/ | Higher-education statistical data services. | Treat as statistical/reference data, not a substitute for regulator recognition or individual award verification. Confirm licensing and API availability before use. |

## Technical design for PiNova

### Provider adapter contract

Implement country adapters behind one interface; never embed country-specific assumptions in payment/admission routes.

- `getProviderMetadata()`: authority, country, official URLs, capabilities and access status.
- `searchInstitutions()`: public institution lookup only.
- `getInstitutionStatus()`: recognition/licence status with effective dates and evidence.
- `getProgrammeStatus()`: programme, campus, delivery mode, intake and accreditation validity.
- `verifyAdmission()`: candidate-scoped operation requiring an authorised institution/authority credential and explicit purpose/consent.
- `verifyAward()`: issuer/depository verification with learner consent or documented lawful basis.
- `syncPublicRegistry()`: only approved public/bulk datasets; record source URL, fetched-at, source version and checksum.

All adapter methods must return a common evidence envelope: authority ID, jurisdiction, subject, status, status-as-of, checked-at, source reference, verification method, confidence/limitations, and whether the result is live or cached.

### Access states

Use explicit states rather than a misleading configured boolean:

- `DISCOVERED` — official authority/source identified.
- `PUBLIC_REGISTER` — public registry can be checked; no partner API assumed.
- `DATASET_IMPORT` — official bulk download/feed is licensed and configured.
- `PARTNER_ACCESS_PENDING` — application/agreement submitted, access not granted.
- `PARTNER_API_CONFIGURED` — credentials and contract verified in the relevant environment.
- `LIVE_VERIFIED` — successful authenticated test call with evidence and audit trail.
- `SUSPENDED` — access revoked/expired or source unavailable.

Secrets belong in environment/secret management, never in source code or logs. Keep Preview and Production credentials separate.

### Safe rollout sequence

1. Add country/authority metadata and a source catalogue; no private data or invented institution records.
2. Import only official public datasets where reuse terms permit; preserve provenance and expiry dates.
3. Build consent- and purpose-gated verifier workflows for admissions and awards.
4. Obtain written partner approvals and sandbox credentials for restricted APIs.
5. Verify adapters in Preview using synthetic test identities and official sandbox endpoints.
6. Enable country-by-country only after legal, security, data-protection and operational sign-off.

## Important limitations

- Researching an authority does not grant PiNova permission to access its systems.
- No API endpoint, credential, rate limit, schema, webhook or commercial permission is assumed unless the authority publishes it or confirms it in writing.
- A public register may support a user-assisted check but not automated scraping. Use published downloads or approved APIs only.
- Do not seed fabricated institutions, student records, admissions, invoices or certificates.
- Nigeria's NUC, NBTE and JAMB CAPS serve different purposes and must remain separate adapters.
- Country coverage must expand through verified official authorities, not a single global list that falsely implies universal recognition.

## Official source notes

The links above point to official regulator or government sources. Research reviewed on 25 December 2026. Re-check source availability, legal terms, and current authority responsibilities before implementing each live connector.

/* src/candidate-tracker/enums.ts
 *
 * Opciones fijas del modulo Candidate Tracker, migradas 1:1 desde las listas
 * (data validation) del Excel "Template_HR Candidate Tracker.xlsx" que HR
 * usaba antes de este modulo. Mismo patron que activity_request/enums.ts:
 * un enum de Postgres por campo, en vez de una tabla catalogo aparte.
 *
 * Si HR necesita agregar/quitar una opcion, hace falta una migracion nueva
 * (ALTER TYPE ... ADD VALUE) — no es editable desde la UI. Se eligio asi a
 * proposito: son listas chicas y estables (igual que Interview Type o
 * Employment Type en otros modulos), no catalogos que cambien seguido.
 */

export enum CandidateSourceEnum {
  Indeed = 'Indeed',
  CareerSite = 'Career Site',
  Referral = 'Referral',
  PartnerList = 'Partner List',
  CareerFair = 'Career Fair',
  IllinoisJobLink = 'Illinois JobLink',
  JobFair = 'Job Fair',
  University = 'University',
  LinkedIn = 'LinkedIn',
  ZipRecruiter = 'Zip Recruiter',
  CallEmail = 'Call/Email',
  WalkIn = 'Walk-In',
}

export enum EnglishInterviewResultEnum {
  Passed = 'Passed',
  Failed = 'Failed',
  Pending = 'Pending',
  NotEvaluated = 'Not Evaluated',
}

export enum InterviewTypeEnum {
  HrInterview = 'HR Interview',
  ManagementInterview = 'Management Interview',
  InPersonInterview = 'In-Person Interview',
}

export enum EmploymentTypeEnum {
  FullTime = 'Full-Time',
  PartTime = 'Part-Time',
  Internship = 'Internship',
}

/*
 * LocationEnum y TypeOfStaffEnum (sucursal/ubicacion y categoria funcional
 * del puesto, campos pedidos por Javier (IT) 2026-09-21) vivieron aca como
 * enums fijos de Postgres con valores INVENTADOS -- no habia catalogo
 * confirmado en ese momento. Eliminados en la migracion
 * 1791000000000-ConvertCandidateTrackerLocationAndTypeOfStaffToVarchar
 * (2026-09-22, Javier confirmo que si existen catalogos reales: `locations`
 * en locations_service y `type_of_staffs` en hr_backend). `location` y
 * `typeOfStaff` en CandidateTracker son ahora texto libre (varchar), mismo
 * criterio que `department` -- ver comentarios en
 * candidate-tracker.entity.ts.
 */

/**
 * Seguimiento de intentos de contacto con el candidato -- seccion nueva en
 * el formulario (arriba de Screening), pedida por Javier (IT) 2026-09-21.
 * Reemplaza el registro manual que HR llevaba en observaciones sueltas
 * mientras intentaba comunicarse antes de llegar a Screening/Interview.
 */
export enum ContactAttemptEnum {
  NotYetContacted = 'Not Yet Contacted',
  FirstAttemptNoAnswer = '1st Attempt – No Answer',
  FirstAttemptContacted = '1st Attempt – Contacted',
  SecondAttemptNoAnswer = '2nd Attempt – No Answer',
  SecondAttemptContacted = '2nd Attempt – Contacted',
  AwaitingCandidate = 'Awaiting Candidate',
  CandidateResponded = 'Candidate Responded',
  UnableToContact = 'Unable to Contact',
  FollowUpRequired = 'Follow-Up Required',
  NoFurtherContact = 'No Further Contact',
}

export enum CandidateStatusEnum {
  ToContact = 'To Contact',
  AwaitingSecondInterview = 'Awaiting 2nd Interview',
  PassedBothInterviews = 'Passed Both Interview',
  NextStepsEmailSent = 'Next Steps Email Sent',
  Onboarding = 'Onboarding',
  Training = 'Training',
  AwaitingPaperwork = 'Awaiting Paperwork',

  // Agregados 2026-09-22 (Javier) -- pipeline alternativo/mas granular de
  // entrevistas, coexiste con los valores de arriba, no los reemplaza.
  ForHrInterview = 'For HR Interview',
  PassedHrInterviewPendingDocs = 'Passed HR Interview- Pending Docs',
  ForInPersonInterview = 'For In-Person Interview',
  PassedInPersonInterview = 'Passed In Person Interview',
  FailedInPersonInterview = 'Failed In-Person Interview',
  PendingPaperworkForSos = 'Pending Paperwork for SOS',
  WithdrewApplication = 'Withdrew Application',

  // Movidos desde CandidateResultEnum 2026-09-22 (Javier): Result queda solo
  // con Passed/Failed (resultado de la entrevista) y todo lo que describe
  // en que etapa/desenlace esta el candidato vive en Status. Ver migracion
  // 1790800000000-MoveResultValuesToCandidateTrackerStatus.ts.
  Hired = 'Hired',
  NoResponseFromCandidate = 'No Response',
  NotInterested = 'Not Interested',
  InProcess = 'In Process',
  Pending = 'Pending',
  ReadyForTraining = 'Ready for Training',
  FailTheTraining = 'Fail the Training',
  RejectJobOffer = 'Reject Job Offer',
  Reject = 'Reject',
  NoShow = 'No Show',
  NotOkWithPay = 'Not Ok with Pay',
  FoundAnotherOpportunity = 'Found another opportunity',
  Ready = 'Ready',
  PendingDocs = 'Pending Docs',
  AcceptedOffer = 'Accepted Offer',
  RejectedOffer = 'Rejected Offer',
  RejectedByHr = 'Rejected by HR',
}

/**
 * Resultado de la entrevista. Reducido a Passed/Failed el 2026-09-22
 * (Javier): los otros 17 valores que tenia (Hired, No Response, In Process,
 * Pending, ...) pasaron a CandidateStatusEnum -- ver migracion
 * 1790800000000-MoveResultValuesToCandidateTrackerStatus.ts.
 */
export enum CandidateResultEnum {
  Passed = 'Passed',
  Failed = 'Failed',
}

/**
 * "Candidate Status" (2026-11-27, Javier): reemplaza al antiguo Final Result
 * (CandidateFinalResultEnum, eliminado). Va en una seccion propia al final del
 * formulario y es DISTINTO de `status` (pipeline interno historico). Se guarda
 * en `candidate_trackers.candidateStatus` como varchar, no como enum de
 * Postgres, para poder ajustar la lista sin migraciones de enum.
 */
export enum CandidateOverallStatusEnum {
  ToContact = 'To Contact',
  ContactedAwaitingResponse = 'Contacted – Awaiting Response',
  ForEnglishInterview = 'For English Interview',
  ForHrInterview = 'For HR Interview',
  ForInPersonInterview = 'For In-Person Interview',
  ForManagementInterview = 'For Management Interview',
  PendingEvaluation = 'Pending Evaluation',
  PassedAllRequiredInterviews = 'Passed All Required Interviews',
  ForJobOffer = 'For Job Offer',
  OfferSentAwaitingResponse = 'Offer Sent – Awaiting Response',
  OfferAccepted = 'Offer Accepted',
  NextStepsEmailSent = 'Next Steps Email Sent',
  AwaitingRequiredDocuments = 'Awaiting Required Documents',
  PendingSosPaperwork = 'Pending SOS Paperwork',
  OnboardingInProgress = 'Onboarding in Progress',
  ReadyForTraining = 'Ready for Training',
  TrainingInProgress = 'Training in Progress',
  PassedTraining = 'Passed Training',
  Hired = 'Hired',
  OnHold = 'On Hold',
  Unresponsive = 'Unresponsive',
  NoShow = 'No Show',
  NotQualified = 'Not Qualified',
  FailedEnglishInterview = 'Failed English Interview',
  FailedHrInterview = 'Failed HR Interview',
  FailedInPersonInterview = 'Failed In-Person Interview',
  FailedManagementInterview = 'Failed Management Interview',
  FailedTraining = 'Failed Training',
  NotInterested = 'Not Interested',
  CompensationNotAccepted = 'Compensation Not Accepted',
  AcceptedAnotherOpportunity = 'Accepted Another Opportunity',
  ApplicationWithdrawn = 'Application Withdrawn',
  OfferDeclined = 'Offer Declined',
  RejectedByRecruitmentManagement = 'Rejected by Recruitment/Management',
}

/**
 * Empresa a la que pertenece el candidato (filtro/campo "Company"). Lista
 * fija de dos valores (2026-11-25, Javier): Nova Driving School y
 * V-Outsourcing.
 */
export enum CandidateCompanyEnum {
  NovaDrivingSchool = 'Nova Driving School',
  VOutsourcing = 'V-Outsourcing',
}

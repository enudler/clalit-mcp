import type { Truncation } from "../truncation.js";

/** One medicine nested under a prescription list row (own list only). */
export interface PrescriptionMedicine {
  /** Opaque portal value from data-medicineId. */
  medicineId: string;
  /** Opaque / form name from data-medicineFormName. */
  medicineFormName: string;
  /** Portal start-date string from data-medicineStartDate (trailing ";" stripped). */
  medicineStartDate: string;
  /** Human-readable drug name from colMedicineName (sibling or descendant of data-* panel). */
  medicineName?: string;
}

/** One prescription group from PatientPrescriptionsex.aspx. */
export interface PrescriptionListItem {
  /** Opaque prescription number from data-prescription on nested medicines. */
  prescriptionNo: string;
  /** Display text from colPrescriptionFullNo when present. */
  prescriptionDisplayNo?: string;
  /** Display type / category cell text. */
  prescriptionType?: string;
  /** Prescriber display name as portal text. */
  prescriberName?: string;
  medicines: PrescriptionMedicine[];
}

/**
 * Optional list filters mirroring observed WebForms field names. The list is read up to
 * PRESCRIPTIONS_LIST_MAX_PAGES (40) pages; a cut read reports through `onTruncated`.
 */
export interface ListPrescriptionsOptions {
  /** Inclusive from-date as the portal datepicker expects (often dd/MM/yyyy). */
  fromDate?: string;
  toDate?: string;
  /** Maps to chkIncludeExpiredPrescriptions when true. */
  includeExpired?: boolean;
  /** Called once, after reading, when the list stopped at the page limit and the portal has more pages. */
  onTruncated?: (cut: Truncation) => void;
}

/**
 * IssueDrugsByPatientReceiptId request keys (values only from list row attrs +
 * page sectionId — never invent).
 */
export interface PrescriptionIssueStatusRequest {
  prescriptionNo: string;
  medicationID: string;
  medicationFormName: string;
  medicationStartDate: string;
  sectionId: string;
  /** Observed empty on the portal; pass "" when unknown. */
  currStatusValue?: string;
}

/** Parsed read-only issue/purchase status (statusCode_0 / statusDesc_0). */
export interface PrescriptionIssueStatus {
  statusCode: string;
  statusDesc: string;
}

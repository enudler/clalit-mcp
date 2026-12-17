/** Observed Clalit e-services origin (redacted endpoint map). */
export const PORTAL_ORIGIN = "https://e-services.clalit.co.il";

/** The pharmacy booking application the portal hands over to, and the host its API is on (Q-nomy MyVisit, run for Clalit). */
export const MYVISIT_ORIGIN = "https://clalitmyvisit.clalit.co.il";
export const MYVISIT_API_ORIGIN = "https://central.qnomy.com";

/**
 * The mobile app's "always on" path (CLALIT_B2C): Azure AD B2C for tokens and an Azure APIM JSON
 * gateway for data, both Bearer-only. Reached only by a request that names itself `b2c`; cookieless
 * like the booking hosts (B2C sets its own cookies that have no place in the portal jar). Public
 * constants — like PORTAL_ORIGIN; no secret lives here. client_id and scope confirmed against live
 * 400 bodies (2026-12-17); real credentials never appear in this repo.
 */
export const B2C_ORIGIN = "https://b2cprod-cloud.clalit.co.il";
export const APIM_ORIGIN = "https://apimprod-cloud.clalit.co.il";
export const B2C_TENANT = "clalitb2cprod.onmicrosoft.com";
export const B2C_CLIENT_ID = "1be02d9e-f580-4b4b-9145-87ef2ac21496";
export const B2C_POLICIES = {
  login: "B2C_1A_Clalit_ROPC_Login_PlainText",
  otp: "B2C_1A_Clalit_ROPC_OTP_PlainText",
  otpResend: "B2C_1A_Clalit_ROPC_OTP_Resend_PlainText",
  otpVerify: "B2C_1A_Clalit_ROPC_OTP_Verify_PlainText",
  bio: "B2C_1A_Clalit_ROPC_BIO_PlainText",
  bioRegister: "B2C_1A_Clalit_ROPC_BIO_Register_PlainText",
  bioRegisterOtp: "B2C_1A_Clalit_ROPC_BIO_Register_OTP_PlainText",
} as const;
/**
 * The app sends `client_id` and `scope` both as the bare resource guid (its own `B2C_SCOPE`), confirmed
 * from the decompiled request builders. The BIO flow re-authenticates with the device credential each
 * time (grant_type=password + device fields), so no refresh-token / offline_access scope is needed.
 */
export const b2cScope = (): string => B2C_CLIENT_ID;
export const b2cTokenUrl = (policy: string): string =>
  `${B2C_ORIGIN}/${B2C_TENANT}/${policy}/oauth2/v2.0/token`;

export const B2C_ORIGINS = new Set([B2C_ORIGIN, APIM_ORIGIN]);

/**
 * The pharmacy booking hosts. Only a request that names itself as pharmacy booking reaches them, and they
 * get no cookies and keep none: theirs are set for all of clalit.co.il and would ride along to the portal.
 * The B2C/APIM hosts are cookieless for the same reason, behind the `b2c` request flag instead.
 */
export const COOKIELESS_ORIGINS = new Set([MYVISIT_ORIGIN, MYVISIT_API_ORIGIN, B2C_ORIGIN, APIM_ORIGIN]);

/** Hosts this client may contact. Never widen without evidence. */
export const ALLOWED_ORIGINS = new Set([
  PORTAL_ORIGIN,
  "https://accessibility.clalit.co.il",
]);

/** Auth paths (ASP.NET WebForms). Captcha + SMS OTP; never bypass Imperva. */
export const PATHS = {
  loginFoot: "/onlineweb/general/infootplogin.aspx",
  otpSms: "/OnlineWeb/General/OTPSMSVerification.aspx",
  login: "/OnlineWeb/General/Login.aspx",
  labsList: "/OnlineWeb/Services/Labs/LabsTestList.aspx",
  labDetail: "/OnlineWeb/Services/Labs/LabTestDetails.aspx",
  prescriptionsList: "/OnlineWeb/Services/Medicine/PatientPrescriptionsex.aspx",
  prescriptionIssueStatus: "/onlineweb/api/PatientPrescriptions/IssueDrugsByPatientReceiptId",
  labOrdersList: "/OnlineWeb/Services/LabOrders/LabOrderList.aspx",
  labOrderDetail: "/OnlineWeb/Services/LabOrders/LabOrderDetails.aspx",
  refreshSession: "/OnlineWeb/ServicesForAll/RefreshSession.aspx",
} as const;

/** WebForms field names for labs list date filter + pager. */
export const LABS_LIST_FIELDS = {
  fromDate: "ctl00$ctl00$cphBody$bodyContent$LabsHistory1$datepickerRangeCalendar$txtFromDate",
  toDate: "ctl00$ctl00$cphBody$bodyContent$LabsHistory1$datepickerRangeCalendar$txtToDate",
  /** Apply date range — required; filling from/to alone does not reload the grid. */
  filterSubmit: "ctl00$ctl00$cphBody$bodyContent$LabsHistory1$btnGetTestsAcc$lnkSubButton",
  /** ASP.NET pager control id prefix; page N is `${pagerLinkPrefix}${N}`. */
  pagerLinkPrefix:
    "ctl00$ctl00$cphBody$bodyContent$LabsHistory1$gvTestListInDateRange$PagerLink-",
  grid: "LabsHistory1$gvTestListInDateRange",
} as const;

/** Portal datepicker format on LabsTestList (dots, not slashes). */
export const LABS_DATE_FORMAT_HINT = "dd.MM.yyyy";

/** Safety cap for labs list pager walks. */
export const LABS_LIST_MAX_PAGES = 40;


/** WebForms field names for prescriptions list date/filter + pager. */
export const PRESCRIPTIONS_LIST_FIELDS = {
  fromDate: "ctl00$ctl00$cphBody$bodyContent$dateRange$txtFromDate",
  toDate: "ctl00$ctl00$cphBody$bodyContent$dateRange$txtToDate",
  includeExpired: "ctl00$ctl00$cphBody$bodyContent$chkIncludeExpiredPrescriptions",
  sectionId: "ctl00$ctl00$cphBody$bodyContent$hdnSectionID",
  /** ASP.NET pager control; page N is posted as __EVENTARGUMENT with this __EVENTTARGET. */
  gridPager: "ctl00$ctl00$cphBody$bodyContent$gridPager",
  hiddenPager: "ctl00$ctl00$cphBody$bodyContent$gridPager$hiddenPager",
} as const;

/** Safety cap for prescriptions list pager walks. */
export const PRESCRIPTIONS_LIST_MAX_PAGES = 40;

/** Lab detail opaque query param names (values from list links only). */
export const LAB_DETAIL_PARAMS = ["s", "d", "ls"] as const;

/** Lab-order detail opaque query param name (value from list lnkOrderDetails only). */
export const LAB_ORDER_DETAIL_PARAMS = ["ord"] as const;

/** Default soft idle TTL: 30 minutes. Longer idle → expect re-login. */
export const DEFAULT_IDLE_TTL_MS = 30 * 60_000;

/** Conservative rate: space portal GETs. Do not hammer Imperva-fronted hosts. */
export const MIN_REQUEST_GAP_MS = 750;

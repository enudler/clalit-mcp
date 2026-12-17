# API sources

Evidence from **redacted HAR notes** (path and field **names** only; raw HARs are never committed). Status: partial pass from captured traffic plus later live HTML checks. Prescriptions and lab orders follow the same process.

## Surface

- ASP.NET WebForms (`__VIEWSTATE` / `__EVENTVALIDATION` / `__doPostBack`)
- Mostly `text/html`
- Labs PDF via POST returning `application/octet-stream`
- Prescriptions issue status via JSON POST (read status only)

## Hosts

- `e-services.clalit.co.il` (primary)
- `accessibility.clalit.co.il` (allowlisted; not required for MVP reads)
- `clalitmyvisit.clalit.co.il` and `central.qnomy.com` (reachable by the pharmacy module's requests only; no cookies sent or kept)

## Family members

Observed live, Dec 2026. Every signed-in page carries the family tabs: `#PersonsList li`, the selected one with class `selectedUser`, each with a `.FirstNameTxt` and a `__doPostBack('…FamilySliderControl21$rptPersonList$ctlNN$lnkChild1','')` link. Posting that target to `FamilyHomePage.aspx` answers 302 back to it with the member selected. The selection is **server-side session state**: every later page, API call and the appointments hand-over is for that member until it is changed. Hidden `…$au` is the signed-in person and `…$cu` the selected one; they are equal only on the signed-in person's own tab. Readers still leave both out of their own postbacks, which the portal accepts for any selected member.

## Appointments (Zimunet)

A separate application on the portal origin. Observed live, Dec 2026.

| Step | Method / path |
| --- | --- |
| Hand-over | `GET /OnlineWeb/Services/Tamuz/TamuzTransfer.aspx`, then `GET …/Tamuz/TamuzTransferContentByService.aspx?MethodName=TransferWithAuth` (a form with one `Parameters` field) → `POST /Zimunet/Visits/Login` → 302 `/Zimunet/` |
| Landing | `GET /Zimunet/` — `h2.greeting span` (the member's first name), `#futureVisitsSection li.visit` |
| Family / pediatric slots | `GET /Zimunet/AvailableVisit/Family/Family` — `#queues li[data-doctor-license]`; `availableDays`, `visitId`, `professionType` in the inline `z.init({…})` |
| Another day / month | `GET /Zimunet/AvailableVisit/GetDailyAvailableVisit?id&professionType&day&month&year&isUpdateVisit`, `…/GetMonthlyAvailableVisit?id&professionType&month&year&isUpdateVisit` → JSON |
| Specialist search | `GET /Zimunet/Diary` (the form and its options) → `POST /Zimunet/Diary/SearchDiaries` (`SelectedGroupCode`, `SelectedSpecializationCode`, `SelectedCityName`, `IsSearchDiariesByDistricts`, `SelectedDoctorName`) → JSON with `li.diary` items; `GET /Zimunet/Diary/Paging?pageNumber=N` |
| A specialist's slots | `GET /Zimunet/AvailableVisit/Index/<id>?isUpdateVisit=False` (the result's `a.diaryButton`) |
| Clalit Smile search | `GET /Zimunet/SmileClinic/Index/ClalitSmile` (the landing page's `#ClalitSmileVisitButton`; the form and its `#SelectedSpecializationCode` options) → `POST /Zimunet/SmileClinic/SearchSmileClinicsDiaries` (`SelectedSpecializationCode`, `SelectedCityName`, `IsShowClinicsFromAreaCity`) → JSON with `li.diary` items; `GET /Zimunet/SmileClinic/Paging?pageNumber=N` |
| A Smile clinic's slots | `GET /Zimunet/AvailableVisit/Smile/<id>` (the result's `a.diaryButton`); `professionType` is `ClalitSmile`, and the day and month calls are the ones above |
| Book, specialist | `GET /Zimunet/AvailableVisit/Create/<slot>?selectedZoharVisitType=…` (the slot's `a.createVisitButton`) |
| Book, Smile | `GET /Zimunet/AvailableVisit/Create/<slot>` (the slot's `a.createVisitButton`, no query) |
| Book, family | `GET /Zimunet/AvailableVisit/ShowSelectOmryVisitType?availableQueueId&currentVisitId` (a dialog) → `GET /Zimunet/AvailableVisit/CreateFamily/<id>?selectedVisitType=RegularVisit` or `PhoneCallVisit_…` |
| Cancel | `GET /Zimunet/Visit/ShowCancelVisit/<id>` (a dialog with `#visitSummary`) → `GET /Zimunet/Visit/Cancel/<id>` |

- Calls are the application's own ajax: `X-Requested-With: XMLHttpRequest`, a `_=<ms>` cache-buster, and a JSON answer `{ errorType, data, message }` with `errorType` 0 success, 1 information, 2 authorization, 3 application error.
- Visit and slot ids are minted per listing: listing another day makes the earlier day's slot ids answer "temporary fault". A booking therefore lists the day and follows the slot's link in the same run.
- Observed live, Dec 2026: `CreateFamily` answers `{ errorType: 0, data: { isRedirect: true, redirectUrl: "/Zimunet/Visit/Created" } }` and the visit is listed at once without opening that page; `Cancel` answers `{ errorType: 0, data: { isRedirect: false, redirectTo: "/Zimunet/Visits/Index/<id>" } }` and the visit is gone from the list at once. A Smile `Create` answers the same as `CreateFamily` (observed for a hygienist and for a dentist's checkup, each then cancelled); a specialist's `Create` is not yet observed. The visits list names the doctor differently from the slots list (title and surname first), and a phone visit has no clinic.

- Clalit Smile, observed live, Dec 2026. The service options are per member: "בדיקת רופא" (91), "סתימה" (97) and, for some members only, "שיננית" (92). A search row is a clinic, not a doctor: name, address, distance, phone and the next free date in `div.clinicDetails`, with no `.diaryClinic` wrapper; 7 rows a page, nearest to the searched city first. A slot row names the provider, and its `data-family-doctor-profession` the service. The search answers `errorType` 3 with a message when the member already holds a visit of that kind, and for "סתימה" (booked by phone only). `IsShowClinicsFromAreaCity` is 1 for the city's area, the form's default; 0 (the whole country) is not used here. The landing page's other buttons (nurse, blood test, flu vaccine, complementary medicine, aesthetics) are not followed.

## Pharmacy visits (MyVisit)

Observed live, Dec 2026. The appointments landing page's `#PharmacyVisitButton` is a plain link to `/Zimunet/Pharmacy`, which answers 302 to `https://clalitmyvisit.clalit.co.il/ClalitMyVisit/#!/home/provider/<organization>?organizationGuid&token&s`: Q-nomy's MyVisit, an AngularJS application run for Clalit. Its API is `https://central.qnomy.com/CentralAPI`; every call is a GET with `Application-Name` and `Application-API-Key` (both in the application's `bundles/plugins` script, with `ClalitOrganizationId`) and, after sign-in, `Authorization: JWT <token>`. Answers are `{ Success, Results, ErrorMessage, ErrorNumber, Messages }`.

| Step | Path / notes |
| --- | --- |
| Sign-in | `/DelegateLogin?organizationGuid&token&s&useCookie=false` → the token, as a bare JSON string |
| Pharmacies | `/LocationSearch?organizationId&serviceTypeId=0&isFavorite=false&searchPhrase&currentPage&resultsInPage=100&orderBy=Distance&src=clalit` → `LocationId`, `LocationName`, `Address1`, `City` (524 without a phrase; the phrase matches a name or a city) |
| A pharmacy's service | `/LocationGetServices?locationId&serviceTypeId=0` → one `serviceId` ("בית מרקחת"), `HasCalendarService` |
| Days | `/SearchAvailableDates?serviceId&startDate=yyyy-MM-dd&maxResults=31` → `calendarDate` (`yyyy-MM-ddT00:00:00`), `calendarId` |
| Times | `/SearchAvailableSlots?ServiceId&CalendarId&dayPart=0` → `Time`, minutes after midnight |
| Upcoming visits | `/VisitGetFuture` → `VisitId`, `ReferenceDate` (`yyyy-MM-ddTHH:mm:00`), `LocationName`, `ServiceName`, `CurrentEntityStatus`; `CancellationAllowed` is false here whatever the visit |
| One visit | `/VisitGet?visitId&url=/VisitGet&position` → the same fields, with the real `CancellationAllowed` |
| Book | `/AppointmentSet?ServiceId&appointmentDate&appointmentTime&position` (the day's `calendarDate`, the slot's `Time`) → the visit, with `VisitId`; listed at once |
| Cancel | `/AppointmentCancel?visitId&url=/AppointmentCancel&position` → the visit with `CurrentEntityStatus` 15 ("Canceled"); gone from the list at once |

- `position` is `{"lat","lng","accuracy"}` as JSON; the application sends a fixed default when the browser shares no location. `AppointmentSet` and `AppointmentCancel` answer 404 without it.
- A booked time leaves the free times of its day, and the portal's own appointments list (`/Zimunet/`) does not show pharmacy visits.
- The hand-over is for the family member the appointments application opened for: `/UserGetInfo` names a different `username` for a linked child than for the signed-in person, and the same one across hand-overs.
- The application answers 429, or with a `captchakey` header, when it wants a CAPTCHA. This client stops there.
- Both hosts set Imperva cookies for all of `clalit.co.il`. Sent on to the portal they break the next hand-over (`/Zimunet/Pharmacy` stops answering 302), so the transport neither keeps cookies from these hosts nor sends them any.
- Not followed: the questionnaire calls (`PrepareVisit`; every pharmacy had `DynamicFormsEnabled` false), check-in, postponing, and medicine orders (`MedicineToDoor.aspx`, a different application).

## Labs

| Operation | Method / path |
| --- | --- |
| List | `GET /OnlineWeb/Services/Labs/LabsTestList.aspx` |
| Date fields | `ctl00$ctl00$cphBody$bodyContent$LabsHistory1$datepickerRangeCalendar$txtFromDate` / `$txtToDate` |
| Grid | `LabsHistory1$gvTestListInDateRange` (pager/sort via `__doPostBack`) |
| Detail | `GET /OnlineWeb/Services/Labs/LabTestDetails.aspx` query `s`, `d`, `ls` |
| Document | `POST` same detail page with `__EVENTTARGET` (left-menu download control) → `application/octet-stream` PDF |
| Compare links (param names) | `labId`, `labName`, `t` |

## Prescriptions (מרשמים)

| Operation | Method / path |
| --- | --- |
| List | `GET /OnlineWeb/Services/Medicine/PatientPrescriptionsex.aspx` |
| Date / filter fields | `dateRange$txtFromDate` / `$txtToDate`, `chkIncludeExpiredPrescriptions`, `hdnSectionID` |
| Repeaters | `rptPatientPrescriptions$ctlNN` → nested `rptMedicine$ctlNN` |
| Row `data-*` | `data-prescription`, `data-medicineId`, `data-medicineFormName`, `data-medicineStartDate` |
| Issue status (read) | `POST /onlineweb/api/PatientPrescriptions/IssueDrugsByPatientReceiptId` |
| Issue request keys | `prescriptionNo`, `medicationID`, `medicationFormName`, `medicationStartDate`, `sectionId`, `currStatusValue` |
| Issue response keys | `statusCode_0`, `statusDesc_0` (JSON-encoded string wrapper) |
| Print / PDF | `PatientPrescriptionsExPrint.aspx` — **not fetched** |

## Lab orders (הפניות לבדיקות מעבדה)

| Operation | Method / path |
| --- | --- |
| List | `GET /OnlineWeb/Services/LabOrders/LabOrderList.aspx` |
| Grid | `gvLabOrdersList` (`lnkOrderDetails`, `dcLabSectionList`, date/referer/valid fields) |
| Empty marker | `NoLabOrdersFound` (may appear alongside rows) |
| Detail | `GET /OnlineWeb/Services/LabOrders/LabOrderDetails.aspx?ord=` |
| Detail items | `gvLabOrdersItem` (`dcLabSection`, `dcTestName`) |
| Print / PDF | UI only — **not fetched** |

## Auth

Interactive user + CAPTCHA + SMS OTP. No JSON auth API observed.

| Step | Path / notes |
| --- | --- |
| Login + CAPTCHA | `POST /onlineweb/general/infootplogin.aspx` — fields include `tbUserId`, `tbCaptchaLogin`, BotDetect captcha id |
| SMS OTP | `GET/POST /OnlineWeb/General/OTPSMSVerification.aspx` — field `txtClientOTP` |
| Login redirect | `GET /OnlineWeb/General/Login.aspx` (302 observed) |

## Session

- `GET /OnlineWeb/ServicesForAll/RefreshSession.aspx` (observed in traffic; small HTML)
- TTL **unmeasured**

## Portal terms (nav hint)

Observed link path: `/he/info/services/Documents/clalit_on_line_terms_2025.pdf`

## Not observed / still blocked (do not invent)

- `MedicalReferrals.aspx` flow (nav link only)
- Prescription / lab-order PDF bytes
- Stable OpenAPI schemas beyond IssueDrugs key names
- Silent renewal proof
- Session TTL measurement
- Owner-id bootstrap field name
- Cross-account enumerability tests

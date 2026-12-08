// Public descriptions only: preserve the existing field and index identities.
export const sourceDateSemantics =
  "The legacy meeting_dates field is source-specific: gathered Socrata spending uses payment issue field chk_eft_iss_dt; purchase-order uses award_date, not a Council approval date; vote uses meeting_date. Contract catalog rows have no projected date; their literal source date fields, including anomalies, remain in extracted text and captures without guessed corrections. Meeting dates are not approval dates. Other document dates are observed meeting/event associations, not proof of approval, execution or expenditure.";
export const dateProjectionDescription =
  "Legacy source-specific date projection as YYYYMMDD integers, not necessarily Council meeting dates. Spending: chk_eft_iss_dt; purchase-order: award_date; vote: meeting_date; contract: no projected date. See the tool description and exact source capture.";
export const dateFilterDescription =
  "Inclusive bound on source-specific projected dates (YYYY-MM-DD), not uniformly Council meeting dates; see tool description for each gathered source family's date field.";

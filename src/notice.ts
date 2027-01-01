// Who Ledgerform is for. It applies the UK capital gains matching rules for individuals (HMRC Cryptoassets Manual
// CRYPTO22200 onwards). Companies match differently: same day, then acquisitions in the nine days before a disposal,
// then the pool (HMRC CRYPTO41350). Ledgerform applies only the rules for individuals (CRYPTO22200).

/** Shown first on screen and in every report. */
export const INDIVIDUALS_NOTICE = "UK CGT rules for INDIVIDUALS only (same-day, 30-day, Section 104). "
  + "Companies match differently: same day, then acquisitions in the nine days before a disposal, then the pool (HMRC CRYPTO41350). Ledgerform applies only the rules for individuals (CRYPTO22200).";

/** The short form carried in every Xero journal description, right after its reference (so it is never cut off). */
export const NARRATION_RULES = "UK individual CGT rules";

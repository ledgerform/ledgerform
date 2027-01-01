// The options of the Xero tracking category (pure): one per wallet label the user configured (and each order escrow's
// label), CUSTODIAL for manual entries (coins held off chain, e.g. on an exchange), and any other option a journal uses,
// so a journal never names an option that was not created.
export function trackingOptions(labels: string[], journals: { lines: { option: string }[] }[]): string[] {
  const out = new Set<string>(["CUSTODIAL", ...labels.filter(Boolean)]);
  for (const j of journals) for (const l of j.lines) if (l.option) out.add(l.option);
  return [...out].sort();
}

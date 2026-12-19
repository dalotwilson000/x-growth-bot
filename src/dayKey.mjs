// Resolve the "content day" in the configured account timezone (default America/Los_Angeles).
// Using the local day keeps research/content/publish files aligned with the operator's day
// instead of rolling over at 00:00 UTC.
export function dayKey(date = new Date(), timeZone = process.env.TIMEZONE || 'America/Los_Angeles') {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
}

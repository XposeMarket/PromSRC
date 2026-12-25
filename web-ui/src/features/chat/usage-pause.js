// Keep the readable notice even offline. Only a real gateway pause can supply actions.
export function usagePauseHtml(text, session, mobile = false) {
  if (!session || !/^Usage limit reached\. [^\n]+\n\nType `continue` to resume\.$/.test(text)) return '';
  import('./usage-pause-card.js').catch(() => {});
  return `<prom-usage-pause data-session="${encodeURIComponent(session)}" ${mobile ? 'mobile' : ''}>${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</prom-usage-pause>`;
}

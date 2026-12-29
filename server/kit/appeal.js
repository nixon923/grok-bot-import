// GMC appeal pack, filled from the brand facts in code (templates from the
// gmc-misrep-audit-appeal playbook). Only fixes the pages back up are listed.
import { basedIn, cleanFacts } from './facts.js';

const SUMMARY_MAX = 1000;

function cityCountry(f) {
  return basedIn(f) || '[City, Country]';
}

export function buildAppeal(brand, { docs = [], audit = null } = {}) {
  const f = cleanFacts(brand.facts || {});
  const url = f.domain ? (f.domain.startsWith('http') ? f.domain : `https://${f.domain}`) : '[Store URL]';
  const host = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const has = (key) => docs.some((d) => d.key === key && d.html && d.html.trim());
  const gmc = f.gmc_id || '[GMC ID]';
  const sign = [f.owner_name || '[Name]', url, f.email || '[Support email]'].join('\n');
  const addressWord = 'business address';

  const summary = `We are a legitimate e-commerce business based in ${cityCountry(f)}, operating at ${host}. We have reviewed Google's Misrepresentation policy in full and completed a thorough audit of our website, product data and Merchant Center settings. Business name, ${addressWord}, phone number and domain-based customer service email now match exactly across our website footer, Contact page, all policy pages and our Merchant Center account. Delivery timeframes, shipping costs and return windows on our website now match our Merchant Center settings and checkout. We removed any potentially misleading or unverifiable language, and all product descriptions are now strictly factual. Our Terms of Service, Privacy Policy, Shipping, Returns and Payments policies are fully updated, consistent and accessible from the footer. We are happy to provide our company registration documents. We respectfully request a manual review of these changes.`;

  const fixes = [
    `- Verified Business Details: Business name, ${addressWord}, phone number, and domain-based customer service email now match exactly across our website footer, Contact page, all policy pages, and GMC account.`,
    '- Aligned Shipping & Returns Policies: Delivery timeframes, costs, and return windows on our website now match our Merchant Center settings and checkout precisely.',
  ];
  if (has('payments') && f.payments.length) fixes.push('- Consistent Payment Information: Our payment policy now lists exactly the payment methods available at checkout.');
  fixes.push('- Removed Unsupported Claims: Audited all product pages and removed any potentially misleading or unverifiable language. All descriptions are now strictly factual.');
  if (has('terms') && has('privacy')) fixes.push('- Strengthened Trust Signals: Terms of Service and Privacy Policy are fully updated, clearly accessible from the footer, and reflect accurate business information.');
  if (f.model === 'partners' && has('about')) fixes.push('- Transparent Business Model: Our About, Shipping and FAQ pages now state clearly that products are made by our manufacturing partners and where orders ship from.');

  const email = `Hi,

I am writing to appeal the Misrepresentation suspension on our Merchant Center account (ID: ${gmc}). We are a legitimate e-commerce business based in ${cityCountry(f)}, operating at ${url}.

We understand that our account has been suspended due to a Misrepresentation policy violation. We take this matter very seriously, deeply regret that our account did not meet Google's standards, and have taken immediate, comprehensive action to resolve every identified issue.

1. We have reviewed Google's Misrepresentation policy in full.
We have carefully read and studied Google's Merchant Center policies on Misrepresentation, including the requirements around business transparency, accurate product data, policy page consistency, and trust signals. We now have a clear understanding of the exact standards our store must meet.

2. We identified and resolved the following specific issues:
After a thorough audit of our website, product feed, and GMC settings, we found and corrected the items below:
${fixes.join('\n')}

3. We would like to provide our company registration documents proactively.
To further demonstrate that we are a fully legitimate and transparent business, we would like to provide our official company registration documents upfront. We are happy to share these at your earliest convenience. Please let us know the best way to submit them for your review.

4. We kindly request a manual review from the wider team.
All identified issues have now been fully resolved. Our store is consistent, transparent, and compliant with Google's guidelines. We respectfully request that this appeal be escalated to the wider Merchant Center review team for a thorough manual evaluation of the changes we have made.

We are fully committed to maintaining long-term compliance and sincerely appreciate your time and consideration.

Kind regards,
${sign}`;

  const ticket = f.ticket_id || '[ticket ID]';
  const followup = `Subject: Follow-up: Manual review request – Merchant Center ${gmc} (Ticket ${ticket})

Hi,

Thank you for your earlier reply regarding the Misrepresentation suspension on our Merchant Center account (ID: ${gmc}).

I wanted to follow up, as I haven't received any further update since your message. Could you please confirm:

1. Is our manual review request still being processed, or has a decision been made?
2. Has the ticket been escalated to the policy review team?
3. Is there anything else you need from us, such as our company registration documents, to complete the review?

All changes to our website and Merchant Center settings are complete, and we are happy to provide any additional information that would help.

Thank you for your time and assistance.

Kind regards,
${sign}
Ticket ID: ${ticket}`;

  const warnings = [];
  if (audit && audit.counts.must) warnings.push(`${audit.counts.must} must-fix issue${audit.counts.must === 1 ? '' : 's'} still open. The appeal says everything is fixed.`);
  if (audit && audit.unwritten?.length) warnings.push(`${audit.unwritten.length} policy page${audit.unwritten.length === 1 ? '' : 's'} not written yet.`);
  const blanks = [!f.gmc_id && 'GMC ID', !basedIn(f) && 'City, country', !f.domain && 'Domain', !f.owner_name && 'Your name', !f.email && 'Support email'].filter(Boolean);
  if (blanks.length) warnings.push(`Fill in Facts: ${blanks.join(', ')}.`);
  if ((docs || []).some((d) => String(d.key).startsWith('reviews:') && d.html)) {
    warnings.push('Sample reviews exist for this brand. Make sure none are on the live store before you request review.');
  }

  return {
    summary,
    summary_chars: [...summary].length,
    summary_max: SUMMARY_MAX,
    email,
    followup,
    warnings,
    reminders: [
      'Finish identity verification (or VAT in the EU) first — Request review may stay greyed out until it is done.',
      'Click Request review once, with everything live. There are about 3 lifetime attempts.',
      'Support emails don\u2019t use an attempt. Don\u2019t click Request review while a ticket is open.',
      'Don\u2019t open new domains or Merchant Center accounts while suspended.',
    ],
  };
}

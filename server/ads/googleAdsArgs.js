// Shared helpers for Google Ads Composio tool arguments and error copy.
// login_customer_id is the Google Ads manager (MCC) ID, sent as the
// login-customer-id header equivalent when a client account is not opened directly.

export function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

// Merge a tool-args object with an ads_accounts (or tracking config) row.
// Only adds login_customer_id when a manager ID is actually set, so direct
// accounts like Adler House keep the same payload as before.
export function adsToolArgs(args = {}, account = {}) {
  const out = { ...(args || {}) };
  if (out.customer_id != null && out.customer_id !== '') {
    const id = digits(out.customer_id);
    if (id) out.customer_id = id;
  } else {
    const fromAccount = digits(account.customer_id || account.ads_customer_id);
    if (fromAccount) out.customer_id = fromAccount;
  }
  const login = digits(out.login_customer_id || account.login_customer_id);
  if (login) out.login_customer_id = login;
  else delete out.login_customer_id;
  return out;
}

export function explainGoogleAdsError(error, { customerId, operation } = {}) {
  const raw = String(error?.message || error || '');
  const id = digits(customerId);
  const acct = id ? ` ${id}` : '';
  let message = raw;
  if (
    /login-customer-id|login_customer_id/i.test(raw)
    || (/USER_PERMISSION_DENIED/i.test(raw) && /manager/i.test(raw))
  ) {
    message = `This Ads account${acct} can't be opened with the current Google login. Click Detect accounts on this store's tab so we use the right login (and save a manager ID if Google needs one). Then click Run check again.`;
  } else if (/USER_PERMISSION_DENIED|PERMISSION_DENIED/i.test(raw)) {
    if (operation === 'mutate_conversion_action') {
      message = `The Google login for this store can read the account but cannot create a conversion action — give that user Standard or Admin access in Google Ads, or reconnect Composio with an admin login.`;
    } else {
      message = `The Google login connected to this store can't open Ads account${acct}. In Google Ads, give that Google user access to the account, or pick the right Ads ID with Detect accounts.`;
    }
  } else if (/UNAUTHENTICATED/i.test(raw)) {
    message = 'Google Ads login failed. Reconnect the Google Ads account in Composio.';
  } else if (/INVALID_ARGUMENT/i.test(raw)) {
    message = 'Google Ads rejected the request. The conversion action may not exist yet. Create it, then run the check again.';
  } else if (/\b401\b|Unauthorized/i.test(raw) && /composio/i.test(raw)) {
    message = 'The app could not log in to Composio. This is on our side — try again in a few minutes.';
  }
  return { message, raw };
}

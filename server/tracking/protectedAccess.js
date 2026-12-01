// Read-only probe: does this store's Shopify app actually return protected
// customer fields (email, phone, address, click-path), or does Shopify redact them?
// Custom apps get protected customer data automatically — there is no
// "protected_customer_data" access scope to look up.

const REDACT_RE = /not approved|redact|ACCESS_DENIED|PERMISSION_DENIED|protected customer|requires merchant approval/i;

export const PROTECTED_ACCESS_QUERY = `query ProtectedCustomerAccessProbe {
  currentAppInstallation {
    accessScopes { handle }
  }
  orders(first: 5, sortKey: PROCESSED_AT, reverse: true) {
    nodes {
      id
      sourceName
      email
      phone
      customer {
        email
        phone
        firstName
        lastName
      }
      billingAddress { address1 zip city }
      customerJourneySummary {
        lastVisit { landingPage }
        firstVisit { landingPage }
      }
    }
  }
}`;

export const PROTECTED_ACCESS_QUERY_NO_CUSTOMER = `query ProtectedCustomerAccessProbeNoCustomer {
  currentAppInstallation {
    accessScopes { handle }
  }
  orders(first: 5, sortKey: PROCESSED_AT, reverse: true) {
    nodes {
      id
      sourceName
      email
      phone
      billingAddress { address1 zip city }
      customerJourneySummary {
        lastVisit { landingPage }
        firstVisit { landingPage }
      }
    }
  }
}`;

export function parseGrantedScopes(data, fallback = '') {
  const handles = (data?.currentAppInstallation?.accessScopes || [])
    .map((s) => String(s?.handle || s || '').trim())
    .filter(Boolean);
  if (handles.length) return handles;
  return String(fallback || '').split(/[,\s]+/).filter(Boolean);
}

export function hasScope(granted, scope) {
  const set = new Set(granted);
  if (set.has(scope)) return true;
  if (scope.startsWith('read_') && set.has(`write_${scope.slice(5)}`)) return true;
  return false;
}

function pathText(error) {
  const path = Array.isArray(error?.path) ? error.path.join('.') : '';
  return `${error?.message || ''} ${path}`;
}

function isRedactionError(error) {
  return REDACT_RE.test(pathText(error));
}

function anyNonEmpty(...values) {
  return values.some((v) => v != null && String(v).trim() !== '');
}

export function analyzeProtectedAccess({ data, errors = [] }, { fallbackScopes = '' } = {}) {
  const list = Array.isArray(errors) ? errors : [];
  const granted = parseGrantedScopes(data, fallbackScopes);
  const nodes = data?.orders?.nodes || [];
  const redacted = list.filter(isRedactionError);
  const redactedText = redacted.map((e) => String(e.message || '')).join(' ');

  const emailVisible = nodes.some((n) => anyNonEmpty(n?.email, n?.customer?.email));
  const phoneVisible = nodes.some((n) => anyNonEmpty(n?.phone, n?.customer?.phone));
  const nameVisible = nodes.some((n) => anyNonEmpty(n?.customer?.firstName, n?.customer?.lastName));
  const addressVisible = nodes.some((n) => anyNonEmpty(n?.billingAddress?.address1, n?.billingAddress?.zip, n?.billingAddress?.city));
  const journeyReturned = nodes.some((n) => n?.customerJourneySummary != null);

  const emailRedacted = redacted.some((e) => /\bemail\b/i.test(pathText(e)));
  const phoneRedacted = redacted.some((e) => /\bphone\b/i.test(pathText(e)));
  const addressRedacted = redacted.some((e) => /billingAddress|address1|zip|address/i.test(pathText(e)));
  const journeyRedacted = redacted.some((e) => /customerJourneySummary/i.test(pathText(e)));
  const needsReadCustomers = /read_customers/i.test(redactedText);

  // Access is granted when Shopify did not redact the fields we asked for.
  // Null values without a redaction error just mean that order has no customer details.
  const queryWorked = Boolean(data?.orders) || Boolean(data?.currentAppInstallation);
  const accessOk = queryWorked && redacted.length === 0;

  return {
    access_ok: accessOk,
    query_worked: queryWorked,
    granted,
    has_read_orders: hasScope(granted, 'read_orders'),
    has_read_customers: hasScope(granted, 'read_customers'),
    needs_read_customers: needsReadCustomers,
    orders_sampled: nodes.length,
    email_visible: emailVisible,
    phone_visible: phoneVisible,
    name_visible: nameVisible,
    address_visible: addressVisible,
    journey_returned: journeyReturned,
    email_redacted: emailRedacted,
    phone_redacted: phoneRedacted,
    address_redacted: addressRedacted,
    journey_redacted: journeyRedacted,
    redaction_count: redacted.length,
  };
}

export function describeProtectedAccess(analysis) {
  if (!analysis?.query_worked) {
    return {
      state: 'warn',
      detail: 'Could not check customer data access on Shopify. Click Run check again.',
    };
  }
  if (analysis.access_ok) {
    const seen = [
      analysis.email_visible && 'email',
      analysis.phone_visible && 'phone',
      analysis.address_visible && 'address',
      analysis.journey_returned && 'click path',
    ].filter(Boolean);
    const seenBit = seen.length
      ? `Available: ${seen.join(', ')}.`
      : 'Shopify did not block customer fields (no recent order had details to show).';
    return {
      state: 'ok',
      detail: `Customer data is available for this store. ${seenBit}`,
    };
  }
  if (analysis.needs_read_customers && !analysis.has_read_customers) {
    return {
      state: 'warn',
      detail: 'The app is missing the read_customers permission. In the Shopify Dev Dashboard open this app, go to Versions, click Create a version, add the read_customers scope, click Release, then open the app in this store’s Shopify admin and approve the update.',
    };
  }
  return {
    state: 'warn',
    detail: 'Shopify is hiding some customer fields from this app. Custom apps usually have this automatically — send a screenshot of Run check if it stays amber.',
  };
}

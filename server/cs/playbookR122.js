// R122: a replacement is not free and not a standard option (only lost, damaged, wrong or missing),
// and an exchange is one of the three return options. Exact replacements of the shipped text, like
// playbookR119.js: a rule someone already rewrote does not contain the old text and is left alone.
export const PLAYBOOK_R122 = [
  [
    'Say sorry and ask what they would like: a free replacement or a refund. Once they answer, the supplier reships or refunds (Section 6).',
    'Say sorry and ask what they would like: a replacement or a refund. Once they answer, the supplier reships or refunds (Section 6).',
  ],
  [
    '3. **Exchange** — fastest path is return + place new order for correct size/item.',
    '3. **Exchange** — the fastest way is to return the item and place a new order in the new size. Otherwise they send it back and we ship the new size once the return has arrived, never before.',
  ],
  [
    '- **Never provide prepaid return labels.**',
    '- **Never provide prepaid return labels.**\n- **The three options, in this order:** 1. keep it with money back, 2. exchange, 3. return for a refund. Give all three whenever you give options for a size, fit, style or change-of-mind request.\n- **A replacement is not free and not one of these options.** It is only for what the supplier covers: lost parcel, damaged or faulty, wrong item, wrong size sent, missing item (Section 6). Never write "free replacement" or "at no cost".',
  ],
  [
    '- First reply: ask for the photo and what they would like, a free replacement or money back. They never send the item back.\n- With a photo: offer a free replacement, or keep it with the **30% partial refund** (**50%** only if they push back).',
    '- First reply: ask for the photo and what they would like, a replacement or money back. They never send the item back.\n- With a photo: offer a replacement, or keep it with the **30% partial refund** (**50%** only if they push back).',
  ],
  [
    "Could you send a photo of the items received (including the size label) so we can understand the issue? If you'd prefer not to return, we'd be happy to offer a 30% partial refund as a goodwill gesture — most customers choose this for convenience. However, if you'd still like to return, send to: [Store Name] Returns, 998-329 Howe St, Vancouver, BC, V6C 3N2, Canada. Refund processed within 3–5 business days of receipt (shipping fees non-refundable).",
    "Could you send a photo of the items received (including the size label) so we can understand the issue? You have three options:\n> 1. Keep it and get a 30% partial refund — most customers choose this for convenience.\n> 2. Exchange it. The fastest way is to return it and place a new order in the size you need. Or send it back and we'll ship the new size once your return arrives.\n> 3. Return it for a refund, processed within 3–5 business days of receipt (shipping fees non-refundable).\n>\n> For 2 and 3, send it to: [Store Name] Returns, 998-329 Howe St, Vancouver, BC, V6C 3N2, Canada. Return shipping is paid by you.",
  ],
  [
    "and place a new order for the correct size/product. This ensures fastest receipt. Alternatively, send it back and we'll ship the replacement once received.",
    "and place a new order for the correct size/product. This ensures fastest receipt. Alternatively, send it back and we'll ship the new size once your return has arrived.",
  ],
];

// The saved reply "Exchange (return & reorder)", changed only where it still has the shipped text.
export const EXCHANGE_MACRO_R122 = [
  'The fastest way to exchange is to return the item to {{return_address}} and place a new order for the size or colour you need. Once the return arrives we can sort out the rest. Return shipping is paid by the customer. Details: {{refund_policy_url}}.',
  'The fastest way to exchange is to return the item to {{return_address}} and place a new order in the size you need. We refund the first order once the return arrives. If you would rather wait, send it back and we\'ll ship the new size once your return has arrived. Return shipping is paid by you. Details: {{refund_policy_url}}.',
];

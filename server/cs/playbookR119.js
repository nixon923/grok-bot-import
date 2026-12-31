// R119: supplier policy and order lookup, as exact replacements of the shipped playbook text.
// A rule someone already rewrote does not contain the old text, so it is left alone.
export const PLAYBOOK_R119 = [
  [
    "- **No order number (and email lookup misses):** Ask warmly for the order number.",
    "- **Finding the order:** Check the order number, then their email, then their full name. Only when none of them finds it, ask warmly for the order number."
  ],
  [
    "- **Stuck >21 days with no scan / lost parcel:** Reassure customer, flag `[ESCALATE: LOST PARCEL]`, and include a **Supplier WhatsApp Draft** (Section 6).",
    "- **Stuck >21 days with no scan / lost parcel:** Say sorry and ask what they would like: a free replacement or a refund. Once they answer, the supplier reships or refunds (Section 6)."
  ],
  [
    "- Offer **30% partial refund** (or **50%** if clearly defective/wrong item) to keep it, or escalate to Manager for replacement.\n- Flag `[ESCALATE: DAMAGED/WRONG ITEM]` and attach a **Supplier WhatsApp Draft** so the manager can claim reimbursement from the supplier.",
    "- First reply: ask for the photo and what they would like, a free replacement or money back. They never send the item back.\n- With a photo: offer a free replacement, or keep it with the **30% partial refund** (**50%** only if they push back).\n- The supplier covers these in full. Message them after the customer has answered (Section 6)."
  ],
  [
    "When a ticket requires pinging a China/1688 supplier (urgent cancel before ship, wrong/damaged item claim, or parcel stuck >21 days), append a short copy-pasteable block below the email draft:",
    "English only. Reply to the customer first, see what they want, then message the supplier. (An urgent cancel or address fix before dispatch goes straight away.)\n\n- **The supplier pays** (free reshipment or refund, straight away): damaged, wrong item, wrong size sent, missing item, lost parcel.\n- **The supplier does not pay**: the customer's own wrong address, size or style choice. They only refund the product once it is back in China at the customer's cost. We do not ask customers to do that: offer keep-it money instead, and we absorb it.\n\nThe desk writes the message itself. If you write one, keep this shape:"
  ]
];

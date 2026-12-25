# Support desk v6: the calm desk

One screen per ticket. The case on the left, the reply on the right, and Send always visible.

## The inbox

- **Each row has two lines.** First: what they want, plus how long they've waited (amber when late). Second: their last words. There are no names, no product photos and no store colour dots. The store name only shows, in grey, when you're looking at all stores.
- **At most one label per row**, and only when it changes what you do:
  - **Chargeback risk / Chargeback filed / Not their order / Legal** (red)
  - **Manager** (red outline)
  - **Refund** (amber: the reply moves money)
  - **Ready** (green: safe to send as written)
  - **Writing** (grey)
- **Three lanes**: All · Ready · Needs you.
  - **Ready** has "Send all", with a confirm step. The server re-checks every ticket.
  - **Needs you** shows rows labelled risk, manager or refund.
- The category chips became one **"All types"** menu. The view menu (To do, Manager, Snoozed, Scheduled, Done, Spam) and the store menu stay.

## The ticket

**Left: the case**

- **Chargeback risk.** A three-step meter (Low, Medium, High, or Filed) with the reasons, for example: "Threatened a chargeback Dec 16, calmer since · In transit 27 days".
- **Next step.** The desk's one-line instruction, shown when it isn't routine (for example "In transit 52 days: ask supplier").
- **What happened.** A short dated timeline: Ordered, Shipped, Wants to return it, Threatened a chargeback, We offered 50% back, Chose to return it, Sent it back by UPS · 1Z… It's built in code from the thread and Shopify. **No AI call, no cost.**
- **The order.** Photo, number, total, status, tracking link, return window. "Details" opens:
  - the full order and tracking
  - the refund buttons (30% / 50% / full, each asks first)
  - the supplier message
  - their order history
- **The conversation.** The latest two messages. Older ones and forwarded junk fold away.

**Right: the work**

- **How to handle.** Three tips for this kind of customer. The card folds to one line, and the choice is remembered. The cases:
  - chargeback filed
  - not their order
  - legal threat
  - threatening a chargeback
  - they said no to our offer
  - angry
  - they're on board (confirm and close)
  - late and not shipped
  - says it never arrived
  - waited too long (wrote twice with no answer)
  - damaged or wrong item
  - return or exchange
- **The reply.** Always editable. There is no Edit/Preview switch.
  - "Change it…" rewrites it.
  - The one-tap chips include "More sorry" when they're upset.
- **Before you send.** Only the manual steps still open. Automatic steps tick themselves and stay hidden.
- **Send bar.** Send ⌘↵, Done, Snooze, ⋯ (send later, refund or cancel, ask a manager, new draft, move, assign, Gmail, spam).
  - It never scrolls away.
  - On phones it's pinned to the bottom of the screen.

## Fixes

- **Emails that showed HTML or CSS.** Forwarded Shopify emails ("Order #… confirmed", shipping updates) and some mail apps sent CSS rules, `<https://…>` tracking links hundreds of characters long, `[image: Shop]` tags and invisible padding. All of it is now cleaned (`server/cs/cleanText.js`):
  - in the desk, the inbox previews, the writer's prompt, the Claude worker tasks and the MCP ticket view
  - when mail comes in, HTML hiding in a plain-text part is converted
  - the original text stays in the database
  - "Original" on a message still shows the email as they sent it, in a sandboxed frame
- **Dark mode "Confirm & send" was black on black.** Two dark-theme colour variables referenced themselves, which made the button transparent. Fixed. Send is now blue in both themes, and Confirm & send is amber with dark text.
- **"I didn't file a chargeback"** no longer counts as a threat.
- **"I'd like to return it for a full refund"** after an offer reads as "Chose to return it", not as saying no to the offer.
- A **full refund** caps the chargeback risk at low.

## Writing (prompt v6)

The writer and the Claude worker now get the chargeback risk and the how-to-handle tips (`chargeback_risk`, `how_to_handle`). The style rules gained objection handling:

- "Full refund, not a partial": a full refund comes with a return; the keep-it offer stays open.
- "Return postage is too expensive" / "send a label": we don't send prepaid labels; the keep-it offer saves the trip.
- "It's been weeks": give the latest scan and the next update time.
- "Scam" / "I'll report you" / a chargeback threat: stay calm, show the facts, fix the real problem fast. Never threaten back.
- "Looks different from the photos": ask for one photo, then the options.
- Angry: one sincere, specific sorry, agree with the feeling, facts, one next step with a time, no excuses.
- Already agreed: confirm what happens next. Don't re-offer options.

## Files

- `server/cs/cleanText.js`: HTML/CSS/link cleanup
- `server/cs/approach.js`: story, chargeback risk, guide, mood
- `server/cs/desk.js`: `rowMark`
- `server/cs/deskRoutes.js`: `story`, `risk`, `guide` and `mood` in the ticket
- `src/cs/desk.css`: v6 layout
- `src/cs/TicketView.jsx`, `src/cs/SupportPage.jsx`, `src/cs/Thread.jsx`
- `test/r114-cs-v6.test.js`

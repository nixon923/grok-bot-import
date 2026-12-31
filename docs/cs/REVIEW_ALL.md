# Support → Review all

Check and send a lot of replies in a few minutes, up to 500 a day.

Open **Review all** at the top of the inbox. One folder per store. Open a store and every email is one line:

| Tick | The issue | Our answer | |
| --- | --- | --- | --- |
| ✓ | Broken zip, wants a refund | Offered 30% back or return | flag, open |
| ✓ | Where is my order | Sent tracking link | |

- **Blue tick:** goes out. **Send** at the bottom of the store asks once, then sends that store. When nothing is left to decide there, the next store opens.
- **Empty circle:** nobody checked it yet, or the checker had a doubt. The circle at the bottom ticks or unticks all.
- **Flag:** too difficult, or something has to change. It is set aside for a person: no bulk send, Autopilot or chat sends it. It sits on top of the store in the inbox with the same flag. Sending it there, or a second tap, takes the flag off.
- **Open (or tap the line):** the message and the reply. Edit it, or say what to change. **Good, next** ticks it and opens the next one that needs a look.

Riskiest first (red dot), then what needs a person, then what can go. Flagged ones are last: a person already has them.

A line in amber or red says why it is not a normal send:

| It says | What to do |
| --- | --- |
| You decide: A or B | Open it and tap the answer. The reply is rewritten to match |
| They wrote again, needs a new reply | Open it, "Write a new reply" |
| Claude: … | The checker's doubt. Open it, fix or tick it |
| 30% is $16.50, the reply says $18.00 | The amount in the email is wrong. Fix it |
| Do it in Shopify first, Answer the chargeback in Shopify | By hand, from the inbox |

**Supplier messages** at the bottom: every WhatsApp message waiting, with Copy all. They stay three days after the customer was answered.

Keys: `j` `k` or arrows move, `Enter` opens, `x` ticks, `f` flags, `Esc` closes.

## Where the short lines come from

`server/cs/brief.js`, code only, no AI and no cost. The issue is read from the customer's words and the answer from the reply itself, never from the plan or the category: a reply that does something else than planned shows it. Money, a replacement and discount codes are always named. When no rule fits, the line is the first useful sentence of the email itself.

## Safety

- **Code alone never ticks** money, a free replacement, a chargeback risk, a customer on watch or a plain-template reply. Claude, Grok or a person has to.
- **A wrong amount is never ticked**, even when the checker called it fine.
- **The server checks each reply again before it sends.** It is skipped if the text changed since you looked, they wrote again (from any of their emails), a fact is wrong, it was flagged, or it is a by-hand case. You get the reason for each one.
- **A double click never sends.** The second button wakes up after half a second.
- **VAs** can't send money offers, and can't take off a flag someone else put on.
- **Nothing here refunds, cancels or edits an order.** `CS_MCP_SEND` does not apply: this is a click in the desk.
- Each send is logged as `board_sent`, each edit as `board_edit`, each flag as `escalated_manager`.

It works with no AI at all. With the manager check (`MANAGER_CHECK.md`) most lines arrive already ticked.

## Files

- `server/cs/brief.js`: the two short lines
- `server/cs/board.js`, `boardRoutes.js`: order, ticks, flag, send, edit, answer
- `src/cs/ReviewBoard.jsx`, `board.css`: the page
- `test/r116-cs-bulk-review.test.js`, `test/r120-cs-review.test.js`, `test/r121-cs-review-lines.test.js`

# Support → Review all

Check and send 20 to 50 replies at once. You read answers, not emails.

Open **Review all** at the top of the inbox. Replies that do the same thing sit in one pile: Money back, Replacement, Returns, Parcel news, Ask for more, Cancel or change, Other answers. Each person is one line in three parts:

| What they said | What we answer | What happens |
| --- | --- | --- |
| Their own key sentences | Our own sentences. Every promise is always there; `+2` counts the friendly lines left out | Amount, Supplier message, and a round tick |

A blue tick means it goes out. **Send** at the bottom asks once ("Send 14 emails? $54.00 back to customers"), then sends them all.

| Section | What it is | Ticked? |
| --- | --- | --- |
| **Your call** | A question only you can answer, with buttons. One tap saves your answer and rewrites the reply to match. | After you read the new reply |
| **The piles** | Can go. | Yes when Claude, Grok, you or the code rules checked it. Otherwise it waits for you |
| **No reply needed** | A pitch, a notice, a thank-you. Closed without an email. | Yes when the manager check said so |
| **Needs a new reply** | They wrote again, or a fact is wrong. Rewrite one, or Rewrite all. | No |
| **By hand** | A chargeback, BBB, "not my order", a Shopify step first. Open takes you to the inbox. | Can't |
| **Supplier** | Every WhatsApp message waiting, with Copy all. It stays three days after the customer was answered. | |

Tap a line to read the whole conversation and edit the reply right there. **Good, next** ticks it and opens the next one that still needs a look. **Open in inbox** is for the hard ones.

## Why it is as safe as reading one by one

- **No AI summary.** `server/cs/gist.js` picks whole sentences by rule. A sentence with an amount, a percentage, a refund, a replacement, a code, a deadline or "we will…" is never left out and never cut.
- **The amount shown is the one in the email.** If the email says 30% and the amount beside it is not 30%, a red line says so and it is not ticked, even when Claude called it fine.
- **Code alone never ticks** money, a free replacement, a chargeback risk, a customer on watch or a plain-template reply.
- **The server checks each reply again before it sends.** It is skipped if the text changed since you looked, they wrote again (from any of their emails), a fact is wrong, or it is a by-hand case. You get the reason for each one.
- **A double click never sends.** The second button wakes up after half a second.
- **VAs** can't send money offers. A sample of their sends stops for a manager, as in the inbox.
- **Nothing here refunds, cancels or edits an order.** `CS_MCP_SEND` does not apply: this is a click in the desk.
- Each send is logged as `board_sent`, each edit as `board_edit`.

It works with no AI at all. With the manager check (`MANAGER_CHECK.md`) most lines arrive already ticked.

## Files

- `server/cs/gist.js`: the sentences and the piles
- `server/cs/board.js`, `boardRoutes.js`: lines, ticks, send, edit, answer
- `src/cs/ReviewBoard.jsx`, `board.css`: the page
- `test/r116-cs-bulk-review.test.js`, `test/r120-cs-review.test.js`

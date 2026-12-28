# Support → Review all

Check and send 20 to 50 support replies at once, in the desk, with no chat needed.

Open **Support → Review all**. Every open email is one row, oldest waiting first, in three groups:

| Group | What it means | Ticked? |
| --- | --- | --- |
| **Needs you** | Each row says the one thing to do: answer a question, fix a mistake, or read a reply nobody checked yet. | No. You tick it when it's right. |
| **Good to go** | Checked by Claude or Grok (the v7 QA pass), by the code rules, or by you. | Yes. Untick any you want to hold back. |
| **Do in the Inbox** | Chargebacks, "not my order", a cancel or address change that needs Shopify first, or still being written. | Can't be ticked. |

Tap a row to see the whole story:

- what they said (the full conversation is one tap away, with photos)
- their order (paid, items, shipped, tracking, return window)
- what the code decided
- any warning: money offered, chargeback risk, customer trust

Then:

- **Looks good · next**: ticks it and opens the next one. **Hold back · next** leaves it unticked.
- **Edit**: change the words yourself. The code fact check runs on your text. If you add an amount, a code or a date that isn't on the order, it can't be sent until you fix it. A clean edit is ticked and marked "Checked by you".
- **Change it for me**: Shorter, Warmer, More sorry or Simpler, or type what to change. The AI rewrites it (Vertex, or Claude if that's the drafting source). Read the new version, then tick it.
- **Question for you**: tap A or B, or type your own answer. Tick **Remember this for next time** to save it as a playbook rule (managers only).
- **Write a new reply**: when they wrote again after the reply was drafted.
- **No reply needed**: closes it without sending.

**Send N replies** at the bottom asks once ("Email 14 customers now? 3 of them offer money back."), then sends. You get back "12 sent, 2 not sent" with the reason for each. The ones not sent stay in the list.

## It works with or without AI

- **No AI review:** a reply is "Good to go" when the code alone calls it safe:
  - no money offered
  - no risk, chargeback or manager flag
  - the facts match the order
  - the writer did not fall back to a template
  - the customer is not on trust watch

  Everything else waits in "Needs you" for a person to read.
- **With Claude or Grok (v7 QA):** the scheduled QA pass (`cs_qa_batch` → `cs_qa_submit`, see `CS_V7.md`) fills in the one-line summary per row, moves OK replies to "Good to go" and puts its questions on the rows as A/B buttons. Nothing is sent by the QA pass.

## Safety

- **The server checks every reply again before it sends.** A reply is skipped if:
  - it changed since you looked (draft version and text fingerprint)
  - the customer wrote again
  - the facts check fails
  - it is a chargeback, "not their order" or a Shopify-first step
- **VAs** (Working as… a VA) can't send replies that offer money, or tickets waiting for a manager. As in the Inbox, a sample of a VA's sends stops for a manager spot check.
- **Nothing here refunds, cancels or edits an order.** When a customer accepts an offer, the refund is still a click in the Inbox.
- **This is a desk click, so `CS_MCP_SEND` does not apply.** That setting only controls sending from chat.
- **Logged.** Each send is logged as `board_sent`, each edit as `board_edit`.

## Files

- `server/cs/board.js`: cards, groups, the no-AI rule, send, edit, answer
- `server/cs/boardRoutes.js`: `GET /api/cs/board`, `GET /api/cs/board/:id`, `POST /api/cs/board/send`, `POST /api/cs/board/:id/edit`, `POST /api/cs/board/:id/answer`
- `src/cs/ReviewBoard.jsx`, `src/cs/board.css`: the screen
- `test/r116-cs-bulk-review.test.js`

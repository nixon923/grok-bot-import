# The manager check (Claude or Grok, very low usage)

A customer service manager who reads every drafted reply before you do. It runs on your Claude or Grok plan through the MOAR Desk connector, in **two calls**, and never sends anything.

| Step | Call | What happens |
| --- | --- | --- |
| 1 | `cs_qa_batch` | One plain text with every reply nobody has checked yet |
| 2 | `cs_qa_submit` | One answer with exceptions only |
| 3 | You | Open **Review all**. Fine ones are ticked. Its questions are buttons |

## Why it is cheap

- Code goes first. Amounts, codes, order numbers, store names and spelling are checked for free, and the text only says what code found.
- Greetings, sign-offs, quoted mail, repeats and the playbook are left out. A short email costs about 150 tokens to read (measured on the sample data), a long one with a long reply perhaps 300 to 400, plus about 350 once for the rules. The old format was about 700 an email plus the whole playbook.
- "Fine" costs a few characters (`"41v3"`). A fix is a find and replace, not the whole email.
- A checked reply never comes back unless its text changes. Nothing new: the answer is "Nothing to check."

## What it sees for each reply

Store and pile, the order, **what we earned on it** (paid, our cost from the supplier invoice, what is left, what is left after this offer), the plan the code decided, chargeback risk and customer trust when they matter, what code found, the last four messages, the reply. Above that: the rules, each store's offer steps, and your last six decisions so it doesn't ask twice.

"What is left" is before ads and fees. When the order has no invoice line yet, that part is missing rather than guessed.

## What it answers

| Field | Meaning | On the Review page |
| --- | --- | --- |
| `ok: ["41v3"]` | Fine | Ticked, "Checked by Claude" |
| `fix: [{id, find, replace, why}]` | Small edit. Code checks it again; an edit that adds money or facts is refused and the old reply stays | Ticked with the new text |
| `ask: [{id, question}]` | You decide: "2nd refund this year. A) 30% B) return only" | "You decide: …", with buttons when opened |
| `hold: [{id, why}]` | Wrong, and it can't fix it | Not ticked, with the reason |
| `no_reply: ["50v1"]` | Pitch, notice, thank-you | Ticked to close, no email |

The number after `v` is the version of the reply. If it changed meanwhile, the verdict is refused.

## Set it up

Add this as a scheduled task in Claude or Grok, 10 to 15 minutes after the one that writes the replies, or paste it at the end of that task. When Claude writes the replies, let Grok check them, or the other way round: a second reader catches more.

> Use the MOAR Desk connector. Call cs_qa_batch. If it says there is nothing to check, stop. Otherwise read every reply as the customer service manager, following the rules at the top, and call cs_qa_submit once with all your answers (agent: "claude"). If the batch says there are more, repeat. Never send anything. Finish with one line: how many fine, fixed, questions, held.

For Grok, write `agent: "grok"`.

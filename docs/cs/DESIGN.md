# Support help desk: design guide

Read this before changing anything in `src/cs/`. It describes the desk as built in R119 to R121. If you change a rule here, change this file in the same commit.

**The test for every change:** could someone who has never used a help desk clear ten emails on a phone without asking a question? If a change makes that harder, don't ship it.

## 1. Principles

1. **One email, one decision.** Read, check the reply, press Send. Everything else waits at the side.
2. **Say it once.** A fact has one home (table below). Don't repeat it in a row, a header and a card.
3. **Show a control only when it can be used.** No refund button for someone who can't refund. No supplier message before there is something to ask.
4. **Colour means something.** Grey is the default. Colour marks an action or a warning, never decoration or a store.
5. **Quiet by default, clear when it matters.** No charts, badges, tips or AI summaries. When something is wrong, say it in one short line.
6. **Every clear is undoable.** Done, snooze, spam and send leave with a small animation and an Undo. Money is the exception: it asks first.

| Fact | Its one home |
| --- | --- |
| Which store, how many | Store folder in the inbox |
| What the email is about, how long ago | Inbox row |
| Product and chargeback risk | Strip above the thread |
| Order number, total, parcel, refund | Order card |
| What to tell the supplier | Green WhatsApp card |
| Why to look twice | One line above Send |
| Rarely needed (history, notes, details, the proof text of the order email) | "More", folded |

## 2. Layout

```
┌ Inbox 272 ─┐ ┌ Ticket, flexible ──────┐ ┌ Side 324 ───────┐
│ Store    4 │ │ product · risk         │ │ order · parcel  │
│  title  2h │ │ latest message         │ │ refund          │
│  title  3h │ │   ⋮ 2 earlier          │ ├─────────────────┤
│ Store   11 │ │ Reply                  │ │ WhatsApp (green)│
│            │ │ … ⏱ Done        [Send] │ ├─────────────────┤
└────────────┘ └────────────────────────┘ │ More          › │
```

The layout follows the **desk's own width** (`useDeskSize` in `presence.js`), not the window, because the app sidebar takes space too.

| Size | Desk width | What changes |
| --- | --- | --- |
| `wide` | 1060 px and up | Three columns. The inbox can be hidden; the choice is remembered. |
| `mid` | 740–1059 px | The side column becomes a drawer behind the box icon. |
| `narrow` | under 740 px | One screen at a time: inbox, then ticket. The side is a bottom sheet. The phone's back gesture returns to the inbox. |

- The page never scrolls. The inbox, the thread and the side scroll on their own. Send is always on screen.
- Text lines stop at 760 px.

## 3. Inbox

- **One folder per store that has email**, collapsed, with a count. A store with nothing waiting is not shown.
- **A row is a person.** Several open emails from the same person in one store are one row with a small number. One reply answers the ones about the same order and they leave together; another order is its own case, listed under "Also from them". `server/cs/person.js` decides, never the screen.
- **It shows a title and a time.** No preview, category, store name or status. Titles come from `server/cs/title.js` (code, no AI): the subject if it says something, otherwise the reason plus the order number.
- **Review all** is the one button above the folders (section 5b).
- Only three marks may join a row: a red dot (chargeback risk), an amber flag (set aside for a person) and ↩ (they answered us; the conversation is ongoing). Risk is on top, then flags, then the rest by time.
- No Manager / Legal / Ready / Question groups. Don't bring them back.
- When a store is cleared, the middle shows a check, "*Store* is clear" and one button to the next store.
- Snoozed, Scheduled, Done, Spam, Insights and Settings live in the "…" menu.

## 4. Thread and reply

- Newest message first and open. Older ones fold behind "⋮ 2 earlier". Opened, every message is its own rounded box: **theirs is filled and full width, ours is an outline, set in from the left and called "Us"**. Between two boxes: three dots and the time that passed ("3 days"), so the story reads at a glance.
- A long older message shows six lines and "Read all". The same text sent several times shows once: "Sent 3 times". A message from another of their emails says which one.
- Quoted history folds behind "•••".
- The reply box sits under the thread and is editable in place. "Change it…" takes a plain instruction; Shorter, Warmer and Firmer appear when it is focused.
- **Send is blue. It turns amber when a person should look twice** (money, cancel, chargeback, unsure), with one line saying why. Never open a dialog to say it.
- A customer who answers a finished ticket puts it back in the inbox with ↩.

## 5. Side: order, refund, supplier

**Items.** Shipping protection, insurance, gift wrap and tips are not products. They never give the picture or the title; they are a grey line at the end of the order. `server/cs/items.js` decides.

**Order.** If the email has no order, the desk looks by order number, then email, then name. A match by name only is offered as "Same name. Their order?" and never linked on its own: two people can share a name, and an order shows an address. Nothing found: a search box, and the reply asks the customer.

**Parcel.** Three steps: ordered, on its way, delivered. Red only when it is stuck or late.

**Refund.** Admin login only. Pick or type an amount, then "Refund **£12.50** on #2097?" with Back and Yes. The server checks the role again.

**WhatsApp.** The order of work is: reply to the customer, see what they want, then tell the supplier.

| State | What shows |
| --- | --- |
| We haven't replied, or they haven't answered | One grey line: "Reply first…" |
| They answered but it isn't clear what they want | "What do they want?" Replacement / Refund |
| They chose, including "option 1" | The message, Copy, Open (when the store has a number), Sent |
| Cancel or address change before dispatch | The message straight away |
| Customer's own choice (size, style, wrong address) | Nothing. The supplier doesn't cover it |

English only. No customer name, email, phone or address, except the new address in an address fix.

## 5b. Review all

The job: up to 500 replies a day, read in seconds each. What each part means: `REVIEW_ALL.md`.

```
┌ › Adler Bay                                              4 ┐
├────────────────────────────────────────────────────────────┤
│ ⌄ Adler House                                           11 │
│ ✓  Broken zip, wants a refund   Offered 30% back or return ⚑ › │
│ ✓  Where is my order            Sent tracking link           › │
│ –  1 to close   $27.00 back                       [ Send 6 ]   │
└────────────────────────────────────────────────────────────┘
```

- **One folder per store**, like the inbox, one open at a time. Never group by category, answer or urgency.
- **One line per email: the issue, the answer.** A few words each, cut with "…", never a second line (a phone stacks the two). No name, order number, time, store, greeting or thank-you. That is all in the opened line.
- The words come from code (`server/cs/brief.js`). New wording: 2 to 5 plain words, what they want, what we give.
- **Riskiest on top.** Red dot: chargeback risk. Amber or red text only when it is not a normal send, and it replaces the answer.
- **Two controls on a line:** the tick (send it) and the flag (a person takes it). With a mouse the flag shows on the line you are on.
- **Opened: the message and the reply.** Nothing else but "Change it…", "Open in inbox" and "Good, next".
- A line stays where it is after a change. Nothing jumps until the page reloads.
- One Send per store. It asks once in the same bar, with the count and the money, and wakes up after half a second.

## 6. Tokens

Variables are in `src/cs/support.css` (`--sx-*`, `.sx` light, `.sx.sx-dark` dark) and `src/cs/desk.css` (`--dk-*`, `--hd-*`). Use the variables, never a hex value in a rule. **Dark is the default**; design there first, then check light.

| Surface | Dark | Used for |
| --- | --- | --- |
| `--sx-bg` | `#17191e` | The desk |
| `--sx-panel` | `#1d1f25` | Inbox, ticket, side cards |
| `--sx-card` | `#24272e` | Store folder, message |
| `--sx-raise` | `#2c2f37` | Reply, buttons, menus |

Depth comes from stepping up one surface, not from borders. No outlines around cards, and no blue ones anywhere.

| Colour | Its one job |
| --- | --- |
| Blue `--dk-send` | Send. One blue button on a screen. |
| Amber `--dk-warn-btn`, `--sx-amber` | Money, or look twice |
| Red `--sx-red` | Chargeback, or a stuck parcel |
| Green `--sx-green`, `--hd-wa` | Done, delivered, supplier |
| Ink `--sx-ink`, `-2`, `-3` | Text: main, secondary, quiet |

Colour never carries the message alone: a word goes with it.

**Spacing:** 4 · 8 · 12 · 16 · 20. 12 between panels, 8 between buttons, 16–20 inside a card.
**Corners:** 20 panel, 16 card, 13 main button, 11 button and row, round for counts and chips.
**Type:** system font. 19 title, 15–16 message and reply, 14 everything else, 13 quiet. Weight 550–650 for emphasis. No capitals-only labels.
**Touch:** 42 px or more on a phone, 48 px for Send and Done.

## 7. Motion

Motion shows where something went. Nothing moves for show.

| Moment | What happens |
| --- | --- |
| One email cleared | The title slides right and the row folds shut, 420 ms |
| Last email of a store | The count turns into a green check, then the folder folds away, 1.1 s |
| Folder opens or closes | Height, 320 ms |
| Drawer, sheet, hidden inbox | Slide, about 320 ms |

One curve: `--hd-ease`. `usePresence` keeps a removed row on screen while it leaves. `prefers-reduced-motion` turns movement off.

## 8. Phone and keyboard

- Swipe a row **right for Done, left to snooze**. It commits at 88 px; before that it springs back.
- Clearing a ticket opens the next one. Undo stays for a few seconds.
- Keys: `j` / `k` next and previous, `d` done, `e` edit, `r` change it, `⌘↵` send, `Esc` back.

## 9. Words

- Short, plain, second person. "Reply first." "Marked sent." "Adler Bay is clear."
- A button is a verb or the thing you get: Send, Done, Copy, Refund.
- No "AI", "confidence", "tier", "escalate" or policy codes on screen.
- An error says what happened and what to do, in one line.

## 10. Where things are

| File | Job |
| --- | --- |
| `SupportPage.jsx` | State, keys, undo, menu, sizes |
| `Inbox.jsx` | Folders, rows, swipe |
| `TicketView.jsx` | Strip, thread, reply, Send |
| `Thread.jsx` | Messages, quoted text, attachments |
| `Side.jsx` | Order, parcel, refund, find order, WhatsApp, More |
| `presence.js` | Leave animations, desk size |
| `desk.css` | Help desk (`hd-*`) |
| `support.css` | Variables and shared controls (`sx-*`), Insights |
| `ReviewBoard.jsx`, `board.css` | Review all (`rv-*`) |
| `SupportSummary.jsx` | Insights: numbers and names, no charts |

See it with sample data, nothing real is sent:

```bash
npm run build && node scripts/cs-screenshots.mjs
```

Look at the pictures at desktop and phone size before you say it's done.

## 11. Don't

- Add a badge, tab, tip, chart or status to the inbox.
- Add an AI summary (anywhere, Review included) or a "what to do" box above the thread.
- Give a store a colour.
- Show the same fact twice.
- Add a second blue button, a border around a card, or a dialog for something Undo can fix.
- Let anything send, refund or cancel without a person's click. (Autopilot, off by default, only sends the simple replies the owner allowed.)
- Ask a customer to ship back to China.

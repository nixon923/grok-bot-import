// Bulk review board API (Support → Review all). Admin-gated like every /cs route.
// Sending re-checks each card on the server (board.js); nothing here refunds or cancels.
import { boardAnswer, boardCard, boardEdit, boardFlag, boardSend, reviewBoard } from './board.js';
import { getCsStore } from './schema.js';
import { isManagerActor } from './workflow.js';

function actorName(req) {
  return req.csActor?.agent?.name || 'owner';
}

function fail(res, error) {
  res.status(error.status || 500).json({ error: error.message });
}

export function mountBoard(api, db, { now = () => Date.now(), gmailFactory, random = Math.random } = {}) {
  api.get('/cs/board', (req, res) => {
    const store = req.query.store ? String(req.query.store) : undefined;
    if (store && !getCsStore(db, store)) return res.status(404).json({ error: 'Unknown store.' });
    res.json(reviewBoard(db, { store, limit: req.query.limit, now: now(), manager: isManagerActor(req.csActor) }));
  });

  api.get('/cs/board/:id', (req, res) => {
    const card = boardCard(db, req.params.id, { now: now(), manager: isManagerActor(req.csActor) });
    if (!card) return res.status(404).json({ error: 'Not found.' });
    res.json({ card });
  });

  api.post('/cs/board/send', async (req, res) => {
    try {
      res.json(await boardSend(db, {
        items: req.body?.items,
        actor: actorName(req),
        manager: isManagerActor(req.csActor),
        adapterFor: gmailFactory,
        random,
        now: now(),
      }));
    } catch (error) {
      fail(res, error);
    }
  });

  api.post('/cs/board/:id/edit', (req, res) => {
    try {
      res.json(boardEdit(db, { ticket_id: req.params.id, draft_version: req.body?.draft_version, body: req.body?.body, actor: actorName(req), manager: isManagerActor(req.csActor), now: now() }));
    } catch (error) {
      fail(res, error);
    }
  });

  api.post('/cs/board/:id/flag', (req, res) => {
    try {
      res.json(boardFlag(db, { ticket_id: req.params.id, on: req.body?.on !== false, actorId: req.csActor?.id ?? null, manager: isManagerActor(req.csActor), now: now() }));
    } catch (error) {
      fail(res, error);
    }
  });

  api.post('/cs/board/:id/answer', (req, res) => {
    // Saving a rule changes how every future reply is written: manager work.
    if (req.body?.remember && !isManagerActor(req.csActor)) return res.status(403).json({ error: 'Only a manager can save a rule.' });
    try {
      res.json(boardAnswer(db, { ticket_id: req.params.id, answer: req.body?.answer, remember: Boolean(req.body?.remember), actor: actorName(req), manager: isManagerActor(req.csActor), now: now() }));
    } catch (error) {
      fail(res, error);
    }
  });
}

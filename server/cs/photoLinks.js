// v7: customer photos for the supplier. The desk's attachment route needs a desk login, so a
// supplier on WhatsApp could not open it. These links are signed (HMAC with the desk key),
// expire after 60 days, open one image each and carry no customer details.
import { caseMessages } from './person.js';
import { timingSafeEqual } from 'node:crypto';
import { signValue } from '../crypto.js';
import { attachmentsOf } from './desk.js';
import { adapterFor, hydrate } from './deskV4Routes.js';
import { mockAttachmentBytes, supportMockEnabled } from './mock.js';

const DAY = 86400000;
const TTL_DAYS = 60;
const IMAGE = /^image\/(png|jpe?g|gif|webp|heic|heif|bmp)$/i;
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i;

export function publicBaseUrl() {
  return String(process.env.PUBLIC_BASE_URL || process.env.TRACKING_BASE_URL || 'https://moarbrands.com').replace(/\/$/, '');
}

export function photoToken(messageId, index, now = Date.now()) {
  const payload = `${Number(messageId)}.${Number(index)}.${Math.floor(now / DAY) + TTL_DAYS}`;
  return `${payload}.${signValue(payload)}`;
}

export function verifyPhotoToken(token, now = Date.now()) {
  const m = String(token || '').match(/^(\d+)\.(\d+)\.(\d+)\.([A-Za-z0-9_-]{24})$/);
  if (!m) return null;
  const expected = Buffer.from(signValue(`${m[1]}.${m[2]}.${m[3]}`));
  const given = Buffer.from(m[4]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (Math.floor(now / DAY) > Number(m[3])) return null;
  return { messageId: Number(m[1]), index: Number(m[2]) };
}

const isImage = (a) => IMAGE.test(String(a?.mime_type || '')) || IMAGE_NAME.test(String(a?.filename || ''));

// Signed links to every photo the customer sent on this ticket (max 6).
export function photoLinksFor(db, ticketId, { now = Date.now() } = {}) {
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketId));
  const rows = ticket ? caseMessages(db, { ...ticket }, { now }).filter((m) => m.direction === 'in') : [];
  const out = [];
  for (const row of rows) {
    attachmentsOf(row).forEach((a, index) => {
      if (isImage(a) && out.length < 6) out.push(`${publicBaseUrl()}/cs/photo/${photoToken(row.id, index, now)}`);
    });
  }
  return out;
}

// GET /cs/photo/:token (no login: the signature is the auth). Images only.
export function csPhotoHandler(db, { gmailFactory, now = () => Date.now() } = {}) {
  return async (req, res) => {
    const ref = verifyPhotoToken(req.params.token, now());
    if (!ref) return res.status(404).send('Link expired or not valid.');
    const message = db.prepare('SELECT * FROM cs_messages WHERE id = ?').get(ref.messageId);
    const ticket = message ? db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(message.ticket_id) : null;
    if (!message || !ticket || message.direction !== 'in') return res.status(404).send('Not found.');
    try {
      const adapter = adapterFor(db, { ...ticket }, gmailFactory);
      const { list } = await hydrate(db, { ...message }, adapter);
      const att = list[ref.index];
      if (!att || !isImage(att)) return res.status(404).send('Not found.');
      let bytes;
      let mime = att.mime_type || 'image/jpeg';
      if (supportMockEnabled()) ({ bytes, mime } = mockAttachmentBytes(att.filename));
      else bytes = await adapter.getAttachment(message.gmail_message_id, att.attachment_id);
      res.setHeader('Content-Type', IMAGE.test(mime) ? mime : 'image/jpeg');
      res.setHeader('Content-Disposition', 'inline; filename="photo"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Robots-Tag', 'noindex');
      res.end(bytes);
    } catch {
      res.status(502).send('Could not load the photo.');
    }
  };
}

import express from 'express';
import { randomUUID, randomInt } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import QRCode from 'qrcode';
import nodemailer from 'nodemailer';
import { GoogleGenAI } from '@google/genai';
import { readFileSync } from 'node:fs';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static('public'));

// Database
const key = JSON.parse(readFileSync('serviceAccountKey.json', 'utf8'));
initializeApp({ credential: cert(key) });
const db = getFirestore();
const eventsRef = db.collection('events');
const holdsRef = db.collection('holds');
const HOLD_MS = 10 * 60 * 1000;

// Demo events, added only if they do not exist yet
const demo = {
  meetup: { name: 'Karachi Tech Meetup', date: '9 January 2027, 7 PM', price: 500, seats: 40 },
  summit: { name: 'AI Summit (demo)', date: '20 February 2027, 10 AM', price: 1500, seats: 5 },
};
for (const [id, data] of Object.entries(demo)) {
  await eventsRef.doc(id).create(data).catch((err) => { if (err.code !== 6) throw err; });
}

// Seats taken = paid bookings + holds that have not expired
const countTaken = (snapshot) => snapshot.docs
  .map((d) => d.data())
  .filter((h) => h.paid || h.expires > Date.now())
  .reduce((sum, h) => sum + h.quantity, 0);

// Run bookings one after another, so parallel requests cannot dodge the limits
let queue = Promise.resolve();
function oneAtATime(job) {
  const result = queue.then(job);
  queue = result.catch(() => {});
  return result;
}

// Tools: the actions the AI is allowed to perform
const tools = {
  list_events: async () => {
    const snapshot = await eventsRef.get();
    const events = await Promise.all(snapshot.docs.map(async (doc) => {
      const e = doc.data();
      const taken = countTaken(await holdsRef.where('eventId', '==', doc.id).get());
      return { id: doc.id, name: e.name, date: e.date, pricePKR: e.price, seatsLeft: e.seats - taken };
    }));
    return { events };
  },
  hold_seats: async ({ event_id, quantity }, buyer) => {
    if (typeof event_id !== 'string' || !/^[\w-]+$/.test(event_id)) return { error: 'Unknown event' };
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 5) return { error: 'Choose 1 to 5 seats' };
    // A transaction stops two buyers from getting the same last seat
    return oneAtATime(() => db.runTransaction(async (tx) => {
      const eventRef = eventsRef.doc(event_id);
      const event = await tx.get(eventRef);
      if (!event.exists) return { error: 'Unknown event' };
      const holds = await tx.get(holdsRef.where('eventId', '==', event_id));
      // One unpaid hold per buyer: a new one replaces the old one
      const mine = await tx.get(holdsRef.where('buyer', '==', buyer));
      const old = mine.docs.filter((d) => !d.data().paid);
      const oldIds = old.map((d) => d.id);
      const others = { docs: holds.docs.filter((d) => !oldIds.includes(d.id)) };
      if (quantity > event.data().seats - countTaken(others)) return { error: 'Not enough seats left' };
      old.forEach((d) => tx.delete(d.ref));
      const id = randomUUID();
      tx.set(holdsRef.doc(id), { eventId: event_id, quantity, expires: Date.now() + HOLD_MS, paid: false, buyer });
      tx.update(eventRef, { updatedAt: Date.now() });
      return { checkoutLink: `/checkout/${id}`, totalPKR: quantity * event.data().price, heldForMinutes: 10 };
    }));
  },
};

const functionDeclarations = [
  { name: 'list_events', description: 'List events with date, price and seats left.' },
  {
    name: 'hold_seats',
    description: 'Hold seats for 10 minutes and get a checkout link. Only after the buyer confirms event and quantity.',
    parametersJsonSchema: {
      type: 'object',
      properties: { event_id: { type: 'string' }, quantity: { type: 'integer' } },
      required: ['event_id', 'quantity'],
    },
  },
];

const systemInstruction = `You are a ticket-selling assistant. Reply in the buyer's language (English, Urdu or Roman Urdu).
Keep replies short. Get all facts from the tools and never invent events, prices or seats.
Confirm the event and quantity before holding. A buyer can have only one unpaid hold; a new one replaces it. Write plain text only: no Markdown, asterisks or brackets.
When listing events, always use this layout, with a blank line between events (translate the labels to the buyer's language):
Event name
Date: ...
Price: PKR ...
Seats left: ...
If someone lost a ticket, tell them to tap Find my ticket at the top of the page.
Write the checkout link once, on its own line, exactly as returned.`;

const chats = new Map();

// Try again if Google's model is busy (503)
async function send(chat, message) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await chat.sendMessage({ message });
    } catch (err) {
      if (err.status !== 503 || attempt === 4) throw err;
      await new Promise((done) => setTimeout(done, attempt * 2000));
    }
  }
}

// Remove Markdown symbols the chat page cannot display
const clean = (text) => text
  .replace(/\[[^\]]*\]\([^)]*?(\/checkout\/[0-9a-f-]{36})[^)]*\)/g, '$1')
  .replace(/\*/g, '');

// Spam protection: at most 10 messages per minute from one device
const recent = new Map();
function limit(req, res, next) {
  const now = Date.now();
  const times = (recent.get(req.ip) || []).filter((t) => now - t < 60000);
  if (times.length >= 10) return res.status(429).json({ reply: 'Too many messages. Please wait a minute.' });
  recent.set(req.ip, [...times, now]);
  next();
}

app.post('/chat', limit, async (req, res) => {
  const { sessionId, message } = req.body;
  if (typeof sessionId !== 'string' || typeof message !== 'string' || !message.trim() || message.length > 500) {
    return res.status(400).json({ reply: 'Please type a message of up to 500 characters.' });
  }
  try {
    if (!chats.has(sessionId)) {
      chats.set(sessionId, ai.chats.create({
        model: process.env.GEMINI_MODEL || 'gemini-flash-latest',
        config: { systemInstruction, tools: [{ functionDeclarations }] },
      }));
    }
    const chat = chats.get(sessionId);
    let response = await send(chat, message);
    for (let i = 0; i < 5 && response.functionCalls?.length; i++) {
      const results = await Promise.all(response.functionCalls.map(async (c) => ({
        functionResponse: {
          id: c.id,
          name: c.name,
          response: Object.hasOwn(tools, c.name) ? await tools[c.name](c.args || {}, req.ip) : { error: 'Unknown tool' },
        },
      })));
      response = await send(chat, results);
    }
    res.json({ reply: clean(response.text || 'Sorry, please try again.') });
  } catch (err) {
    console.error(err);
    chats.delete(sessionId);
    res.status(500).json({ reply: `Something went wrong (error ${err.status || 'unknown'}). Check the terminal.` });
  }
});

// Checkout, ticket and check-in pages (demo payment, no real money)
// One PIN per event: PIN_MEETUP and PIN_SUMMIT in .env, or random ones
const pins = Object.fromEntries(Object.keys(demo).map((id) =>
  [id, process.env[`PIN_${id.toUpperCase()}`] || String(randomInt(100000, 1000000))]));
const isTicketId = (id) => /^[0-9a-f-]{36}$/.test(id);

// A phone cannot open "localhost", so the QR uses this computer's Wi-Fi address
function publicUrl(req) {
  const host = req.get('host');
  if (!host.startsWith('localhost')) return `${req.protocol}://${host}`;
  const nets = Object.entries(networkInterfaces())
    .sort(([a], [b]) => Number(/wi-?fi|wlan/i.test(b)) - Number(/wi-?fi|wlan/i.test(a)))
    .flatMap(([, list]) => list)
    .filter((n) => n.family === 'IPv4' && !n.internal);
  return nets.length ? `http://${nets[0].address}:3000` : `http://${host}`;
}

const page = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Tickets</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;
    background:linear-gradient(160deg,#0b3d34,#101a18);color:#152b27;padding:16px;box-sizing:border-box}
  .card{width:100%;max-width:380px;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 20px 50px #0007;text-align:center}
  .top{background:#0f6b5c;color:#fff;padding:22px}
  .top h1{margin:6px 0;font-size:1.4rem}.top p{margin:0;opacity:.85}
  .body{padding:22px}
  .row{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px dashed #ccd8d5}
  .total{font-size:1.4rem;font-weight:700;border:0}
  button,input{width:100%;box-sizing:border-box;padding:14px;border-radius:12px;font-size:1rem;margin-top:12px}
  button{border:0;background:#0f6b5c;color:#fff;font-weight:700;cursor:pointer}
  input{border:1px solid #0f6b5c;text-align:center}
  img{width:220px;max-width:100%}
  small{display:block;margin-top:12px;color:#5c716d;word-break:break-all}
  a{color:#0f6b5c}
  .ok{background:#178a4c}.warn{background:#b26a00}.bad{background:#b3261e}
</style></head><body><main class="card">${body}</main></body></html>`;

const banner = (cls, title, text = '') => `<div class="top ${cls}"><h1>${title}</h1><p>${text}</p></div>`;
const message = (cls, title, text) => page(`${banner(cls, title, text)}<div class="body"><a href="/">Back to chat</a></div>`);

// Catch errors so one bad request does not stop the server
const safe = (handler) => async (req, res) => {
  try {
    if (!isTicketId(req.params.id)) return res.status(404).send(message('bad', 'Invalid ticket', 'This code is not ours.'));
    await handler(req, res);
  } catch (err) {
    console.error(err);
    res.status(500).send(message('bad', 'Something went wrong', 'Please try again.'));
  }
};

app.get('/checkout/:id', safe(async (req, res) => {
  const { id } = req.params;
  const h = (await holdsRef.doc(id).get()).data();
  if (!h || (!h.paid && h.expires < Date.now())) {
    return res.status(404).send(message('warn', 'Hold expired', 'Please book again in the chat.'));
  }
  const e = (await eventsRef.doc(h.eventId).get()).data();
  const head = (label) => `<div class="top"><p>${label}</p><h1>${e.name}</h1><p>${e.date}</p></div>`;
  if (h.paid) {
    const link = `${publicUrl(req)}/checkin/${id}`;
    const qr = await QRCode.toDataURL(link, { width: 440, margin: 1 });
    return res.send(page(`${head('✅ Ticket confirmed')}<div class="body">
      <img src="${qr}" alt="Ticket QR code">
      <div class="row"><span>Seats</span><b>${h.quantity}</b></div>
      <a href="${qr}" download="ticket-qr.png"><button type="button">Save ticket</button></a>
      ${mailer ? `<form method="post" action="/email/${id}"><input name="email" type="email" placeholder="Your email" maxlength="100" required><button>Email me this ticket</button></form>` : ''}
      <small>Show this at the entrance<br>${id}</small>
      <small><a href="/checkin/${id}" target="_blank">Organiser check-in (test on this computer)</a></small></div>`));
  }
  res.send(page(`${head('Secure your seats')}<div class="body">
    <div class="row"><span>Seats</span><b>${h.quantity}</b></div>
    <div class="row"><span>Price each</span><b>PKR ${e.price}</b></div>
    <div class="row total"><span>Total</span><span>PKR ${h.quantity * e.price}</span></div>
    <form method="post"><button>Pay PKR ${h.quantity * e.price}</button></form>
    <small>Held for <b id="time"></b>. Demo payment: no real money.</small></div>
    <script>
      const end = Date.now() + ${h.expires - Date.now()};
      function tick() {
        const s = Math.max(0, Math.round((end - Date.now()) / 1000));
        time.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
        if (!s) location.reload();
      }
      tick(); setInterval(tick, 1000);
    </script>`));
}));

app.post('/checkout/:id', safe(async (req, res) => {
  await db.runTransaction(async (tx) => {
    const ref = holdsRef.doc(req.params.id);
    const h = (await tx.get(ref)).data();
    if (!h || h.paid) return;
    const eventRef = eventsRef.doc(h.eventId);
    await tx.get(eventRef);
    if (h.expires < Date.now()) return;
    tx.update(ref, { paid: true });
    tx.update(eventRef, { updatedAt: Date.now() });
  });
  res.redirect(303, req.originalUrl);
}));

const pinForm = (note = '') => page(`${banner('', 'Organiser check-in', note)}<div class="body">
  <form method="post"><input name="pin" type="password" inputmode="numeric" placeholder="Organiser PIN" required>
  <button>Check ticket</button></form></div>`);

// Find which event a ticket belongs to (null if the ticket is not paid or not ours)
async function ticketEvent(id) {
  const h = (await holdsRef.doc(id).get()).data();
  if (!h?.paid) return null;
  return { eventId: h.eventId, name: (await eventsRef.doc(h.eventId).get()).data().name };
}
const notValid = () => message('bad', 'Not valid', 'No paid ticket has this code.');

app.get('/checkin/:id', safe(async (req, res) => {
  const event = await ticketEvent(req.params.id);
  res.send(event ? pinForm(`${event.name}: enter this event's PIN`) : notValid());
}));

const failures = new Map(); // wrong PIN count and lock time for each event
app.post('/checkin/:id', express.urlencoded({ extended: false }), safe(async (req, res) => {
  const event = await ticketEvent(req.params.id);
  if (!event) return res.send(notValid());
  const fail = failures.get(event.eventId) || { count: 0, until: 0 };
  if (Date.now() < fail.until) return res.status(429).send(message('bad', 'Locked', 'Too many wrong PINs. Wait 5 minutes.'));
  if (req.body?.pin !== pins[event.eventId]) {
    if (++fail.count >= 5) Object.assign(fail, { count: 0, until: Date.now() + 5 * 60 * 1000 });
    failures.set(event.eventId, fail);
    return res.status(401).send(pinForm(`Wrong PIN for ${event.name}, try again.`));
  }
  failures.delete(event.eventId);
  const result = await db.runTransaction(async (tx) => {
    const ref = holdsRef.doc(req.params.id);
    const h = (await tx.get(ref)).data();
    if (h.checkedIn) return ['warn', 'Already used', `${event.name}: already checked in.`];
    tx.update(ref, { checkedIn: true });
    return ['ok', 'Valid ticket', `${event.name}: let in ${h.quantity} person(s).`];
  });
  res.send(message(...result));
}));

// Email tickets (works when EMAIL_USER and EMAIL_PASS are in .env)
const mailer = process.env.EMAIL_USER && process.env.EMAIL_PASS
  ? nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS } })
  : null;
const form = express.urlencoded({ extended: false, limit: '2kb' });
const readEmail = (req) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  return email.length <= 100 && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email) ? email : null;
};

// At most 3 emails per address or device every 15 minutes
const sent = new Map();
function allowed(...keys) {
  const now = Date.now();
  const lists = keys.map((k) => (sent.get(k) || []).filter((t) => now - t < 15 * 60 * 1000));
  if (lists.some((l) => l.length >= 3)) return false;
  keys.forEach((k, i) => sent.set(k, [...lists[i], now]));
  return true;
}

// The link in an email never comes from the request, so nobody can swap in their own website
async function sendTicket(email, id) {
  const base = process.env.PUBLIC_URL || publicUrl({ get: () => 'localhost:3000' });
  await mailer.sendMail({
    from: process.env.EMAIL_USER,
    to: email,
    subject: 'Your event ticket',
    text: `Your ticket: ${base}/checkout/${id}\nShow the attached QR code at the entrance.`,
    attachments: [{ filename: 'ticket-qr.png', content: await QRCode.toBuffer(`${base}/checkin/${id}`, { width: 440 }) }],
  });
}

app.post('/email/:id', form, safe(async (req, res) => {
  const email = readEmail(req);
  if (!mailer || !email) return res.status(400).send(message('bad', 'Not sent', 'Check the email address and setup.'));
  if (!allowed(`ip:${req.ip}`, `to:${email}`)) return res.status(429).send(message('warn', 'Please wait', 'Too many emails. Try again later.'));
  const ok = await db.runTransaction(async (tx) => {
    const ref = holdsRef.doc(req.params.id);
    const h = (await tx.get(ref)).data();
    if (!h?.paid || (h.email && h.email !== email)) return false;
    tx.update(ref, { email });
    return true;
  });
  if (!ok) return res.status(400).send(message('bad', 'Not sent', 'This ticket cannot be sent to that address.'));
  await sendTicket(email, req.params.id);
  res.send(message('ok', 'Ticket sent', 'Check your inbox and spam folder.'));
}));

app.get('/find', (req, res) => res.send(page(`${banner('', 'Find my ticket', 'Enter the email you used')}<div class="body">
  ${mailer ? '<form method="post"><input name="email" type="email" maxlength="100" required><button>Email my ticket</button></form>' : '<p>Email is not set up yet.</p>'}
  <small><a href="/">Back to chat</a></small></div>`)));

app.post('/find', form, async (req, res) => {
  const email = readEmail(req);
  if (mailer && email && allowed(`ip:${req.ip}`, `to:${email}`)) {
    try {
      const found = await holdsRef.where('email', '==', email).get();
      for (const d of found.docs.filter((d) => d.data().paid).slice(-5)) await sendTicket(email, d.id);
    } catch (err) {
      console.error(err);
    }
  }
  // Same answer every time, so strangers cannot learn who bought a ticket
  res.send(message('ok', 'Check your inbox', 'If we have a ticket for that email, it is on its way.'));
});

app.listen(3000, () => {
  console.log('Open http://localhost:3000');
  for (const [id, pin] of Object.entries(pins)) console.log(`PIN for ${demo[id].name}: ${pin}`);
});

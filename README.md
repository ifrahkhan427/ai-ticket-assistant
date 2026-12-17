# AI Ticket Assistant

A chat assistant that sells event tickets in English, Urdu and Roman Urdu. Demo project: no real payments.
Demo video: https://youtu.be/4LSJsVRKdug
## Features
- Books seats through Gemini function calling
- Stores bookings in Firestore, using transactions to prevent overselling
- Demo checkout with a 10-minute seat hold
- QR tickets with staff check-in and a separate PIN for each event
- Save the ticket, email it, or recover it with Find my ticket
- Message limit, one unpaid hold per device and PIN lockout

## How it works
Buyer > Web chat > Express server > Gemini (asks to use a tool) > server checks the rules > Firestore

## Run it
1. Run `npm install`
2. Create `.env` with `GEMINI_API_KEY`, `PIN_MEETUP` and `PIN_SUMMIT` (optional for email: `EMAIL_USER` and `EMAIL_PASS`)
3. Create a Firestore database and save its service account key as `serviceAccountKey.json`
4. Run `npm start` and open http://localhost:3000

## Limitations
Payment is simulated, and per-device limits can be bypassed by switching networks.

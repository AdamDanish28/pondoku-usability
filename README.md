# Pondoku
    npm install && npm start     # http://localhost:3001

Admin login: admin@pondoku.my. The password is admin123 unless you set the `ADMIN_PASSWORD` environment variable. **Set it on the live site.**
Demo families: f1@demo.my … f11@demo.my / demo123.

## Usability testing (default)
Usability testing mode is ON by default (switch it in the Coordinator page).
1. The tester signs up, fills in the 9 steps and submits.
2. They press **Open WhatsApp chat** (`/chat.html`) and choose one of 3 groups.
3. The sample members vote Yes within about 10 seconds, and the tester joins.
4. About 10 seconds later another family asks to join, and the tester votes Yes or No.

Each tester gets their own 3 sample groups, so many people can test at once.
Task times: Coordinator page > **Download task times (CSV)**. Download after every session: free Render servers erase saved data when they restart.

## Bot simulator (admin)
`/bot.html`: log in as admin, **Reset bot demo** (deletes all families!), pick **Lim**, **Pretend they just registered**, reply `1`, then cast the group's votes yourself. Use this to show what happens after a No.

## Real WhatsApp
Run on a laptop that has Chrome and use a spare number. In the Coordinator page choose Tier 3 and scan the QR code shown there (WhatsApp > Linked devices).
With testing mode ON, the private chat is on real WhatsApp and the groups are samples. With it OFF, groups must have been created by the bot.
whatsapp-web.js is unofficial, so WhatsApp may block the number.

Files: `bot.js` (what the bot says and the choose/vote flow), `wa.js` (real WhatsApp), `server.js` (API, scoring), `public/` (pages).

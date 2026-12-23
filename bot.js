// bot.js — the Pondoku WhatsApp agent's "brain" (prototype).
//
// The whole flow:
//   1. A parent finishes the form on the website  -> start(u)
//   2. Bot DMs them the top 3 most compatible open groups (merit score)
//   3. Parent replies "1", "2" or "3"              -> onReply(u, text)
//   4. Bot posts a Yes/No poll in that group asking to accept the family
//   5. Group votes (server.js resolvePoll counts the votes):
//        all Yes -> approved(u, g)  -> parent gets the invite / is added
//        any No  -> declined(u, g)  -> parent is shown the other groups
//
// This file never talks to WhatsApp directly. It calls send()/askGroup(), which:
//   - always write into db.chats (so the simulator page /bot.html can show the chat)
//   - also send for real through wa.js when the Coordinator mode is "prod"

let H = null; // helpers handed over by server.js (db, score, km, join, ...)
exports.init = h => { H = h; };

const MAX = 5;        // a group is full at 5 families
const MIN_SCORE = 55; // every member must score at least this with the new family
const SHOW = 3;       // how many groups the bot offers at once
const L = (u, en, bm) => (u.answers.lang === 'bm' ? bm : en); // reply in the parent's own language

// ---------- chat log + sending ----------
function log(chat, from, text, extra = {}) {
  H.db.chats = H.db.chats || [];
  H.db.chats.push({ chat, from, text, at: Date.now(), ...extra });
  if (H.db.chats.length > 5000) H.db.chats.splice(0, H.db.chats.length - 5000);
}
async function send(u, text) { // bot -> one parent (private chat)
  log('dm:' + u.id, 'bot', text);
  if (H.db.mode === 'prod') await H.wa.sendDm(u, text).catch(e => console.error('WA DM failed:', e.message));
}
async function sayInGroup(g, text) { // bot -> a group chat (plain message)
  log('group:' + g.id, 'bot', text);
  if (H.db.mode === 'prod') await H.wa.postText(g, text).catch(e => console.error('WA group msg failed:', e.message));
}
async function askGroup(p, g) { // bot -> a group chat (Yes/No poll)
  log('group:' + g.id, 'bot', p.text, { pollId: p.id });
  if (H.db.mode === 'prod') await H.wa.postPoll(p).catch(e => console.error('WA poll failed:', e.message));
}

// ---------- the merit system: rank groups for one family ----------
function rankGroups(u) {
  const tried = u.bot?.rejectedBy || [];
  return H.db.groups
    .filter(g => u.bot?.test ? g.sandbox === u.id : !g.sandbox) // testers only see their own sample groups
    .filter(g => g.members.length < MAX)              // has space
    .filter(g => !g.hold || g.hold === u.id)          // not busy voting on someone else
    .filter(g => !tried.includes(g.id))               // has not already said no to this family
    .filter(g => !g.members.includes(u.id))
    .map(g => {
      const ms = g.members.map(H.byId);
      const scores = ms.map(m => H.score(u.answers, m.answers));
      const dists = ms.map(m => H.km(u.answers, m.answers));
      return {
        g,
        avg: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length), // average match with members
        worst: Math.min(...scores),                                         // weakest match in the group
        km: Math.round(Math.min(...dists)),                                 // nearest member
        size: ms.length,
        area: ms[0].answers.area,
      };
    })
    .filter(x => x.worst >= MIN_SCORE && x.km <= H.db.th.dist) // must fit everyone, and be near
    .sort((a, b) => b.avg - a.avg || a.km - b.km)              // best match first
    .slice(0, SHOW);
}

// ---------- step 2: offer groups ----------
async function offer(u, intro) {
  const list = rankGroups(u);
  u.bot.options = list.map(x => x.g.id);
  if (!list.length) {
    u.bot.state = 'nogroup';
    // Same fallback as before: try to start a brand-new group with other waiting families
    const cl = u.bot.test ? null : H.buildCluster(u, H.db.users.filter(x => x.status === 'Available' && x.id !== u.id && !x.bot?.test && !x.sim));
    if (cl) {
      u.bot.state = 'done';
      H.makeGroup(cl);
      for (const m of cl) await send(m, L(m, `Good news ${m.answers.name}! There was no open group for you, so Pondoku started a new group with ${cl.length} nearby families like yours. Your group link will arrive shortly.`,
        `Berita baik ${m.answers.name}! Tiada kumpulan terbuka untuk anda, jadi Pondoku memulakan kumpulan baharu dengan ${cl.length} keluarga berhampiran. Pautan kumpulan akan tiba sebentar lagi.`));
      return;
    }
    u.status = 'Available';
    await send(u, (intro ? intro + '\n\n' : '') +
      L(u, `I could not find an open group that fits your family right now. You stay on the waiting list, and the coordinator is told.\n\nReply *MENU* any time to check again.`,
        `Saya belum menemui kumpulan terbuka yang sesuai. Anda kekal dalam senarai menunggu dan penyelaras dimaklumkan.\n\nBalas *MENU* bila-bila masa untuk semak semula.`));
    return;
  }
  u.bot.state = 'choosing';
  u.status = 'Available';
  const lines = list.map((x, i) =>
    L(u, `*${i + 1}. ${x.g.name}* — ${x.avg}% match\n   ${x.size} of ${MAX} families · nearest ${x.km < 1 ? 'under 1' : x.km} km · ${x.area}`,
      `*${i + 1}. ${x.g.name}* — ${x.avg}% padanan\n   ${x.size} daripada ${MAX} keluarga · terdekat ${x.km < 1 ? 'bawah 1' : x.km} km · ${x.area}`));
  await send(u, (intro ? intro + '\n\n' : '') +
    L(u, `These groups fit your family best:\n\n${lines.join('\n\n')}\n\nReply with the *number* of the group you want to join (for example *1*).`,
      `Kumpulan ini paling sesuai untuk keluarga anda:\n\n${lines.join('\n\n')}\n\nBalas dengan *nombor* kumpulan yang anda mahu sertai (contohnya *1*).`));
}

// ---------- step 1: called by server.js when the website form is completed ----------
exports.start = async (u, manual) => { // manual = started from the admin simulator, where you cast the votes yourself
  u.bot = { state: 'choosing', options: [], rejectedBy: [], test: !!H.db.test && !manual };
  if (u.bot.test) makeSandbox(u);
  await offer(u, L(u, `Hi ${u.answers.name}, I'm the Pondoku Helper 👋 Thanks for registering on the website.`, `Hai ${u.answers.name}, saya Pondoku Helper 👋 Terima kasih kerana mendaftar di laman web.`));
};

// ---------- step 3: the parent replied in the private chat ----------
exports.onReply = async (u, text) => {
  log('dm:' + u.id, u.id, text);
  const t = String(text || '').trim().toLowerCase();
  if (!u.bot) return send(u, L(u, `Hi ${u.answers.name || ''}! Please finish the form on the Pondoku website first, then I will message you here.`, `Hai ${u.answers.name || ''}! Sila lengkapkan borang di laman web Pondoku dahulu, kemudian saya akan mesej anda di sini.`));
  const s = u.bot.state;

  if (s === 'done') return send(u, L(u, `You are already matched with ${groupName(u.groupId)}. If you need help, contact the Pondoku coordinator.`, `Anda sudah dipadankan dengan ${groupName(u.groupId)}. Jika perlukan bantuan, hubungi penyelaras Pondoku.`));
  if (s === 'waiting') return send(u, L(u, `I am still waiting for ${groupName(u.bot.asked)} to answer. I will message you as soon as they do (at most 48 hours).`, `Saya masih menunggu jawapan ${groupName(u.bot.asked)}. Saya akan mesej anda sebaik sahaja mereka menjawab (paling lama 48 jam).`));
  if (['menu', 'groups', 'list', 'hi', 'hello'].includes(t)) return offer(u);

  if (s === 'choosing') {
    const n = /^\d+$/.test(t) ? +t : NaN; // only a plain number counts, so "2 questions" does not join group 2
    const gid = u.bot.options[n - 1];
    if (!gid) return send(u, L(u, `Please reply with a number from 1 to ${u.bot.options.length}, or *MENU* to see the list again.`, `Sila balas dengan nombor 1 hingga ${u.bot.options.length}, atau *MENU* untuk lihat senarai semula.`));
    return choose(u, H.db.groups.find(g => g.id === gid));
  }
  return send(u, L(u, `Reply *MENU* to see the groups that fit your family.`, `Balas *MENU* untuk melihat kumpulan yang sesuai untuk keluarga anda.`));
};

const askText = (i, m) => L(m,
  `A new family would like to join this group: son/daughter aged ${i.age}, ${i.km < 1 ? 'under 1' : 'about ' + i.km} km away, match ${i.score}%. Do you welcome them? (Everyone must vote Yes. No answer in 48 hours counts as No.)`,
  `Sebuah keluarga baharu ingin menyertai kumpulan ini: anak berumur ${i.age}, ${i.km < 1 ? 'bawah 1' : 'kira-kira ' + i.km} km jauhnya, padanan ${i.score}%. Adakah anda mengalu-alukan mereka? (Semua mesti undi Ya. Tiada jawapan dalam 48 jam dikira Tidak.)`);

// ---------- step 4: ask the chosen group ----------
async function choose(u, g) {
  if (!g || g.members.length >= MAX || (g.hold && g.hold !== u.id))
    return offer(u, L(u, `Sorry, that group just became unavailable.`, `Maaf, kumpulan itu baru sahaja tidak tersedia.`));
  const ms = g.members.map(H.byId);
  const range = ({ y: '18–25', a: '26+' })[u.answers.age] || '—';
  const p = {
    id: H.id('p'), groupId: g.id, userId: u.id, rule: 'unanimous', votes: {}, created: Date.now(),
    reminded: false, done: false, via: 'bot',
    info: {
      age: range,
      km: Math.round(Math.min(...ms.map(m => H.km(u.answers, m.answers)))),
      score: Math.round(Math.min(...ms.map(m => H.score(u.answers, m.answers)))),
    },
  };
  // Privacy: the group only sees age range, distance and match %, not the family's name.
  p.text = askText(p.info, ms[0]);
  if (g.sandbox) p.sandbox = true;
  H.logEv(u, 'chose a group');
  H.db.polls.push(p);
  g.hold = u.id;
  u.status = 'Pending Consent';
  u.bot.state = 'waiting';
  u.bot.asked = g.id;
  await askGroup(p, g);
  await send(u, L(u, `Great choice 👍 I have asked *${g.name}* if they are happy for your family to join. They have up to 48 hours. I will message you here with their answer.`,
    `Pilihan yang bagus 👍 Saya telah bertanya kepada *${g.name}* sama ada mereka setuju menerima keluarga anda. Mereka ada masa sehingga 48 jam. Saya akan mesej jawapannya di sini.`));
}

// ---------- step 5a: group said yes (called from server.js resolvePoll) ----------
exports.approved = async (u, g) => {
  if (!u.bot) u.bot = { rejectedBy: [] };
  u.bot.state = 'done';
  u.joinedAt = Date.now();
  H.logEv(u, 'group approved');
  if (H.db.mode === 'prod' && !g.sandbox) {
    // wa.dmInvite (called by server.js) already sends the real invite link
    await send(u, L(u, `🎉 Good news! *${g.name}* said YES. Tap the invite link I am sending you to join the WhatsApp group.`, `🎉 Berita baik! *${g.name}* bersetuju. Tekan pautan jemputan yang saya hantar untuk menyertai kumpulan WhatsApp.`));
  } else {
    H.join(g, u.id); // simulator: add them straight away
    await send(u, L(u, `🎉 Good news! *${g.name}* said YES. You are now in the group. Open the group chat to meet the other families.`, `🎉 Berita baik! *${g.name}* bersetuju. Anda kini dalam kumpulan. Buka sembang kumpulan untuk bertemu keluarga lain.`));
  }
  const m0 = H.byId(g.members[0]);
  await sayInGroup(g, L(m0, `Everyone said yes, so a new family is joining. Please welcome ${u.answers.name}! 👋`, `Semua bersetuju, jadi sebuah keluarga baharu menyertai. Sila alu-alukan ${u.answers.name}! 👋`));
  g.welcomeText = H.welcome(g); // keep the match % on the status page the same as in the chat
  if (g.sandbox && !u.sim) await sayInGroup(g, H.welcome(g));
};

// ---------- step 5b: group said no (or did not answer in 48 hours) ----------
exports.declined = async (u, g) => {
  await sayInGroup(g, L(H.byId(g.members[0]), `Thank you for voting. This request is now closed.`, `Terima kasih kerana mengundi. Permintaan ini kini ditutup.`));
  if (u.sim) return; // a sample family: nobody is waiting for an answer
  u.bot.rejectedBy.push(g.id);
  u.bot.asked = null;
  await offer(u, L(u, `Sorry, *${g.name}* is not able to take a new family right now. This is not about you: groups sometimes have their own reasons. Let's find another one.`, `Maaf, *${g.name}* tidak dapat menerima keluarga baharu buat masa ini. Ini bukan kerana anda: setiap kumpulan ada sebab tersendiri. Mari cari kumpulan lain.`));
};

const groupName = id => H.db.groups.find(g => g.id === id)?.name || 'the group';

// ---------- the parent left their group ----------
exports.left = async (u, g) => {
  if (g) for (const p of H.db.polls.filter(p => !p.done && p.sandbox && p.groupId === g.id)) p.done = true;
  u.bot.state = 'choosing'; u.bot.asked = null; u.joinedAt = null;
  if (g) u.bot.rejectedBy.push(g.id);
  await offer(u, L(u, `You have left ${g ? '*' + g.name + '*' : 'your group'}.`, `Anda telah keluar dari ${g ? '*' + g.name + '*' : 'kumpulan anda'}.`));
};

// ---------- usability testing mode ----------
// Every tester gets their own 3 sample groups, so testers never fill up or change each other's groups.
// The sample families are built from the tester's own answers with small differences, then scored normally.
const near = (list, x) => { const i = list.indexOf(x); return list[i + 1] || list[i - 1]; };
function simFamily(u, name, change) {
  const a = { ...u.answers, name, phone: '', email: '', helper: false, helperName: '', helperRel: '', ...change };
  const s = { id: H.id('s'), code: 'SIM', sim: true, email: '', pw: 'x:x', role: 'parent', status: 'Grouped', step: 9, answers: a };
  H.db.users.push(s);
  return s;
}
function makeSandbox(u) {
  const a = u.answers;
  const support = near(['1', '2', '3', '4'], a.support), budget = near(['b1', 'b2', 'b3', 'b4'], a.budget);
  const hours = a.hours === 'flex' ? 'office' : 'flex', need = a.need === 'multi' ? 'autism' : 'multi';
  const plan = [
    ['Orkid', ['Aisyah', 'Mei Ling', 'Kumar'], [{}, { support }, { budget }]],
    ['Melati', ['Farah', 'Wong', 'Devi'], [{ support }, { hours }, { budget, h4: !a.h4 }]],
    ['Kenanga', ['Hafiz', 'Siti', 'Azlan'], [{ need, budget }, { hours, support }, { support, budget, h2: !a.h2 }]],
  ];
  for (const [n, names, ch] of plan) {
    const ms = names.map((x, i) => simFamily(u, x, ch[i]));
    const g = { id: H.id('g'), name: L(u, 'Group ', 'Kumpulan ') + n, sandbox: u.id, members: ms.map(m => m.id), joined: ms.map(m => m.id), invites: {}, welcomed: true, hold: null, created: Date.now() };
    ms.forEach(m => { m.groupId = g.id; });
    g.welcomeText = H.welcome(g);
    H.db.groups.push(g);
  }
}
// Runs every 2 seconds. Sample members vote Yes one at a time; 10 s after a tester joins, another family asks to join.
exports.simTick = async () => {
  let changed = false;
  for (const p of H.db.polls.filter(p => p.sandbox && !p.done)) {
    const g = H.db.groups.find(x => x.id === p.groupId);
    if (Date.now() - p.created < 3000) continue;
    const m = g.members.find(i => H.byId(i).sim && !(i in p.votes));
    if (m) { p.votes[m] = true; changed = true; await H.resolvePoll(p); }
  }
  for (const u of H.db.users.filter(u => u.bot?.test && u.joinedAt && !u.bot.asked2 && Date.now() - u.joinedAt > 10000)) {
    const g = H.db.groups.find(x => x.id === u.groupId);
    if (!g || g.hold) continue;
    const s = simFamily(u, 'Noraini', { support: near(['1', '2', '3', '4'], u.answers.support) });
    s.status = 'Pending Consent';
    const p = { id: H.id('p'), groupId: g.id, userId: s.id, rule: 'unanimous', votes: {}, created: Date.now(), reminded: true, done: false, via: 'bot', sandbox: true,
      info: { age: ({ y: '18–25', a: '26+' })[s.answers.age], km: 0, score: Math.min(...g.members.map(i => H.score(s.answers, H.byId(i).answers))) } };
    p.text = askText(p.info, u);
    H.db.polls.push(p); g.hold = s.id; u.bot.asked2 = true; changed = true;
    await askGroup(p, g);
    H.logEv(u, 'vote request shown');
  }
  return changed;
};

// ---------- demo data for the simulator ----------
// Starts from the normal Batu Pahat seed, then frees some families so the bot has someone to talk to:
//   Group 1 gets an open seat (Siti leaves), Lim's old pending request is cancelled.
//   Try: Lim (West side) -> sees Group 2 and Group 1. Siti -> sees Group 1. Noraini (Far north) -> no group fits.
exports.seedDemo = () => {
  H.seed();
  H.db.chats = [];
  const g1 = H.db.groups[0], g2 = H.db.groups[1];
  const siti = H.db.users.find(u => u.answers.name === 'Siti');
  const lim = H.db.users.find(u => u.answers.name === 'Lim');
  g1.members = g1.members.filter(x => x !== siti.id); g1.joined = g1.joined.filter(x => x !== siti.id); delete g1.invites[siti.id];
  siti.status = 'Available'; siti.groupId = null;
  H.db.polls = []; g2.hold = null; lim.status = 'Available'; lim.groupId = null;
  H.save();
};

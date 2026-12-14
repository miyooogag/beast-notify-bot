const crypto = require('crypto');
const { Telegraf, Markup } = require('telegraf');
const { createClient } = require('@supabase/supabase-js');
const sharp = require('sharp');

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error('TELEGRAM_BOT_TOKEN belum diisi');
  process.exit(1);
}

const ADMIN_USERNAME = (process.env.ADMIN_TELEGRAM_USERNAME || 'Miyoooo7b').replace(/^@/, '').toLowerCase();
const ADMIN_ID = process.env.ADMIN_TELEGRAM_ID ? String(process.env.ADMIN_TELEGRAM_ID) : '';
const STORE_URL = process.env.STORE_URL || 'https://beast-store-ruddy.vercel.app';

const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;

const bot = new Telegraf(token);

const DEFAULT_WELCOME = [
  '⚡━━━ SELAMAT DATANG DI BEAST STORE ━━━⚡',
  '',
  'Halo {name}, selamat datang di grup BEAST STORE 🔥',
  'Di sini kamu bisa lihat pricelist APK premium, tanya stock, dan order langsung ke admin.',
  '',
  '📋 Tekan Daftar List buat lihat semua list, lalu ketik nama itemnya buat lihat pricelist.',
  '📦 Tekan Order, pilih varian yang mau dibeli, lalu pilih jumlahnya (tekan angka 1-5). Tidak perlu isi format.',
  '📣 Tekan Panggil Admin buat manggil Admin Max.',
  'Ketik nama produk buat lihat harga langsung, contoh: capcut, canva, netflix, yt',
  '',
  '★ Tanyakan stock sebelum order',
  '★ Order wajib sabar, jangan rush admin',
  '★ Pembayaran DANA',
  '★ Wajib screenshot done',
  '',
  '⚔ GAS ORDER, NO RIBET ⚔',
].join('\n');

let state = {
  welcomeEnabled: true,
  welcomeText: DEFAULT_WELCOME,
  welcomePhoto: '',
  startPhoto: 'https://raw.githubusercontent.com/miyooogag/beast-notify-bot/main/start.jpg',
  groups: {}, // chatId -> title
  pricelist: {},
  orders: [],
  stock: [], // [{id, name, shelfDays?, expiryDate?, items: [{id, text, addedAt, shelfDays, expiresAt}]}]
  stockHidden: [], // [stockKey varian] slot stok yang dihapus owner, biar tidak muncul lagi walau pricelistnya masih ada
  botMessages: {}, // chatId -> [messageId pesan menu bot terakhir, buat auto-clean]
  adminId: '',
};
const pending = new Map(); // ownerId -> {type, data}

function stateRowId() {
  const hex = crypto.createHash('sha256').update('beast-notify-bot-state').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function loadState() {
  if (!supabase) return;
  try {
    const { data } = await supabase
      .from('beast_products')
      .select('description')
      .eq('id', stateRowId())
      .maybeSingle();
    if (data?.description) {
      const parsed = JSON.parse(data.description);
      state = { ...state, ...parsed, groups: parsed.groups || {}, pricelist: parsed.pricelist || {}, orders: Array.isArray(parsed.orders) ? parsed.orders.slice(-100) : [], stock: Array.isArray(parsed.stock) ? parsed.stock.filter((p) => p && p.id && p.name && Array.isArray(p.items)) : [], stockHidden: Array.isArray(parsed.stockHidden) ? parsed.stockHidden.filter((x) => typeof x === 'string' && x) : [], botMessages: parsed.botMessages && typeof parsed.botMessages === 'object' ? parsed.botMessages : {}, adminId: parsed.adminId ? String(parsed.adminId) : '', startPhoto: parsed.startPhoto || state.startPhoto };
      const mergedStock = mergeDuplicateStock();
      const expiredOnLoad = purgeExpiredStock();
      if (mergedStock || expiredOnLoad) await saveState();
    }
  } catch (error) {
    console.error('loadState gagal', error.message);
  }
}

async function saveState() {
  if (!supabase) return;
  try {
    await supabase.from('beast_products').upsert({
      id: stateRowId(),
      name: '__bot__:beast-notify',
      price: null,
      description: JSON.stringify(state),
      image_url: null,
      sort_order: 9997,
      active: false,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'id' });
  } catch (error) {
    console.error('saveState gagal', error.message);
  }
}

function adminChatId() {
  return state.adminId ? String(state.adminId) : (ADMIN_ID || '');
}
async function rememberOwner(ctx) {
  if (!isOwner(ctx) || !ctx.from || !ctx.from.id) return false;
  const id = String(ctx.from.id);
  if (String(state.adminId || '') === id) return false;
  state.adminId = id;
  await saveState();
  scheduleExpiryNotice();
  console.log('adminId owner tersimpan dari interaksi bot');
  return true;
}
bot.use(async (ctx, next) => {
  try {
    ctx.state.adminIdJustSaved = await rememberOwner(ctx);
  } catch (error) {
    console.error('rememberOwner gagal', error.message);
  }
  return next();
});
function isOwner(ctx) {
  if (!ctx.from) return false;
  if (ADMIN_ID && String(ctx.from.id) === ADMIN_ID) return true;
  return (ctx.from.username || '').toLowerCase() === ADMIN_USERNAME;
}

function isPrivate(ctx) {
  return ctx.chat?.type === 'private';
}

// ===== Tombol navigasi: setiap menu/submenu ada Kembali =====
// ⬅️ Kembali selalu ke menu sebelumnya; 🏠 Menu Utama ditambah bila
// menu sebelumnya bukan menu utama. Menekan tombol navigasi membatalkan
// input yang lagi ditunggu bot (pending), biar teks berikutnya tidak
// nyangkut jadi isi stok/pricelist/order.
function backRow(backData = 'main:menu', includeMain = true) {
  const row = [Markup.button.callback('⬅️ Kembali', backData)];
  if (includeMain && backData !== 'main:menu') {
    row.push(Markup.button.callback('🏠 Menu Utama', 'main:menu'));
  }
  return row;
}
function navMarkup(backData = 'main:menu') {
  return Markup.inlineKeyboard([backRow(backData)]);
}
function ownerNavMarkup(backData = 'own:menu') {
  const row = [Markup.button.callback('⬅️ Kembali', backData)];
  if (backData !== 'own:menu') row.push(Markup.button.callback('👑 Panel Owner', 'own:menu'));
  return Markup.inlineKeyboard([row, [Markup.button.callback('🏠 Menu Utama', 'main:menu')]]);
}
function clearPending(ctx) {
  if (!ctx.from) return;
  pending.delete(String(ctx.from.id));
  pending.delete('order:' + ctx.from.id);
}
function mainMenuText() {
  return '⚡ BEAST STORE ⚡\n📋 Tekan Daftar List buat lihat semua list, lalu ketik nama itemnya buat lihat pricelist.\n📦 Tekan Order, pilih varian yang mau dibeli, lalu pilih jumlahnya (tekan angka 1-5). Tidak perlu isi format.\n📣 Tekan Panggil Admin buat manggil Admin Max.\nKetik nama produk buat lihat harga langsung, contoh: capcut, canva, netflix, yt';
}

function rememberGroup(ctx) {
  if (!ctx.chat || ctx.chat.type === 'private') return;
  const id = String(ctx.chat.id);
  const title = ctx.chat.title || ctx.chat.username || id;
  if (state.groups[id] !== title) {
    state.groups[id] = title;
    saveState();
  }
}

// ===== Auto-clean pesan bot (chat tidak penuh) =====
// Pesan/menu bot terakhir di tiap chat diingat; saat bot mengirim pesan/menu
// baru di chat yang sama, pesan bot sebelumnya dihapus otomatis.
// Pesan penting TIDAK pernah dihapus dan tidak memicu penghapusan:
// order masuk ke admin, bukti pembayaran, QR pembayaran, barang ke pembeli,
// panggilan admin, dan tombol moderasi/order admin.
// Kiriman langsung bot.telegram.sendMessage/sendPhoto (order ke admin, bukti
// pembayaran, QR, barang) memang tidak lewat sini, jadi selalu aman.
// Beberapa pesan dalam satu aksi (mis. bantuan order + format kosong) dianggap
// satu batch: tidak saling menghapus, batch berikutnya yang menghapus semuanya.
// ID pesan terakhir persisten di state, jadi setelah restart/deploy pesan
// menu lama tetap terhapus saat bot mengirim pesan baru.
// ID pesan menu bot terakhir disimpan di state (persisten), jadi auto-clean
// tetap jalan walau bot habis restart/deploy.
function lastBotMessages() {
  if (!state.botMessages || typeof state.botMessages !== 'object') state.botMessages = {};
  return state.botMessages;
}

function isImportantBotMessage(text, extra) {
  const buttons = extra?.reply_markup?.inline_keyboard?.flat() || [];
  if (buttons.some((b) => /^(mod:|order:(process|send|done|cancel):)/.test(b.callback_data || ''))) return true;
  const t = String(text || '');
  // Hanya pesan yang memang harus tetap ada. Konfirmasi status (selesai/
  // dibatalkan/dalam proses/stok kosong/bukti diterima) TIDAK penting:
  // pesan berikutnya menghapusnya, jadi chat owner tidak menumpuk dobel.
  return /ORDER BARU #|BUKTI PEMBAYARAN|FOTO DARI PEMBELI|PANGGILAN ADMIN|order baru yang belum diteruskan|🔑 Account (kamu|yang terkirim)/i.test(t);
}

async function trackCleanMessage(ctx, chatId, sent) {
  if (!sent?.message_id) return sent;
  const key = String(chatId);
  const store = lastBotMessages();
  if (!ctx.state.cleanBatchStarted) {
    ctx.state.cleanBatchStarted = true;
    const previous = store[key] || [];
    store[key] = [];
    // Hapus pesan bot sebelumnya setelah pesan baru berhasil terkirim,
    // supaya kalau kiriman baru gagal, pesan lama tidak ikut hilang.
    await Promise.all(previous
      .filter((id) => id !== sent.message_id)
      .map((id) => bot.telegram.deleteMessage(chatId, id).catch(() => {})));
  }
  const current = store[key] || [];
  current.push(sent.message_id);
  store[key] = current.slice(-10);
  // Batasi ingatan chat biar state tidak membengkak.
  const chatIds = Object.keys(store);
  if (chatIds.length > 30) for (const old of chatIds.slice(0, chatIds.length - 30)) delete store[old];
  await saveState();
  return sent;
}

// Kirim pesan menu ke chat lain (mis. Panel Owner ke DM saat /owner di grup)
// dengan auto-clean yang sama di chat tujuan.
async function sendCleanMessage(ctx, chatId, text, extra) {
  const sent = await bot.telegram.sendMessage(chatId, text, extra);
  if (isImportantBotMessage(text, extra)) return sent;
  return trackCleanMessage(ctx, chatId, sent);
}

bot.use(async (ctx, next) => {
  if (ctx.chat && typeof ctx.reply === 'function') {
    ctx.state = ctx.state || {};
    const originalReply = ctx.reply.bind(ctx);
    const originalReplyWithPhoto = typeof ctx.replyWithPhoto === 'function' ? ctx.replyWithPhoto.bind(ctx) : null;
    ctx.reply = async (text, extra) => {
      const sent = await originalReply(text, extra);
      if (isImportantBotMessage(text, extra)) return sent;
      return trackCleanMessage(ctx, ctx.chat.id, sent);
    };
    if (originalReplyWithPhoto) {
      ctx.replyWithPhoto = async (photo, extra) => {
        const sent = await originalReplyWithPhoto(photo, extra);
        if (isImportantBotMessage(extra?.caption, extra)) return sent;
        return trackCleanMessage(ctx, ctx.chat.id, sent);
      };
    }
  }
  return next();
});
// ===== akhir auto-clean =====

// ===== Anti-spam + moderasi grup (khusus owner) =====
const spamHits = new Map(); // "chatId:userId" -> [timestamps]
const spamWarned = new Set();
const ALLOWED_MENTIONS = ['@beast_store_id_bot', '@mofu_boba_bot'];

function isSpamText(text) {
  const t = String(text || '');
  const lower = t.toLowerCase();
  if (lower.includes('beast-store-ruddy.vercel.app')) return false;
  if (/\b(bot\s*job|sewa\s*tele|sewa\s*telegram|gacor|judi|slot\s*gacor|pinjol|investasi\s*bodong)\b/i.test(t)) return true;
  const mentions = lower.match(/@[a-z0-9_]*bot\b/g) || [];
  if (mentions.some((m) => !ALLOWED_MENTIONS.includes(m))) return true;
  if (/(https?:\/\/|t\.me\/|wa\.me\/|bit\.ly\/|tinyurl\.com\/)/i.test(t)) return true;
  return false;
}

function modMarkup(chatId, userId, messageId) {
  return Markup.inlineKeyboard([[
    Markup.button.callback('👢 Kick', `mod:kick:${chatId}:${userId}:${messageId || 0}`),
    Markup.button.callback('🔇 Mute 1 jam', `mod:mute:${chatId}:${userId}:${messageId || 0}`),
    Markup.button.callback('🗑️ Hapus Pesan', `mod:del:${chatId}:${userId}:${messageId || 0}`),
  ]]);
}

async function canModerate(chatId, userId) {
  try {
    const member = await bot.telegram.getChatMember(chatId, userId);
    if (member.status === 'creator' || member.status === 'administrator') return 'Orang itu admin grup, bot tidak bisa menindak admin.';
    if (member.user?.is_bot && String(userId) === String(bot.botInfo?.id)) return 'Itu bot ini sendiri.';
  } catch {}
  return '';
}

async function doKick(chatId, userId) {
  await bot.telegram.banChatMember(chatId, userId);
  await bot.telegram.unbanChatMember(chatId, userId, { only_if_banned: true }).catch(() => {});
}

async function handleSpam(ctx, text) {
  if (!ctx.chat || ctx.chat.type === 'private' || !ctx.from) return false;
  if (isOwner(ctx)) return false;
  if (!isSpamText(text)) return false;
  const chatId = ctx.chat.id;
  const userId = ctx.from.id;
  const key = `${chatId}:${userId}`;
  const now = Date.now();
  const hits = (spamHits.get(key) || []).filter((ts) => now - ts < 60_000);
  hits.push(now);
  spamHits.set(key, hits);
  await ctx.deleteMessage().catch(() => {});
  const who = ctx.from.username ? `@${ctx.from.username}` : (ctx.from.first_name || 'member');
  if (hits.length >= 3) {
    spamHits.delete(key);
    spamWarned.delete(key);
    const blocked = await canModerate(chatId, userId);
    if (blocked) {
      await ctx.reply(`🚫 Spam dari ${who} sudah dihapus. ${blocked}`, modMarkup(chatId, userId, 0)).catch(() => {});
    } else {
      try {
        await doKick(chatId, userId);
        await ctx.reply(`🚫 ${who} dikeluarkan otomatis karena spam promosi 3x. Grup ini khusus BEAST STORE ya.`).catch(() => {});
        await bot.telegram.sendMessage(adminChatId() || `@${ADMIN_USERNAME}`,
          `🚫 Anti-spam Vanx: ${who} dikeluarkan otomatis dari grup ${ctx.chat.title || ''} karena spam promosi 3x dalam 1 menit.`).catch(() => {});
      } catch {
        await ctx.reply(`🚫 Spam dari ${who} sudah dihapus, tapi bot gagal mengeluarkan dia. Pastikan bot admin dengan izin Ban members. Owner bisa klik tombol ini:`,
          modMarkup(chatId, userId, 0)).catch(() => {});
      }
    }
    return true;
  }
  if (!spamWarned.has(key)) {
    spamWarned.add(key);
    setTimeout(() => spamWarned.delete(key), 10 * 60_000);
    await ctx.reply(`⚠️ ${who}, dilarang spam promosi/link bot lain di grup BEAST STORE. Pesanmu dihapus. Spam lagi bisa dikeluarkan otomatis.`,
      modMarkup(chatId, userId, ctx.message.message_id)).catch(() => {});
  }
  return true;
}

async function handleModCallback(ctx, data) {
  if (!isOwner(ctx)) {
    await ctx.answerCbQuery('Tombol ini khusus owner.', { show_alert: true }).catch(() => {});
    return true;
  }
  const [, action, chatIdRaw, userIdRaw, messageIdRaw] = data.split(':');
  const chatId = Number(chatIdRaw);
  const userId = Number(userIdRaw);
  const messageId = Number(messageIdRaw);
  await ctx.answerCbQuery().catch(() => {});
  try {
    if (action === 'del') {
      if (messageId) await bot.telegram.deleteMessage(chatId, messageId).catch(() => {});
      await ctx.reply('🗑️ Pesan spam sudah dihapus.').catch(() => {});
      return true;
    }
    const blocked = await canModerate(chatId, userId);
    if (blocked) { await ctx.reply(blocked).catch(() => {}); return true; }
    if (action === 'kick') {
      await doKick(chatId, userId);
      await ctx.reply('👢 Sudah dikeluarkan dari grup. Dia masih bisa join lagi lewat link undangan.').catch(() => {});
    } else if (action === 'mute') {
      await bot.telegram.restrictChatMember(chatId, userId, {
        permissions: { can_send_messages: false },
        until_date: Math.floor(Date.now() / 1000) + 3600,
      });
      await ctx.reply('🔇 Sudah dibisukan 1 jam.').catch(() => {});
    }
  } catch {
    await ctx.reply('Gagal. Pastikan bot admin grup dengan izin Delete messages + Ban/restrict members.').catch(() => {});
  }
  return true;
}
// ===== akhir anti-spam =====

function rupiah(value) {
  if (value === null || value === undefined) return 'Tanya admin';
  return `Rp${Number(value).toLocaleString('id-ID')}`;
}

const CATEGORIES = [
  ['Streaming', /neflix|netflix|disney|prime|hbo|iqiyi|viu|loklok|wetv|vidio|youtube|youku|bstation/i],
  ['Editing', /capcut|alight|picsart|canva/i],
  ['Musik', /apple music|spotify/i],
  ['Belajar', /duolingo/i],
  ['AI', /chatgpt|gpt/i],
  ['Jasa', /jasa/i],
];

function categoryOf(name) {
  for (const [category, pattern] of CATEGORIES) {
    if (pattern.test(name)) return category;
  }
  return 'Lainnya';
}

let catalogCache = { at: 0, products: [] };

async function getCatalog() {
  if (Date.now() - catalogCache.at < 60_000 && catalogCache.products.length) {
    return catalogCache.products;
  }
  try {
    const response = await fetch(`${STORE_URL}/api/store`);
    if (response.ok) {
      const data = await response.json();
      const result = (data.products || [])
        .filter((product) => product.active !== false && !product.name.startsWith('__'))
        .map((product) => ({
          ...product,
          variants: (product.variants || [])
            .filter((variant) => variant.active !== false)
            .sort((a, b) => (a.price ?? Number.MAX_SAFE_INTEGER) - (b.price ?? Number.MAX_SAFE_INTEGER)),
        }));
      if (result.length) {
        catalogCache = { at: Date.now(), products: result };
        return result;
      }
    }
  } catch (error) {
    console.error('Ambil katalog web gagal', error.message);
  }
  if (!supabase) return catalogCache.products;
  const { data: products, error } = await supabase
    .from('beast_products')
    .select('id,name,description,price,sort_order,active')
    .eq('active', true)
    .order('sort_order', { ascending: true });
  if (error || !products) return catalogCache.products;
  const visible = products.filter((product) => !product.name.startsWith('__'));
  const { data: variants } = await supabase
    .from('beast_product_variants')
    .select('id,product_id,name,price,sort_order,active')
    .eq('active', true);
  const byProduct = new Map();
  for (const variant of variants || []) {
    if (!byProduct.has(variant.product_id)) byProduct.set(variant.product_id, []);
    byProduct.get(variant.product_id).push(variant);
  }
  const result = visible.map((product) => ({
    ...product,
    variants: (byProduct.get(product.id) || []).sort(
      (a, b) => (a.price ?? Number.MAX_SAFE_INTEGER) - (b.price ?? Number.MAX_SAFE_INTEGER),
    ),
  }));
  catalogCache = { at: Date.now(), products: result };
  return result;
}

function productText(product) {
  if (product.customText) return `⚡━━━ PRICELIST ${product.name.toUpperCase()} ━━━⚡\n\n${product.customText}`;
  const lines = [`⚡ ${product.name.toUpperCase()} ⚡`, ''];
  if (product.variants.length) {
    for (const variant of product.variants) {
      lines.push(`◆ ${variant.name} — ${rupiah(variant.price)}`);
    }
  } else {
    lines.push(`◆ ${rupiah(product.price)}`);
  }
  lines.push('', 'Tanyakan stock dulu sebelum order ya.');
  return lines.join('\n');
}

function categoryText(category, products) {
  const lines = [`⚡━━━ PRICELIST ${category.toUpperCase()} ━━━⚡`, ''];
  for (const product of products) {
    lines.push(`★ ${product.name}`);
    for (const variant of product.variants) {
      lines.push(`◆ ${variant.name} — ${rupiah(variant.price)}`);
    }
    lines.push('');
  }
  lines.push('Tanyakan stock dulu sebelum order ya.');
  return lines.join('\n').trim();
}

function pricelistCategories() {
  return Object.keys(state.pricelist || {});
}

function pricelistMarkup(ctx) {
  const categories = pricelistCategories();
  const rows = [];
  for (let i = 0; i < categories.length; i += 2) {
    rows.push(categories.slice(i, i + 2).map((category) =>
      Markup.button.callback(`⚡ ${category}`, `pl:${category}`)));
  }
  rows.push(backRow('main:menu'));
  if (ctx && isOwner(ctx)) rows.push([Markup.button.callback('👑 Panel Owner', 'own:menu')]);
  return Markup.inlineKeyboard(rows);
}

function pricelistMenuText() {
  if (!pricelistCategories().length) return '⚡━━━ PRICELIST BEAST STORE ━━━⚡\nPricelist lagi disiapkan admin, tanya stock langsung ke admin ya.';
  return '⚡━━━ PRICELIST BEAST STORE ━━━⚡\nPilih kategori:';
}

const LIST_ITEMS = [
  'aiodrama', 'am', 'amazon', 'apple music', 'apple tv', 'bstation', 'canva', 'cc', 'crunchyroll',
  'dazzcam', 'disney', 'dramabox', 'dramawave', 'duolingo', 'filmkita', 'fizzo novel', 'gemini', 'getcontact',
  'goodnotes', 'gpt', 'hbo', 'humata', 'ibis paint', 'iqiyi', 'lightroom', 'llovepdf', 'loklok', 'meitu',
  'melolo', 'moviebox', 'netflix', 'nokos', 'oldroll', 'pay', 'prime video',
  'rcti', 'reelshort', 'remini', 'scribd', 'shortmax', 'spo', 'strava', 'sunshiroll', 'vidio', 'viki',
  'vision+', 'viu', 'wetv', 'wibuku', 'wink', 'wps', 'youku', 'yt', 'zoom',
];

const LIST_ALIASES = {
  cc: 'capcut',
  yt: 'youtube',
  am: 'am',
  spo: 'spotify',
  gpt: 'gpt',
  n: 'netflix',
  d: 'disney',
  b: 'bstation',
  p: 'pididi',
};

function listText() {
  return [
    '⚡━━━ DAFTAR LIST BEAST STORE ━━━⚡',
    '',
    'Berikut daftar list yang tersedia:',
    '',
    ...LIST_ITEMS.map((item) => '- ' + item),
    '',
    'Silakan ketik nama list untuk melihat detailnya.',    '',    '📣 Kalau APK-nya ga ada di list atau listnya belum dibikin, tanya admin ya — tekan tombol Tanya Admin di bawah.',
  ].join('\n');
}

function askAdminMarkup(backData = 'main:menu') {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📣 Tanya Admin', 'call:admin')],
    backRow(backData),
  ]);
}

function listUnavailableText(item) {
  return ['✅ List ' + item + ' tersedia di BEAST STORE.', '', 'Pricelist-nya lagi disiapkan admin. Silakan tanya stock & harga ke admin ya 🙏', '', '📣 Kalau APK-nya ga ada di list atau listnya belum dibikin, tanya admin ya — tekan tombol Tanya Admin di bawah.'].join('\n');
}

async function findListProduct(item) {
  const target = LIST_ALIASES[item] || item;
  if (target.length <= 1) {
    const category = pricelistCategories().find((name) => name.toLowerCase() === target);
    return category ? { name: category, customText: state.pricelist[category], variants: [] } : null;
  }
  return findProduct(target);
}

function ownerPricelistMarkup() {
  const rows = pricelistCategories().map((category) => [
    Markup.button.callback(`✏️ ${category}`, `own:pl-edit:${category}`),
    Markup.button.callback('🗑️ Hapus', `own:pl-del:${category}`),
  ]);
  rows.push([Markup.button.callback('➕ Kategori Baru', 'own:pl-new')]);
  if (pricelistCategories().length) rows.push([Markup.button.callback('🗑️ Hapus Semua Pricelist', 'own:pl-clear')]);
  rows.push(backRow('own:menu'));
  return Markup.inlineKeyboard(rows);
}


// ===== Stok barang otomatis =====
// Masa aktif stok: tiap item stok punya expiresAt. Owner bisa pilih
// masa aktif (dihitung bot dari tanggal masuk, mis. 7 hari / 1 bulan /
// 1 tahun) ATAU masukkan tanggal kadaluarsa langsung (mis. 1 Oktober
// 2027) lewat tombol 📅 Tanggal Kadaluarsa. Item yang lewat otomatis
// dihapus dari data bot, tidak pernah dikirim ke pembeli, dan owner
// dapat notif. Item lama tanpa expiresAt tidak kadaluarsa (aman buat
// stok yang sudah ada sebelum fitur ini), sampai owner mengatur masa
// aktif produknya di Panel Owner › Stok Barang › produk › Masa Aktif.
const DAY_MS = 24 * 60 * 60 * 1000;
const SHELF_CHOICES = [1, 7, 14, 30, 90, 365];
function shelfLabel(days) {
  const d = Number(days);
  if (!Number.isFinite(d) || d <= 0) return 'Tanpa kadaluarsa';
  if (d === 1) return '1 hari';
  if (d === 7) return '7 hari';
  if (d === 14) return '14 hari';
  if (d === 30) return '1 bulan';
  if (d === 90) return '3 bulan';
  if (d === 365) return '1 tahun';
  return d + ' hari';
}
// Baca masa aktif yang ditulis owner: "7 hari", "2 minggu", "1 bulan",
// "1 tahun", "7d", "1b", "45" (hari), "tanpa" = tanpa kadaluarsa.
function parseShelfDays(text) {
  const t = String(text || '').trim().toLowerCase();
  if (/^(tanpa|tidak ada|nggak ada|ga ada|none|selamanya|0)$/.test(t)) return 0;
  const m = t.match(/^(\d+)\s*(hari|d|minggu|w|bulan|b|tahun|y)?$/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unit = m[2] || 'hari';
  const mult = unit === 'minggu' || unit === 'w' ? 7 : unit === 'bulan' || unit === 'b' ? 30 : unit === 'tahun' || unit === 'y' ? 365 : 1;
  const days = n * mult;
  return days > 0 && days <= 3650 ? days : null;
}
// Baca tanggal kadaluarsa yang ditulis owner langsung, contoh:
// "1 Oktober 2027", "1 Okt 2027", "01/10/2027", "1-10-2027",
// "2027-10-01", atau "1 Oktober" (tahun ini, atau tahun depan kalau
// tanggalnya tahun ini sudah lewat). Stok berlaku sampai akhir hari
// tanggal itu (WIB), lewat itu otomatis dihapus.
// Balik: { expiresAt } kalau kebaca & belum lewat, { past: true }
// kalau tanggalnya sudah lewat, null kalau tidak kebaca.
const MONTHS_ID = {
  jan: 1, januari: 1, feb: 2, februari: 2, mar: 3, maret: 3,
  apr: 4, april: 4, mei: 5, jun: 6, juni: 6, jul: 7, juli: 7,
  agu: 8, ags: 8, agustus: 8, sep: 9, sept: 9, september: 9,
  okt: 10, oktober: 10, nov: 11, november: 11, des: 12, desember: 12,
};
function parseExpiryDate(text, now = Date.now()) {
  let t = String(text || '').trim().toLowerCase()
    .replace(/^(kadaluarsa|expired|exp|sampai|tgl|tanggal)\s*[:\-]?\s+/, '');
  let day = null; let month = null; let year = null;
  let m = t.match(/^(\d{1,2})\s+([a-z]+)\.?(?:\s+(\d{4}))?$/);
  if (m && MONTHS_ID[m[2]]) { day = +m[1]; month = MONTHS_ID[m[2]]; year = m[3] ? +m[3] : null; }
  if (day === null && (m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) { year = +m[1]; month = +m[2]; day = +m[3]; }
  if (day === null && (m = t.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/))) {
    day = +m[1]; month = +m[2]; year = +m[3] < 100 ? 2000 + (+m[3]) : +m[3];
  }
  if (day === null || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const explicitYear = year !== null;
  if (!explicitYear) {
    year = Number(new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: 'Asia/Jakarta' }).format(new Date(now)));
  }
  // Akhir hari tanggal itu di WIB (UTC+7) = 16:59:59 UTC.
  const expiryMs = (y) => Date.UTC(y, month - 1, day, 16, 59, 59);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  let ms = expiryMs(year);
  if (ms <= now) {
    if (explicitYear) return { past: true };
    ms = expiryMs(year + 1);
  }
  if (ms - now > 10 * 365 * DAY_MS) return null;
  return { expiresAt: new Date(ms).toISOString() };
}
// Tebak masa aktif dari nama varian: "AM private 1 tahun" -> 365,
// "CapCut privat 7 hari" -> 7, "Duolingo 1 bulan" -> 30.
function shelfDaysFromName(name) {
  const norm = stockNorm(name);
  const m = norm.match(/\b(\d+)\s+(hari|minggu|bulan|tahun)\b/);
  if (!m) return null;
  return parseShelfDays(m[1] + ' ' + m[2]);
}
// Masa aktif bawaan produk: yang diatur owner (shelfDays, 0 = tanpa
// kadaluarsa), atau tebakan dari nama varian, atau tanpa kadaluarsa.
function productShelfDays(p) {
  if (p && p.shelfDays !== undefined && p.shelfDays !== null && Number.isFinite(Number(p.shelfDays))) return Number(p.shelfDays);
  const fromName = shelfDaysFromName(p?.name);
  return fromName === null ? 0 : fromName;
}
// Tanggal kadaluarsa bawaan produk (diatur owner mode 'set'), kalau
// ada dan belum lewat. Stok berikutnya ikut tanggal ini.
function productExpiryDate(p) {
  if (!p?.expiryDate) return null;
  const t = new Date(p.expiryDate).getTime();
  return Number.isFinite(t) && t > Date.now() ? p.expiryDate : null;
}
function shelfButtonLabel(p) {
  const date = productExpiryDate(p);
  return date ? '📅 Kadaluarsa: ' + formatExpiryDate(date) : '⏳ Masa Aktif Stok: ' + shelfLabel(productShelfDays(p));
}
function formatExpiryDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });
}
function nearestExpiry(p) {
  let best = null;
  for (const item of p?.items || []) {
    if (!item.expiresAt) continue;
    const t = new Date(item.expiresAt).getTime();
    if (Number.isFinite(t) && (best === null || t < best)) best = t;
  }
  return best;
}
let expiryNoticeQueue = []; // [{name, count}]
let expiryFlushTimer = null;
function scheduleExpiryNotice() {
  if (expiryFlushTimer) return;
  expiryFlushTimer = setTimeout(() => { expiryFlushTimer = null; flushExpiryNotices().catch(() => {}); }, 1000);
  if (expiryFlushTimer.unref) expiryFlushTimer.unref();
}
async function flushExpiryNotices() {
  if (!expiryNoticeQueue.length) return;
  const target = adminChatId();
  if (!target) return; // owner belum dikenal, notif ditahan sampai ada DM owner
  const queue = expiryNoticeQueue;
  expiryNoticeQueue = [];
  const total = queue.reduce((sum, x) => sum + x.count, 0);
  const lines = ['⏳ STOK KADALUARSA DIHAPUS OTOMATIS', '',
    total + ' account stok lewat masa aktifnya, sudah dihapus dari bot dan tidak akan dikirim ke pembeli:', ''];
  for (const x of queue) lines.push('• ' + x.name + ' — ' + x.count + ' account');
  lines.push('', 'Cek/isi stok lagi di Panel Owner › 🗃️ Stok Barang.');
  try {
    await bot.telegram.sendMessage(target, lines.join('\n'));
    await saveState();
  } catch (error) {
    expiryNoticeQueue = queue.concat(expiryNoticeQueue);
    console.error('Gagal mengirim notif stok kadaluarsa ke owner', error.message);
  }
}
// Hapus semua item stok yang expiresAt-nya sudah lewat. Dipanggil di
// setiap akses stok (stockProducts), jadi hitungan sisa/order/kirim
// barang tidak pernah memakai stok kadaluarsa; notif owner dikirim
// menyusul (digabung, tidak spam satu-satu).
function purgeExpiredStock(now = Date.now()) {
  if (!Array.isArray(state.stock)) { state.stock = []; return 0; }
  let removed = 0;
  for (const prod of state.stock) {
    if (!prod || !Array.isArray(prod.items) || !prod.items.length) continue;
    const before = prod.items.length;
    prod.items = prod.items.filter((item) => {
      if (!item?.expiresAt) return true;
      const t = new Date(item.expiresAt).getTime();
      return !Number.isFinite(t) || t > now;
    });
    const gone = before - prod.items.length;
    if (gone > 0) {
      removed += gone;
      const queued = expiryNoticeQueue.find((x) => x.name === prod.name);
      if (queued) queued.count += gone;
      else expiryNoticeQueue.push({ name: prod.name, count: gone });
    }
  }
  if (removed > 0) scheduleExpiryNotice();
  return removed;
}
function stockProducts() {
  if (!Array.isArray(state.stock)) state.stock = [];
  purgeExpiredStock();
  return state.stock;
}
function findStockProduct(id) {
  return stockProducts().find((p) => p.id === id);
}
function stockTotal() {
  return stockProducts().reduce((sum, p) => sum + p.items.length, 0);
}
// Label tombol nama lengkap: nama boleh kepotong dikit, tapi
// keterangan sisa/harga di belakangnya harus tetap kelihatan.
function buttonLabelWithSuffix(name, suffix) {
  const tail = suffix ? ' — ' + suffix : '';
  const full = '📦 ' + name + tail;
  if (full.length <= 60) return full;
  return '📦 ' + String(name).slice(0, Math.max(10, 60 - tail.length - 3)).trim() + '…' + tail;
}
function stockMenuText() {
  const slots = variantStockSlots();
  const others = otherStockProducts(slots);
  const hiddenCount = hiddenStockKeys().size;
  const head = '👑 Panel Owner › 🗃️ Stok Barang';
  if (!slots.length && !others.length) {
    return head + '\n\nBelum ada varian/stok. Isi pricelist dulu di Panel Owner › 🧾 Edit Pricelist — tiap varian pricelist (mis. Canva Pro Member 1 hari) otomatis muncul di sini sebagai stok per varian nama lengkap + sisa-nya, tinggal tekan tombol variannya buat isi stok.' +
      '\n\nAtau tekan ➕ Tambah Produk Stok Baru buat stok manual di luar pricelist.' +
      (hiddenCount ? '\n\n🗑️ Ada ' + hiddenCount + ' slot stok yang sudah kamu hapus. Tekan ♻️ Munculkan Slot Dihapus di bawah kalau mau ditampilkan lagi.' : '');
  }
  const lines = [head, '', '🗃️ STOK PER VARIAN (sesuai tombol varian di pricelist):'];
  let lastCategory = '';
  for (const slot of slots) {
    if (slot.category !== lastCategory) { lines.push('', '★ ' + (cleanPricelistLine(slot.category) || slot.category)); lastCategory = slot.category; }
    lines.push('• ' + slot.name + (slot.price ? ' — ' + slot.price : '') + ' — sisa ' + (slot.stock ? slot.stock.items.length : 0));
  }
  if (others.length) {
    lines.push('', '📦 Stok lain (di luar pricelist):');
    for (const prod of others) lines.push('• ' + prod.name + ' — sisa ' + prod.items.length);
  }
  lines.push('', 'Total semua stok: ' + stockTotal() + ' account',
    'Tekan tombol varian di bawah buat lihat/isi/hapus stok varian itu. Buat hapus slotnya sekalian: tekan tombol variannya, lalu 🗑️ Hapus Slot / Produk Stok Ini. Stok dari tombol varian otomatis cocok ke order varian yang sama.');
  if (hiddenCount) lines.push('', '🗑️ ' + hiddenCount + ' slot stok sudah dihapus dan tidak ditampilkan. Tekan ♻️ Munculkan Slot Dihapus kalau mau ditampilkan lagi.');
  let text = lines.join('\n');
  if (text.length > 3900) text = text.slice(0, 3850) + '\n…(daftar kepanjangan, sisa tiap varian tetap kelihatan di tombolnya)';
  return text;
}
function stockMenuMarkup() {
  const slots = variantStockSlots();
  const rows = slots.slice(0, 80).map((slot) => [
    Markup.button.callback(
      buttonLabelWithSuffix(slot.name, 'sisa ' + (slot.stock ? slot.stock.items.length : 0)),
      'own:stock-var:' + slot.catIdx + ':' + slot.varIdx + ':' + variantHash(slot.label)),
  ]);
  for (const prod of otherStockProducts(slots).slice(0, 20)) {
    rows.push([Markup.button.callback(buttonLabelWithSuffix(prod.name, 'sisa ' + prod.items.length), `own:stock-view:${prod.id}`)]);
  }
  rows.push([Markup.button.callback('➕ Tambah Produk Stok Baru (manual)', 'own:stock-add')]);
  const hiddenCount = hiddenStockKeys().size;
  if (hiddenCount) rows.push([Markup.button.callback('♻️ Munculkan Slot Dihapus (' + hiddenCount + ')', 'own:stock-unhide-all')]);
  rows.push(backRow('own:menu'));
  return Markup.inlineKeyboard(rows);
}
function stockViewMarkup(p) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('➕ Tambah Stok ke Produk Ini', `own:stock-addto:${p.id}`)],
    [Markup.button.callback(shelfButtonLabel(p), `own:stock-shelf:${p.id}`)],
    [Markup.button.callback('🗑️ Hapus Stok (1)', `own:stock-del-one:${p.id}`), Markup.button.callback('🗑️ Hapus Semua Stok', `own:stock-del-all:${p.id}`)],
    [Markup.button.callback('🗑️ Hapus Slot / Produk Stok Ini', `own:stock-del-slot:${p.id}`)],
    [Markup.button.callback('⬅️ Kembali', 'own:stock-menu'), Markup.button.callback('👑 Panel Owner', 'own:menu')],
    [Markup.button.callback('🏠 Menu Utama', 'main:menu')],
  ]);
}
function stockViewText(p) {
  const isAm = stockNorm(p.name).startsWith('alight motion');
  const shelfDays = productShelfDays(p);
  const expiryDate = productExpiryDate(p);
  const nearest = nearestExpiry(p);
  const soon = p.items.filter((item) => item.expiresAt && new Date(item.expiresAt).getTime() - Date.now() <= 7 * DAY_MS).length;
  return '👑 Panel Owner › 🗃️ Stok Barang › 📦 ' + p.name +
    '\nVarian: ' + p.name +
    '\n\nSisa stok: ' + p.items.length + ' account' +
    (expiryDate
      ? '\n📅 Kadaluarsa stok: ' + formatExpiryDate(expiryDate) + ' (lewat tanggal itu stok otomatis dihapus + kamu dapat notif)'
      : '\n⏳ Masa aktif stok: ' + shelfLabel(shelfDays) + (shelfDays > 0 ? ' (dihitung dari tanggal stok masuk; lewat masa aktif otomatis dihapus + kamu dapat notif)' : '')) +
    (nearest ? '\n📅 Kadaluarsa terdekat: ' + formatExpiryDate(new Date(nearest).toISOString()) : '') +
    (soon ? '\n⚠️ ' + soon + ' account kadaluarsa dalam 7 hari ke depan.' : '') +
    (isAm ? '\n\nOrder yang cocok ke stok ini: am / aligmation / alightmation / AM private 1 tahun.' : '') +
    '\n\nIsi account tidak ditampilkan di sini biar aman (cuma owner yang bisa akses menu ini). Pas order produk ini dan kamu tekan 📦 Kirim Barang, bot kirim stok ke pembeli lalu menghapusnya dari data bot biar tidak terkirim ulang.';
}
// Pilihan masa aktif: mode 'add' = buat stok yang mau dimasukkan,
// mode 'set' = atur masa aktif produk (berlaku ke stok yang ada juga,
// dihitung dari tanggal masuknya, dan ke stok berikutnya).
function stockShelfText(p, mode) {
  const current = productShelfDays(p);
  const head = '👑 Panel Owner › 🗃️ Stok Barang › 📦 ' + p.name + ' › ⏳ Masa Aktif';
  if (mode === 'add') {
    return head + '\n\nStok ' + p.name + ' yang mau kamu masukkan masa aktifnya berapa lama?\n\nPilih masa aktifnya (bot hitung tanggal kadaluarsanya dari hari ini), atau tekan 📅 Tanggal Kadaluarsa buat masukkan tanggalnya langsung, contoh 1 Oktober 2027. Lewat kadaluarsa, stok otomatis dihapus, tidak dikirim ke pembeli, dan kamu dapat notif.';
  }
  const expiryDate = productExpiryDate(p);
  return head + '\n\n' + (expiryDate
    ? 'Stok ' + p.name + ' sekarang kadaluarsa: ' + formatExpiryDate(expiryDate) + '.'
    : 'Masa aktif stok ' + p.name + ' sekarang: ' + shelfLabel(current) + '.') +
    '\n\nPilih masa aktif baru, atau tekan 📅 Tanggal Kadaluarsa buat masukkan tanggalnya langsung, contoh 1 Oktober 2027. Ini berlaku ke stok yang sudah ada dan stok berikutnya. Yang sudah lewat kadaluarsa langsung dihapus otomatis + kamu dapat notif.';
}
function stockShelfMarkup(p, mode) {
  const current = productShelfDays(p);
  const rows = [];
  if (mode === 'add') {
    const expiryDate = productExpiryDate(p);
    rows.push([Markup.button.callback(
      expiryDate ? '📅 Sesuai Produk: kadaluarsa ' + formatExpiryDate(expiryDate) : '⏳ Sesuai Produk: ' + shelfLabel(current),
      'own:stock-shelf-add:' + p.id + ':auto')]);
  }
  const choices = SHELF_CHOICES.filter((d) => mode !== 'add' || d !== current);
  for (let i = 0; i < choices.length; i += 3) {
    rows.push(choices.slice(i, i + 3).map((d) =>
      Markup.button.callback(shelfLabel(d), 'own:stock-shelf-' + mode + ':' + p.id + ':' + d)));
  }
  rows.push([Markup.button.callback('📅 Tanggal Kadaluarsa (tulis tanggalnya)', 'own:stock-expdate:' + mode + ':' + p.id)]);
  rows.push([
    Markup.button.callback('✏️ Tulis Sendiri', 'own:stock-shelf-custom:' + mode + ':' + p.id),
    Markup.button.callback('Tanpa Kadaluarsa', 'own:stock-shelf-' + mode + ':' + p.id + ':0'),
  ]);
  rows.push([Markup.button.callback('⬅️ Kembali', 'own:stock-view:' + p.id), Markup.button.callback('👑 Panel Owner', 'own:menu')]);
  rows.push([Markup.button.callback('🏠 Menu Utama', 'main:menu')]);
  return Markup.inlineKeyboard(rows);
}
function stockAddPromptText(p, shelfDays, expiresAt = null) {
  const expiry = expiresAt
    ? '\n📅 Kadaluarsa: ' + formatExpiryDate(expiresAt) + ', lewat tanggal itu stok otomatis dihapus.'
    : shelfDays > 0
      ? '\n⏳ Masa aktif: ' + shelfLabel(shelfDays) + ' — kadaluarsa ' + formatExpiryDate(new Date(Date.now() + shelfDays * DAY_MS).toISOString()) + ', lewat itu stok otomatis dihapus.'
      : '\n⏳ Masa aktif: Tanpa kadaluarsa.';
  return '👑 Panel Owner › 🗃️ Stok Barang › 📦 ' + p.name + ' (sisa ' + p.items.length + ')' + expiry +
    '\n\nKirim account buat stok ini sekarang.\n\nBanyak account sekaligus bisa langsung tempel, 1 baris 1 account format email | link, bot pisahkan otomatis:\n\nemail1 | link1\nemail2 | link2\n\nKalau 1 account banyak baris (email, password, link), pisahkan antar-account pakai baris ---.';
}
// Atur masa aktif produk: berlaku ke stok yang ada (dihitung dari
// tanggal masuk tiap account) + stok berikutnya. Yang sudah lewat
// langsung terhapus oleh purgeExpiredStock.
// Hapus stok kadaluarsa sekarang; owner dikabari lewat balasan ini,
// jadi notif DM buat produk ini jangan dobel.
function purgeExpiredQuiet(p) {
  const queuedBefore = expiryNoticeQueue.find((x) => x.name === p.name)?.count || 0;
  const removed = purgeExpiredStock();
  const queued = expiryNoticeQueue.find((x) => x.name === p.name);
  if (queued && removed) {
    queued.count -= removed;
    if (queued.count <= queuedBefore && queuedBefore === 0) expiryNoticeQueue = expiryNoticeQueue.filter((x) => x !== queued);
    else if (queued.count < queuedBefore) queued.count = queuedBefore;
  }
  return removed;
}
async function applyProductShelf(ctx, p, shelfDays) {
  p.shelfDays = shelfDays;
  p.expiryDate = null;
  for (const item of p.items) {
    item.shelfDays = shelfDays;
    if (shelfDays > 0) {
      const added = new Date(item.addedAt || Date.now()).getTime();
      item.expiresAt = new Date((Number.isFinite(added) ? added : Date.now()) + shelfDays * DAY_MS).toISOString();
    } else {
      item.expiresAt = null;
    }
  }
  const removed = purgeExpiredQuiet(p);
  await saveState();
  return ctx.reply('⏳ Masa aktif stok ' + p.name + ' diatur: ' + shelfLabel(shelfDays) + '.' +
    (removed ? '\n🗑️ ' + removed + ' account yang sudah lewat masa aktif langsung dihapus otomatis.' : '') +
    '\n\n' + stockViewText(p), stockViewMarkup(p));
}
// Atur tanggal kadaluarsa produk langsung (mis. 1 Oktober 2027):
// berlaku ke stok yang sudah ada + stok berikutnya.
async function applyProductExpiryDate(ctx, p, expiresAt) {
  p.expiryDate = expiresAt;
  p.shelfDays = null;
  for (const item of p.items) {
    item.shelfDays = null;
    item.expiresAt = expiresAt;
  }
  const removed = purgeExpiredQuiet(p);
  await saveState();
  return ctx.reply('📅 Stok ' + p.name + ' kadaluarsa: ' + formatExpiryDate(expiresAt) + '.' +
    (removed ? '\n🗑️ ' + removed + ' account yang sudah lewat tanggal itu langsung dihapus otomatis.' : '') +
    '\n\n' + stockViewText(p), stockViewMarkup(p));
}
function parseStockItems(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  // Account banyak baris: pisahkan antar-account pakai baris --- .
  // Kalau ada pemisah ---, tiap potongan = 1 account (boleh banyak baris).
  if (/^\s*-{3,}\s*$/m.test(raw)) {
    return raw
      .split(/^\s*-{3,}\s*$/m)
      .map((chunk) => chunk.trim())
      .filter(Boolean)
      .slice(0, 100);
  }
  // Banyak account sekaligus, 1 baris = 1 account, format email | link
  // (boleh juga email | Inbox: link). Bot pisahkan otomatis per baris,
  // tidak perlu pemisah ---.
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:\d+[.)]\s*|[-•*]\s+)/, '').trim())
    .filter(Boolean);
  const isAccountLine = (line) =>
    line.includes('|') &&
    (/[^\s|]+@[^\s|]+\.[^\s|]+/.test(line) || /https?:\/\/\S+/i.test(line));
  if (lines.length >= 2 && lines.every(isAccountLine)) {
    return lines.slice(0, 100);
  }
  // Selain itu = 1 account (boleh banyak baris: email, password, link).
  return [raw];
}
function stockNorm(value) {
  const cleaned = String(value || '').replace(/\(\s*rp[^)]*\)/gi, ' ').replace(/\brp\s*[\d][\d.,]*/gi, ' ');
  let s = ' ' + normalizeName(cleaned) + ' ';
  const swaps = [
    [/\b(alight motion|alightmotion|alightmation|aligmation|aligmotion|alight|am)\b/g, 'alight motion'],
    [/\bcc\b/g, 'capcut'],
    [/\byt\b/g, 'youtube'],
    [/\bspo\b/g, 'spotify'],
    [/\bgpt\b/g, 'chatgpt'],
    [/\bnf\b/g, 'netflix'],
    [/\b(priv|privat)\b/g, 'private'],
    [/\bsharing\b/g, 'share'],
    [/\bpro\b/g, ' '],
    [/\b(\d+)y\b/g, '$1 tahun'],
    [/\b(\d+)b\b/g, '$1 bulan'],
    [/\b(\d+)w\b/g, '$1 minggu'],
    [/\b(\d+)d\b/g, '$1 hari'],
    [/\bacc s\b/g, 'account seller'],
    [/\bacc b\b/g, 'account buyer'],
  ];
  for (const [re, to] of swaps) s = s.replace(re, to);
  return s.trim().replace(/\s+/g, ' ');
}
// Nama stok baku: "am" / "aligmation" / "alightmation" saja = AM private 1 tahun
// (satu-satunya varian AM di toko), biar akses stoknya jelas dan tidak dobel.
function stockCanonicalName(name) {
  const norm = stockNorm(name);
  if (norm === 'alight motion' || norm === 'alight motion private' || norm === 'alight motion private 1 tahun' || norm === 'alight motion 1 tahun') {
    return 'AM private 1 tahun';
  }
  return String(name || '').trim();
}
function stockKey(name) {
  return stockNorm(stockCanonicalName(name));
}
// Gabungkan produk stok yang sebenarnya sama (mis. "am" dan "AM private
// 1 tahun" yang terlanjur dibuat terpisah) jadi satu, itemnya digabung.
function mergeDuplicateStock() {
  if (!Array.isArray(state.stock)) { state.stock = []; return false; }
  const byKey = new Map();
  let changed = false;
  for (const p of state.stock) {
    const canonical = stockCanonicalName(p.name);
    if (canonical !== p.name) { p.name = canonical; changed = true; }
    const key = stockKey(p.name);
    const existing = byKey.get(key);
    if (existing) {
      existing.items.push(...p.items);
      changed = true;
    } else {
      byKey.set(key, p);
    }
  }
  if (changed) state.stock = [...byKey.values()];
  return changed;
}
function stockMatchForOrder(order) {
  // Order varian tombol (mis. "Canva Head") hanya cocok ke stok varian itu
  // sendiri / stok yang lebih spesifik, BUKAN stok generik "Canva" saja,
  // biar account varian lain tidak salah terkirim.
  const target = stockKey(order.produk);
  if (!target) return null;
  const targetTokens = new Set(target.split(' '));
  let best = null;
  let second = 0;
  for (const prod of stockProducts()) {
    const name = stockKey(prod.name);
    if (!name) continue;
    const tokens = name.split(' ').filter(Boolean);
    let score = 0;
    if (name === target) score = 100;
    else if ([...targetTokens].every((t) => tokens.includes(t))) score = 90 - Math.min(9, tokens.length - targetTokens.size);
    if (!score) continue;
    if (!best || score > best.score) { second = best ? best.score : 0; best = { product: prod, score }; }
    else if (score > second) second = score;
  }
  if (!best) return null;
  if (best.score < 100 && second >= best.score) return null; // ambigu, jangan asal kirim
  return best.product;
}
// Stok untuk 1 varian pricelist: persis varian itu (atau lebih spesifik).
function stockForVariantName(name) {
  return stockMatchForOrder({ produk: name });
}
// Slot stok yang dihapus owner (Panel Owner › Stok Barang › varian ›
// 🗑️ Hapus Slot): tidak muncul lagi di Stok Barang walau variannya
// masih ada di pricelist. Bisa dimunculkan lagi dari menu Stok Barang.
function hiddenStockKeys() {
  if (!Array.isArray(state.stockHidden)) state.stockHidden = [];
  return new Set(state.stockHidden);
}
// Semua varian pricelist = slot stok nama lengkap, sisa kelihatan
// walau belum diisi (0). Satu produk stok hanya terhitung di 1 slot,
// biar sisa tidak dobel (dulu stok AM terhitung di slot "1 tahun"
// dan "Private" sekaligus).
function variantStockSlots(includeHidden = false) {
  const hidden = hiddenStockKeys();
  const seen = new Set();
  const variants = [];
  for (const variant of allPricelistVariants()) {
    const key = stockKey(variant.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    variants.push({ ...variant, key });
  }
  const claimed = new Set();
  const slots = variants.map((variant) => ({ ...variant, stock: null }));
  // 1) Cocok persis nama lengkapnya dulu.
  for (const slot of slots) {
    const prod = stockProducts().find((x) => !claimed.has(x.id) && stockKey(x.name) === slot.key);
    if (prod) { slot.stock = prod; claimed.add(prod.id); }
  }
  // 2) Stok lama yang namanya lebih panjang dari varian (mis. stok
  // "AM private 1 tahun" buat varian "AM Private"): ambil hanya
  // kalau belum terpakai slot lain dan cocoknya tidak ambigu.
  for (const slot of slots) {
    if (slot.stock) continue;
    const prod = stockMatchForOrder({ produk: slot.name });
    if (prod && !claimed.has(prod.id)) { slot.stock = prod; claimed.add(prod.id); }
  }
  // 3) Stok lama nama pendek (mis. "Private") yang cuma cocok ke
  // 1 varian ini saja: tampilkan di slot itu, nanti pas tombolnya
  // ditekan namanya dirapikan jadi nama lengkap variannya.
  for (const slot of slots) {
    if (slot.stock) continue;
    const slotTokens = new Set(slot.key.split(' ').filter(Boolean));
    const candidates = stockProducts().filter((prod) => {
      if (claimed.has(prod.id)) return false;
      const tokens = stockKey(prod.name).split(' ').filter(Boolean);
      if (!tokens.length || tokens.length >= slotTokens.size) return false;
      if (!tokens.every((t) => slotTokens.has(t))) return false;
      // Ambigu kalau nama pendek ini juga masuk varian lain.
      return variants.filter((v) => tokens.every((t) => v.key.split(' ').includes(t))).length === 1;
    });
    if (candidates.length === 1) { slot.stock = candidates[0]; slot.legacyStock = true; claimed.add(candidates[0].id); }
  }
  return includeHidden ? slots : slots.filter((slot) => !hidden.has(slot.key));
}
function otherStockProducts(slots) {
  const all = variantStockSlots(true);
  const used = new Set(all.map((slot) => slot.stock?.id).filter(Boolean));
  const hidden = hiddenStockKeys();
  return stockProducts().filter((prod) => !used.has(prod.id) && !hidden.has(stockKey(prod.name)));
}
// Tekan tombol stok varian -> produk stok persis nama lengkap varian
// itu dibuat kalau belum ada, jadi isi stoknya pasti cocok ke order
// varian tersebut. Stok lama nama pendek dirapikan namanya di sini.
async function ensureStockForVariant(variant) {
  mergeDuplicateStock();
  const slot = variantStockSlots(true).find((x) => x.key === stockKey(variant.name));
  let prod = slot?.stock || stockForVariantName(variant.name);
  const name = stockCanonicalName(variant.name);
  if (prod) {
    if (stockKey(prod.name) !== stockKey(name)) {
      const exact = stockProducts().find((x) => x.id !== prod.id && stockKey(x.name) === stockKey(name));
      if (exact) {
        exact.items.push(...prod.items);
        state.stock = stockProducts().filter((x) => x.id !== prod.id);
        prod = exact;
      } else {
        prod.name = name;
      }
      await saveState();
    }
    return prod;
  }
  prod = { id: crypto.randomBytes(3).toString('hex'), name, items: [] };
  stockProducts().push(prod);
  await saveState();
  return prod;
}
function barangOrderText(order, accountTexts) {
  const accounts = (accountTexts || []).map((t) => String(t || '').trim()).filter(Boolean);
  return '📦 Barang order #' + order.id + ' (' + order.produk + ' x' + order.jumlah + ')\n\n' +
    '🔑 Account kamu:\n\n' +
    accounts.map((text, i) => (accounts.length > 1 ? 'Account ' + (i + 1) + ':\n' : '') + text).join('\n\n━━━━━━━━━━━━━━\n\n') +
    '\n\nSimpan account ini baik-baik ya, jangan dibagikan ke orang lain.\nTerima kasih sudah order di BEAST STORE 🙏';
}
async function trySendFromStock(ctx, order) {
  purgeExpiredStock(); // stok kadaluarsa tidak pernah dikirim ke pembeli
  let product = stockMatchForOrder(order);
  if (!product) {
    // Owner tes sendiri sebagai pembeli (atau nama produk order tidak
    // jelas/terlalu pendek, mis. "i"): kalau stok bot cuma ada 1 produk
    // yang berisi, pakai stok itu. Tanpa ini bot jatuh ke kirim manual
    // dan pesan Barang bisa terkirim tanpa account (foto tanpa caption).
    const stocked = stockProducts().filter((p) => p.items.some((item) => String(item.text || '').trim()));
    const ownerIsBuyer = ctx?.from && String(order.buyerId) === String(ctx.from.id);
    const vagueProduct = String(order.produk || '').trim().length <= 2 || /^(tes|test|barang|produk|order)$/i.test(String(order.produk || '').trim());
    if (stocked.length === 1 && (ownerIsBuyer || vagueProduct)) product = stocked[0];
  }
  if (!product) return { sent: false, reason: 'tidak-cocok', product: null };
  // Buang item stok kosong biar pesan Barang tidak pernah tanpa account.
  product.items = product.items.filter((item) => String(item.text || '').trim());
  if (!product.items.length) return { sent: false, reason: 'kosong', product };
  const qty = Math.max(1, Number(order.jumlah) || 1);
  if (product.items.length < qty) return { sent: false, reason: 'kurang', product };
  const taken = product.items.splice(0, qty);
  const accountTexts = taken.map((item) => item.text);
  await saveState(); // hapus dulu dari data bot supaya tidak terkirim ulang
  try {
    await bot.telegram.sendMessage(order.buyerId, barangOrderText(order, accountTexts),
      { disable_web_page_preview: true });
  } catch {
    product.items.unshift(...taken); // gagal kirim, stok balik lagi
    await saveState();
    return { sent: false, reason: 'gagal', product };
  }
  order.status = 'selesai';
  await saveState();
  return { sent: true, product, qty, accountTexts };
}
// ===== akhir stok barang =====

const ALIASES = [
  [/^(am|alightmotion|alightmation|aligmation|alight motion)$/i, /alight|am/i],
  [/^(capcut|cc)$/i, /capcut/i],
  [/^(canva)$/i, /canva/i],
  [/^(neflix|netflix|nf)$/i, /neflix|netflix/i],
  [/^(disney|disney\+|disneyplus)$/i, /disney/i],
  [/^(yt|youtube|youtube premium|yt premium)$/i, /youtube/i],
  [/^(apple music|applemusic|amusic)$/i, /apple music/i],
  [/^(duolingo|duo)$/i, /duolingo/i],
  [/^(chatgpt|gpt|ai)$/i, /chatgpt/i],
  [/^(viu)$/i, /viu/i],
  [/^(wetv)$/i, /wetv/i],
  [/^(iqiyi)$/i, /iqiyi/i],
  [/^(hbo)$/i, /hbo/i],
  [/^(prime|prime video)$/i, /prime/i],
  [/^(bstation|bilibili)$/i, /bstation/i],
  [/^(loklok)$/i, /loklok/i],
  [/^(vidio)$/i, /vidio/i],
  [/^(youku)$/i, /youku/i],
  [/^(picsart)$/i, /picsart/i],
  [/^(getcontact|get contact)$/i, /getcontact/i],
  [/^(menu qr|menuqr)$/i, /menu qr/i],
  [/^(jasa web|web toko)$/i, /jasa web/i],
  [/^(link in bio|linkinbio)$/i, /link in bio/i],
];

// Huruf gaya unicode di pricelist owner (mis. 𝘾𝙖𝙣𝙫𝙖 𝙋𝙧𝙤, 𝕾𝖙𝖔𝖗𝖊)
// diubah jadi huruf biasa. Tanpa ini nama produknya hilang saat
// dinormalisasi, jadi tombol stok cuma tertulis "1 hari" / "Private".
function plainText(value) {
  return String(value || '').normalize('NFKC');
}
function normalizeName(value) {
  return plainText(value).toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim().replace(/\s+/g, ' ');
}
function nameHasPhrase(name, phrase) {
  return (' ' + name + ' ').includes(' ' + phrase + ' ');
}
const PRODUCT_ALIASES = {
  am: ['alight motion', 'alightmation', 'aligmation', 'alight'],
  aligmation: ['alightmation', 'alight motion', 'alight'],
  alightmotion: ['alight motion', 'alightmation', 'alight'],
  alightmation: ['alightmation', 'alight motion', 'alight'],
  cc: ['capcut'],
  yt: ['youtube'],
  spo: ['spotify'],
  gpt: ['chatgpt', 'gpt'],
  n: ['netflix'],
  nf: ['netflix'],
  d: ['disney'],
  b: ['bstation'],
  p: ['pididi'],
  'prime video': ['prime video', 'prime'],
  'yt premium': ['youtube'],
  'youtube premium': ['youtube'],
};
async function findProduct(keyword) {
  const clean = normalizeName(keyword);
  if (!clean) return null;
  const entries = Object.entries(state.pricelist || {}).map(([category, text]) => ({ category, text, name: normalizeName(category) }));
  const exact = entries.find((entry) => entry.name === clean);
  if (exact) return { name: exact.category, customText: exact.text, variants: [] };
  for (const target of PRODUCT_ALIASES[clean] || []) {
    const hit = entries.find((entry) => entry.name === target) || entries.find((entry) => nameHasPhrase(entry.name, target));
    if (hit) return { name: hit.category, customText: hit.text, variants: [] };
  }
  if (clean.length <= 3) return null;
  const wordHit = entries.find((entry) => nameHasPhrase(entry.name, clean));
  if (wordHit) return { name: wordHit.category, customText: wordHit.text, variants: [] };
  return null;
}

function orderQtyMarkup(backData = 'main:menu') {
  return Markup.inlineKeyboard([
    [1, 2, 3, 4, 5].map((n) => Markup.button.callback(String(n), 'order:qty:' + n)),
    backRow(backData),
  ]);
}
// ===== Tombol order per varian pricelist =====
// Pricelist owner ditulis bebas, jadi varian dibaca dari baris yang ada
// harganya (Rp...). Tiap baris harga = 1 varian = 1 tombol Order.
// Tiap varian pricelist = 1 tombol; tekan tombol = order varian itu.
// produk/varian/harga, pembeli tinggal isi nama + jumlah.
function cleanPricelistLine(line) {
  return plainText(line)
    .replace(/[˗ˏˋˎˊ˗༺༻✦★◆◇•·▪▸►➤┈╰╮╭╯│|⚔⚡]/g, ' ')
    .replace(/[^\p{L}\p{N}+.\-/ ]/gu, ' ')
    .replace(/^[\s\-–—:=+*>#]+/, '')
    .replace(/[\s\-–—:=+*>#]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function parsePricelistVariants(category, text) {
  const variants = [];
  let productHeading = '';
  let subheading = '';
  const categoryName = cleanPricelistLine(category) || plainText(category).trim();
  const catNorm = normalizeName(categoryName);
  // Kategori umum bukan nama produk, jadi tidak ikut nama varian kalau
  // di dalam pricelistnya ada judul produk sendiri (✦ Canva Pro ✦).
  const genericCategory = /^(pricelist|price list|daftar harga|apk premium|premium|produk|menu|list|katalog|store maxx|beast store|semua|semua produk|all|order)$/.test(catNorm);
  // Judul kelompok varian, bukan nama produk: ༺ Member ༻, Sharing:, dst.
  const groupHeading = /^(member|sharing|share|private|privat|designer|admin|owner|famplan|famhead|head|indplan|login link|login empass|empass|code|acc buyer|acc seller|account buyer|account seller|basic|standar|standard|premium|pro|plus|mobile|all device|only tv|tv|android|ios|fullgar|nogar|garansi)$/;
  const ignoreHeading = /store maxx|beast store|tanya|stock|stok|harga bisa|garansi|syarat|ketentuan|catatan|note|order langsung|fast respon|trusted|bergaransi|no ribet/;
  for (const rawLine of String(text || '').split('\n')) {
    const raw = rawLine.trim();
    if (!raw) continue;
    const priceMatch = raw.match(/rp\s*[\d][\d.,]*/i) || raw.match(/\b\d+(?:[.,]\d+)?\s*(?:rb|ribu|k)\b/i);
    if (!priceMatch) {
      // Baris tanpa harga: judul produk (✦ 𝘾𝙖𝙣𝙫𝙖 𝙋𝙧𝙤 ✦) atau
      // subjudul kelompok varian (༺ Member ༻ / Sharing:). Keduanya
      // dipakai buat nama lengkap varian: Canva Pro Member 1 hari.
      const head = cleanPricelistLine(raw.replace(/:$/, ''));
      const headNorm = normalizeName(head);
      if (!head || !headNorm || head.length > 40 || ignoreHeading.test(headNorm)) continue;
      if (/[༺༻]/.test(raw)) { subheading = head; continue; }
      const decorated = /[✦★⚡◆◇⚔]/.test(raw) || /:$/.test(raw);
      if (!decorated) continue;
      if (groupHeading.test(headNorm) || /^(member|sharing|share|private|privat|designer|admin|owner|famplan|famhead|head|indplan|login|acc|account|basic|standar|standard|mobile|only)\b/.test(headNorm)) { subheading = head; continue; }
      // Judul produk baru: kelompok varian sebelumnya tidak ikut lagi.
      productHeading = head;
      subheading = '';
      continue;
    }
    const price = /^rp/i.test(priceMatch[0])
      ? priceMatch[0].replace(/\s+/g, '').replace(/^rp/i, 'Rp')
      : 'Rp' + Math.round(parseFloat(priceMatch[0].replace(',', '.')) * 1000).toLocaleString('id-ID');
    let label = cleanPricelistLine(raw.replace(priceMatch[0], ' '));
    label = label.replace(/\b(harga|price)\b\s*:?/gi, '').replace(/\s+/g, ' ').trim();
    if (/^(mulai|start|from)$/i.test(label)) label = '';
    const parts = [];
    const seen = new Set();
    const pushPart = (part) => {
      const clean = cleanPricelistLine(part);
      const norm = normalizeName(clean);
      if (!clean || !norm || seen.has(norm)) return;
      // Jangan dobel: "AM" + "AM private 1 tahun" cukup yang panjang saja.
      for (const old of [...seen]) {
        if ((' ' + norm + ' ').includes(' ' + old + ' ')) { seen.delete(old); }
        else if ((' ' + old + ' ').includes(' ' + norm + ' ')) return;
      }
      seen.add(norm);
      parts.push(clean);
    };
    // Nama lengkap = produk + kelompok + varian, contoh:
    // kategori/judul "Canva Pro" + "Member" + "1 hari"
    //   -> "Canva Pro Member 1 hari" (bukan cuma "1 hari").
    // Kategori ikut hanya kalau nyambung sama judul produknya
    // (mis. kategori "Netflix Sharing" + judul "Netflix"), kategori
    // kelompok umum (mis. "Editing" isi Canva) tidak ikut.
    if (productHeading) {
      const headNorm = normalizeName(productHeading);
      const catTokens = catNorm.split(' ').filter(Boolean);
      const headTokens = headNorm.split(' ').filter(Boolean);
      const related = catTokens.some((t) => headTokens.includes(t));
      if (!genericCategory && related) pushPart(categoryName);
      pushPart(productHeading);
    } else if (!genericCategory) {
      pushPart(categoryName);
    }
    // Varian peran (Designer/Admin/Owner) bukan bagian Member,
    // jadi subjudul Member tidak ikut ke nama varian itu.
    const dropSubheading = normalizeName(subheading) === 'member' && /^(designer|admin|owner)$/.test(normalizeName(label));
    if (subheading && !dropSubheading) pushPart(subheading);
    if (label) pushPart(label);
    // Buang bagian pendek yang sudah terkandung di bagian lain.
    const kept = parts.filter((part, i) => !parts.some((other, j) =>
      j !== i && (' ' + normalizeName(other) + ' ').includes(' ' + normalizeName(part) + ' ')));
    const name = kept.join(' ').replace(/\s+-\s+/g, ' ').replace(/\s+/g, ' ').trim() || categoryName;
    const priceValue = /^rp/i.test(priceMatch[0])
      ? parseInt(priceMatch[0].replace(/[^\d]/g, ''), 10) || 0
      : Math.round(parseFloat(priceMatch[0].replace(',', '.')) * 1000) || 0;
    variants.push({ name, price, priceValue, category, label: name + ' (' + price + ')' });
  }
  // Pricelist tanpa harga sama sekali: baris bullet dianggap varian.
  if (!variants.length) {
    for (const rawLine of String(text || '').split('\n')) {
      const raw = rawLine.trim();
      if (!/^[◆◇•·▪▸►\-–—*]/.test(raw)) continue;
      const label = cleanPricelistLine(raw);
      if (!label || /tanya|stock|stok/i.test(label)) continue;
      const name = normalizeName(label).startsWith(catNorm) ? label : (categoryName + ' ' + label).trim();
      variants.push({ name, price: '', priceValue: 0, category, label: name });
    }
  }
  return variants.slice(0, 30);
}
function variantHash(label) {
  let h = 0;
  for (const ch of String(label)) h = ((h * 31) + ch.charCodeAt(0)) >>> 0;
  return h.toString(36);
}
function allPricelistVariants() {
  return pricelistCategories().flatMap((category, catIdx) =>
    parsePricelistVariants(category, state.pricelist[category])
      .map((variant, varIdx) => ({ ...variant, category, catIdx, varIdx })));
}
function variantOrderMarkup(category, ctx, backData = 'pl:menu') {
  const catIdx = pricelistCategories().indexOf(category);
  if (catIdx < 0) return mainMarkup(ctx);
  const variants = parsePricelistVariants(category, state.pricelist[category]);
  if (!variants.length) return mainMarkup(ctx);
  const rows = variants.map((variant, varIdx) => [
    Markup.button.callback(
      buttonLabelWithSuffix(variant.name, variant.price || ''),
      'order:var:' + catIdx + ':' + varIdx + ':' + variantHash(variant.label)),
  ]);
  rows.push(backRow(backData));
  rows.push([Markup.button.callback('📋 Daftar List', 'list:menu'), Markup.button.callback('📣 Panggil Admin', 'call:admin')]);
  if (isOwner(ctx)) rows.push([Markup.button.callback('👑 Panel Owner', 'own:menu')]);
  return Markup.inlineKeyboard(rows);
}
function productOrderMarkup(product, ctx, backData = 'pl:menu') {
  if (product && product.customText && pricelistCategories().includes(product.name)) {
    return variantOrderMarkup(product.name, ctx, backData);
  }
  return Markup.inlineKeyboard([
    [Markup.button.callback('📋 Daftar List', 'list:menu'), Markup.button.callback('⚡ Pricelist', 'pl:menu')],
    [Markup.button.callback('📦 Order', 'order:start'), Markup.button.callback('📣 Panggil Admin', 'call:admin')],
    backRow(backData),
  ]);
}
function telegramName(ctx) {
  return [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') ||
    (ctx.from?.username ? '@' + ctx.from.username : 'Pembeli');
}
// Pembeli TIDAK isi format lagi: tekan tombol varian -> varian+harga
// langsung terisi, nama diambil dari Telegram, tinggal tekan tombol jumlah.
async function startVariantOrder(ctx, variant, category) {
  const backData = 'pl:' + category;
  const nama = telegramName(ctx);
  pending.set('order:' + ctx.from.id, {
    type: 'order',
    data: { produk: variant.name, harga: variant.price || '', hargaValue: variant.priceValue || 0, category, nama, back: backData },
  });
  const lines = [
    '📦 ORDER BEAST STORE',
    '━━━━━━━━━━━━━━',
    'Varian: ' + variant.name,
  ];
  if (variant.price) lines.push('Harga: ' + variant.price);
  lines.push('Nama: ' + nama + (ctx.from?.username ? ' (@' + ctx.from.username + ')' : ''),
    '━━━━━━━━━━━━━━', '',
    'Pilih jumlah: tekan angka 1-5 di bawah buat order. Tidak perlu isi format.',
    'Kalau nama mau diganti, ketik namanya saja. Ketik batal buat membatalkan.');
  return ctx.reply(lines.join('\n'), orderQtyMarkup(backData));
}
async function sendCategoryPricelist(ctx, category) {
  const text = (state.pricelist || {})[category];
  if (!text) return ctx.reply('Kategori ini lagi kosong.', navMarkup('pl:menu'));
  const variants = parsePricelistVariants(category, text);
  const hint = variants.length
    ? '\n\n👇 Tekan tombol varian yang mau dibeli, lalu pilih jumlahnya (tekan angka 1-5). Tidak perlu isi format.'
    : '';
  return ctx.reply(`⚡━━━ PRICELIST ${category.toUpperCase()} ━━━⚡\n\n${text}${hint}`, variantOrderMarkup(category, ctx));
}
async function sendProductPricelist(ctx, product, backData = 'pl:menu') {
  const isCategory = product.customText && pricelistCategories().includes(product.name);
  const hint = isCategory && parsePricelistVariants(product.name, state.pricelist[product.name]).length
    ? '\n\n👇 Tekan tombol varian yang mau dibeli, lalu pilih jumlahnya (tekan angka 1-5). Tidak perlu isi format.'
    : '';
  return ctx.reply(productText(product) + hint, productOrderMarkup(product, ctx, backData));
}
// ===== akhir tombol order per varian =====
function parseOrderFormat(text) {
  const fields = {};
  for (const rawLine of String(text).split('\n')) {
    const match = rawLine.trim().match(/^(nama|produk\/tipe|produk|tipe|jumlah|catatan)\s*:\s*(.*)/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'nama') fields.nama = value;
    else if (key === 'jumlah') fields.jumlah = parseInt(value, 10);
    else if (key === 'catatan') fields.catatan = value;
    else fields.produk = value;
  }
  return fields;
}
function findOrder(id) {
  return (state.orders || []).find((order) => order.id === id);
}
function adminOrderText(order) {
  const username = order.buyerUsername ? '@' + order.buyerUsername : '(tidak ada username)';
  const stok = stockMatchForOrder(order);
  const lines = [
    '📦 ORDER BARU #' + order.id,
    '━━━━━━━━━━━━━━',
    '👤 Pembeli',
    'Nama: ' + order.nama,
    'Username: ' + username,
    '━━━━━━━━━━━━━━',
    '🛒 Pesanan',
    'Varian: ' + order.produk,
  ];
  if (order.harga) lines.push('Harga: ' + order.harga);
  lines.push('Jumlah: x' + order.jumlah);
  if (order.total) lines.push('Total: ' + rupiah(order.total));
  lines.push('Catatan: ' + (order.catatan || '-'),
    '━━━━━━━━━━━━━━',
    stok
      ? '🗃️ Stok ' + stok.name + ': sisa ' + stok.items.length + ' ✅ cocok (tekan Kirim Barang = auto kirim + stok terhapus)'
      : '🗃️ Stok varian ini: ⚠️ kosong/tidak cocok (cek Panel Owner › Stok Barang; Kirim Barang = kirim manual)',
    'Status: ' + order.status);
  return lines.join('\n');
}
async function forwardOrderToAdmin(order, target) {
  const chatId = target ? String(target) : adminChatId();
  if (!chatId) {
    console.error('Order #' + order.id + ' belum diteruskan ke admin: adminId/ADMIN_ID numerik belum diketahui');
    return false;
  }
  try {
    await bot.telegram.sendMessage(chatId, adminOrderText(order), adminOrderMarkup(order.id));
    if (!order.forwarded) { order.forwarded = true; await saveState(); }
    return true;
  } catch (error) {
    console.error('Gagal meneruskan order #' + order.id + ' ke admin', error.message);
    return false;
  }
}
async function sendUnforwardedOrders(ctx) {
  const pendingOrders = (state.orders || []).filter((order) => order.status === 'baru' && !order.forwarded);
  if (!pendingOrders.length || !ctx.from) return;
  try {
    await bot.telegram.sendMessage(ctx.from.id, '📦 Ada ' + pendingOrders.length + ' order baru yang belum diteruskan ke admin:');
  } catch (error) {
    console.error('Gagal mengirim daftar order tertunda ke owner', error.message);
    return;
  }
  for (const order of pendingOrders) {
    await forwardOrderToAdmin(order, ctx.from.id);
  }
}
function adminOrderMarkup(id) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🔄 Dalam Proses', 'order:process:' + id)], [Markup.button.callback('📦 Kirim Barang', 'order:send:' + id)],
    [Markup.button.callback('✅ Selesai', 'order:done:' + id), Markup.button.callback('❌ Batal • Stok Ga Ada', 'order:cancel:' + id)],
  ]);
}
async function submitOrder(ctx, fields, qty, produkTerisi, backData = 'main:menu', extra = {}) {
  const jumlah = qty || fields.jumlah;
  const produk = produkTerisi || fields.produk || extra.produk || '';
  const nama = fields.nama || extra.nama || telegramName(ctx);
  if (!produk || !jumlah || Number.isNaN(jumlah) || jumlah < 1) {
    // Belum pilih varian/jumlah: arahkan ke tombol, bukan format.
    return ctx.reply('Pilih variannya dulu ya 🙏 Tekan tombol varian yang mau dibeli, lalu pilih jumlahnya (tekan angka 1-5).',
      pricelistCategories().length ? pricelistMarkup(ctx) : mainMarkup(ctx));
  }
  const hargaValue = Number(extra.hargaValue) || 0;
  const order = {
    id: crypto.randomBytes(3).toString('hex'),
    buyerId: String(ctx.from.id),
    buyerUsername: ctx.from.username || '',
    buyerName: telegramName(ctx),
    chatId: String(ctx.chat.id),
    nama,
    produk: stockCanonicalName(produk),
    harga: extra.harga || '',
    hargaValue,
    total: hargaValue ? hargaValue * jumlah : 0,
    jumlah,
    catatan: fields.catatan || '-',
    status: 'baru',
    forwarded: false,
    createdAt: new Date().toISOString(),
  };
  if (!Array.isArray(state.orders)) state.orders = [];
  state.orders.push(order);
  state.orders = state.orders.slice(-100);
  await saveState();
  pending.delete('order:' + ctx.from.id);
  const forwarded = await forwardOrderToAdmin(order);
  const lines = [
    '✅ Order #' + order.id + ' diterima' + (forwarded ? ' dan sudah diteruskan ke admin' : '') + '.',
    '━━━━━━━━━━━━━━',
    'Nama: ' + order.nama + (order.buyerUsername ? ' (@' + order.buyerUsername + ')' : ''),
    'Varian: ' + order.produk,
  ];
  if (order.harga) lines.push('Harga: ' + order.harga);
  lines.push('Jumlah: x' + order.jumlah);
  if (order.total) lines.push('Total: ' + rupiah(order.total));
  lines.push('━━━━━━━━━━━━━━', '', 'Sabar ya, jangan rush admin 🙏');
  return ctx.reply(lines.join('\n'), mainMarkup(ctx));
}
async function callAdmin(ctx) {
  const who = ctx.from?.username ? `@${ctx.from.username}` : (ctx.from?.first_name || 'member');
  const where = ctx.chat?.type === 'private' ? 'chat pribadi bot' : `grup ${ctx.chat?.title || ctx.chat?.username || ctx.chat?.id || ''}`;
  const adminTarget = adminChatId();
  if (adminTarget) {
    await bot.telegram.sendMessage(adminTarget, '📣 PANGGILAN ADMIN\nDari: ' + who + '\nDi: ' + where + '\n\nAda yang manggil Admin Max, cek grup ya.').catch((error) => console.error('Gagal mengirim panggilan admin ke DM admin', error.message));
  } else {
    console.error('Panggilan admin belum diteruskan ke DM: adminId/ADMIN_ID numerik belum diketahui');
  }
  return ctx.reply(`📣 Admin Max dipanggil...\n@${ADMIN_USERNAME} ada yang butuh bantuan nih, ditunggu ya. Sabar, jangan rush admin 🙏`, mainMarkup(ctx));
}

function mainMarkup(ctx) {
  const rows = [
    [Markup.button.callback('📋 Daftar List', 'list:menu'), Markup.button.callback('⚡ Pricelist', 'pl:menu')],
    [Markup.button.callback('📦 Order', 'order:start'), Markup.button.callback('📣 Panggil Admin', 'call:admin')],
  ];
  if (isOwner(ctx)) rows.push([Markup.button.callback('👑 Panel Owner', 'own:menu')]);
  return Markup.inlineKeyboard(rows);
}

function ownerMarkup() {
  const activeOrders = (state.orders || []).filter((o) => o.status === 'baru' || o.status === 'proses').length;
  return Markup.inlineKeyboard([
    [Markup.button.callback('🗃️ Stok Barang' + (stockTotal() ? ' (' + stockTotal() + ')' : ''), 'own:stock-menu'),
     Markup.button.callback('📦 Order Masuk' + (activeOrders ? ' (' + activeOrders + ')' : ''), 'own:orders')],
    [Markup.button.callback('🧾 Edit Pricelist', 'own:pl-menu'), Markup.button.callback('📢 Kirim Pemberitahuan', 'own:broadcast')],
    [Markup.button.callback(state.welcomeEnabled ? '🟢 Welcome: ON' : '🔴 Welcome: OFF', 'own:welcome-toggle')],
    [Markup.button.callback('✏️ Ganti Teks Welcome', 'own:welcome-text'), Markup.button.callback('🖼️ Ganti Foto Welcome', 'own:welcome-photo')],
    [Markup.button.callback('👁️ Preview Welcome', 'own:welcome-preview'), Markup.button.callback('↩️ Reset Welcome', 'own:welcome-reset')],
    [Markup.button.callback('🖼️ Ganti Foto Start', 'own:start-photo'), Markup.button.callback('🗑️ Hapus Foto Start', 'own:start-photo-del')],
    [Markup.button.callback('⚡ Pricelist', 'pl:menu'), Markup.button.callback('⬅️ Kembali', 'main:menu')],
  ]);
}
function ownerMenuText() {
  const activeOrders = (state.orders || []).filter((o) => o.status === 'baru' || o.status === 'proses').length;
  const slots = variantStockSlots();
  const others = otherStockProducts(slots);
  const lines = ['👑 PANEL OWNER BEAST STORE', '', '🗃️ Stok per varian: ' + stockTotal() + ' account'];
  if (slots.length) {
    for (const slot of slots.slice(0, 40)) {
      lines.push('   • ' + slot.name + (slot.price ? ' — ' + slot.price : '') + ' — sisa ' + (slot.stock ? slot.stock.items.length : 0));
    }
    if (slots.length > 40) lines.push('   …dan ' + (slots.length - 40) + ' varian lain, lihat di Stok Barang.');
  }
  for (const prod of others.slice(0, 20)) lines.push('   • ' + prod.name + ' — sisa ' + prod.items.length + ' (di luar pricelist)');
  if (!slots.length && !others.length) lines.push('   Belum ada varian/stok. Isi pricelist dulu, variannya otomatis muncul di Stok Barang.');
  lines.push('📦 Order aktif (baru/dalam proses): ' + activeOrders);
  lines.push('', 'Akses stok: Panel Owner › 🗃️ Stok Barang › tekan tombol variannya.');
  return lines.join('\n');
}

function escapeXml(value) {
  return String(value ?? '').replace(/[<>&"']/g, (char) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  }[char]));
}

async function memberCard(member) {
  const name = escapeXml(member.first_name || member.username || 'Member');
  const username = escapeXml(member.username ? `@${member.username}` : '-');
  const memberId = escapeXml(`BST-${String(member.id).slice(-8).padStart(8, '0')}`);
  const joined = new Date().toLocaleDateString('id-ID', {
    day: '2-digit', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta',
  });
  let bars = '';
  let x = 92;
  const seed = String(member.id);
  for (let i = 0; i < 42; i++) {
    const width = 2 + (Number(seed[i % seed.length]) % 5);
    bars += `<rect x="${x}" y="500" width="${width}" height="54" fill="#111"/>`;
    x += width + 4;
  }
  const svg = `
  <svg width="1200" height="675" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#2b0508"/>
        <stop offset=".55" stop-color="#120607"/>
        <stop offset="1" stop-color="#3a0a10"/>
      </linearGradient>
      <linearGradient id="card" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#f7f1e5"/>
        <stop offset="1" stop-color="#e8ddcb"/>
      </linearGradient>
    </defs>
    <rect width="1200" height="675" fill="url(#bg)"/>
    <circle cx="1080" cy="70" r="190" fill="none" stroke="#c9ccd4" stroke-width="18" opacity=".55"/>
    <circle cx="80" cy="650" r="210" fill="none" stroke="#c9ccd4" stroke-width="18" opacity=".45"/>
    <rect x="70" y="58" width="1060" height="520" rx="34" fill="url(#card)"/>
    <rect x="70" y="58" width="1060" height="520" rx="34" fill="none" stroke="#7f1d2d" stroke-width="4"/>
    <rect x="112" y="112" width="250" height="300" rx="18" fill="#ddd2bf"/>
    <text x="237" y="275" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="92" font-weight="900" fill="#7f1d2d">${escapeXml((member.first_name || 'B').slice(0, 1).toUpperCase())}</text>
    <rect x="112" y="112" width="250" height="300" rx="18" fill="none" stroke="#7f1d2d" stroke-width="4"/>
    <text x="410" y="145" font-family="DejaVu Sans, sans-serif" font-size="54" font-weight="900" letter-spacing="3" fill="#58111e">BEAST STORE</text>
    <text x="412" y="188" font-family="DejaVu Sans, sans-serif" font-size="27" letter-spacing="8" fill="#7f1d2d">BEAST STORE MEMBER</text>
    <line x1="410" y1="215" x2="1060" y2="215" stroke="#7f1d2d" stroke-width="3"/>
    <text x="410" y="275" font-family="DejaVu Sans, sans-serif" font-size="28" fill="#555">Name</text>
    <text x="610" y="275" font-family="DejaVu Sans, sans-serif" font-size="32" fill="#161616">${name}</text>
    <text x="410" y="335" font-family="DejaVu Sans, sans-serif" font-size="28" fill="#555">Username</text>
    <text x="610" y="335" font-family="DejaVu Sans, sans-serif" font-size="32" fill="#161616">${username}</text>
    <text x="410" y="395" font-family="DejaVu Sans, sans-serif" font-size="28" fill="#555">Member ID</text>
    <text x="610" y="395" font-family="DejaVu Sans, sans-serif" font-size="32" fill="#161616">${memberId}</text>
    <text x="410" y="450" font-family="DejaVu Sans, sans-serif" font-size="28" fill="#555">Joined</text>
    <text x="610" y="450" font-family="DejaVu Sans, sans-serif" font-size="32" fill="#161616">${escapeXml(joined)}</text>
    <rect x="70" y="468" width="1060" height="42" fill="#58111e"/>
    <text x="600" y="497" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="22" letter-spacing="3" fill="#fff">VERIFIED MEMBER • BEAST STORE</text>
    ${bars}
    <text x="900" y="545" font-family="DejaVu Serif, serif" font-size="38" font-style="italic" fill="#7f1d2d">Beast Store</text>
  </svg>`;
  let image = sharp(Buffer.from(svg));
  try {
    const photos = await bot.telegram.getUserProfilePhotos(member.id, 0, 1);
    const fileId = photos.photos?.[0]?.at(-1)?.file_id;
    if (fileId) {
      const link = await bot.telegram.getFileLink(fileId);
      const response = await fetch(link.href || String(link));
      if (response.ok) {
        const avatar = await sharp(Buffer.from(await response.arrayBuffer()))
          .resize(250, 300, { fit: 'cover' })
          .png()
          .toBuffer();
        image = image.composite([{ input: avatar, left: 112, top: 112 }]);
      }
    }
  } catch {}
  return image.png().toBuffer();
}

async function sendWelcome(ctx, member, preview = false) {
  if (!state.welcomeEnabled) return;
  const name = member.first_name || member.username || 'kak';
  const text = state.welcomeText.replaceAll('{name}', name);
  const welcomeRows = [
    [Markup.button.callback('📋 Daftar List', 'list:menu'), Markup.button.callback('⚡ Pricelist', 'pl:menu')],
    [Markup.button.callback('📦 Order', 'order:start'), Markup.button.callback('📣 Panggil Admin', 'call:admin')],
  ];
  if (preview) welcomeRows.push(backRow('own:menu'));
  const markup = Markup.inlineKeyboard(welcomeRows);
  if (state.welcomePhoto) {
    await ctx.replyWithPhoto(state.welcomePhoto, { caption: text.slice(0, 1024), ...markup })
      .catch(() => ctx.reply(text, markup));
    return;
  }
  try {
    const card = await memberCard(member);
    await ctx.replyWithPhoto({ source: card }, { caption: text.slice(0, 1024), ...markup });
  } catch {
    await ctx.reply(text, markup);
  }
}

bot.start(async (ctx) => {
  rememberGroup(ctx);
  const caption = [
    '⚡━━━ BEAST STORE ━━━⚡',
    '',
    `Selamat datang, ${ctx.from?.first_name || 'kak'}!`,
    'Ini bot pemberitahuan + pricelist BEAST STORE.',
    '📋 Tekan Daftar List buat lihat semua list, lalu ketik nama itemnya buat lihat pricelist.',
    '📦 Tekan Order, pilih varian yang mau dibeli, lalu pilih jumlahnya (tekan angka 1-5). Tidak perlu isi format.',
    '📣 Tekan Panggil Admin buat manggil Admin Max.',
    'Ketik nama produk buat lihat harga langsung, contoh: capcut, canva, netflix, yt',
  ].join('\n');
  if (state.startPhoto) {
    await ctx.replyWithPhoto(state.startPhoto, { caption, ...mainMarkup(ctx) })
      .catch(() => ctx.reply(caption, mainMarkup(ctx)));
    if (isOwner(ctx) && ctx.chat?.type === 'private') await sendUnforwardedOrders(ctx);
    return;
  }
  try {
    const card = await memberCard(ctx.from);
    await ctx.replyWithPhoto({ source: card }, { caption, ...mainMarkup(ctx) });
  } catch {
    await ctx.reply(caption, mainMarkup(ctx));
  }
  if (isOwner(ctx) && ctx.chat?.type === 'private') await sendUnforwardedOrders(ctx);
});
bot.command(['menu', 'help'], async (ctx) => {
  rememberGroup(ctx);
  await ctx.reply(mainMenuText(), mainMarkup(ctx));
});

bot.command(['list', 'daftar', 'daftarlist'], async (ctx) => {
  rememberGroup(ctx);
  return ctx.reply(listText(), askAdminMarkup('main:menu'));
});

bot.command(['pricelist', 'harga', 'price'], async (ctx) => {
  rememberGroup(ctx);
  const arg = ctx.message.text.replace(/^\/\w+(@\S+)?\s*/i, '').trim();
  if (arg) {
    const product = await findProduct(arg);
    if (product) return sendProductPricelist(ctx, product);
  }
  return ctx.reply(pricelistMenuText(), pricelistMarkup(ctx));
});

bot.command(['admin', 'panggiladmin', 'max'], async (ctx) => {
  rememberGroup(ctx);
  return callAdmin(ctx);
});

bot.command('owner', async (ctx) => {
  if (!isOwner(ctx)) return; // panel owner disembunyikan dari orang lain
  if (!isPrivate(ctx)) {
    await sendCleanMessage(ctx, ctx.from.id, ownerMenuText(), ownerMarkup()).catch(() => {});
    return;
  }
  return ctx.reply(ownerMenuText(), ownerMarkup());
});

bot.command(['kick', 'ban', 'mute', 'unban', 'unmute'], async (ctx) => {
  if (!isOwner(ctx)) return; // khusus owner, orang lain tidak dibalas
  const target = ctx.message.reply_to_message?.from;
  if (!target || isPrivate(ctx)) return ctx.reply('Reply pesan orangnya di grup, lalu ketik /kick, /ban, atau /mute.');
  const cmd = ctx.message.text.split(/[\s@]/)[0].slice(1).toLowerCase();
  const blocked = await canModerate(ctx.chat.id, target.id);
  if (blocked && cmd !== 'unban' && cmd !== 'unmute') return ctx.reply(blocked);
  try {
    if (cmd === 'kick') { await doKick(ctx.chat.id, target.id); return ctx.reply('👢 Sudah dikeluarkan dari grup.'); }
    if (cmd === 'ban') { await bot.telegram.banChatMember(ctx.chat.id, target.id); return ctx.reply('🚫 Sudah diban permanen.'); }
    if (cmd === 'unban') { await bot.telegram.unbanChatMember(ctx.chat.id, target.id, { only_if_banned: true }); return ctx.reply('✅ Ban sudah dicabut.'); }
    if (cmd === 'mute') {
      const mins = Number(ctx.message.text.split(/\s+/)[1]) || 60;
      await bot.telegram.restrictChatMember(ctx.chat.id, target.id, {
        permissions: { can_send_messages: false },
        until_date: Math.floor(Date.now() / 1000) + mins * 60,
      });
      return ctx.reply(`🔇 Sudah dibisukan ${mins} menit.`);
    }
    if (cmd === 'unmute') {
      await bot.telegram.restrictChatMember(ctx.chat.id, target.id, {
        permissions: { can_send_messages: true, can_send_media_messages: true, can_send_other_messages: true, can_add_web_page_previews: true },
      });
      return ctx.reply('🔊 Sudah bisa chat lagi.');
    }
  } catch {
    return ctx.reply('Gagal. Pastikan bot admin grup dengan izin Delete messages + Ban/restrict members.');
  }
});

bot.command(['broadcast', 'notify', 'pengumuman'], async (ctx) => {
  if (!isOwner(ctx)) return;
  if (!isPrivate(ctx)) return ctx.reply('Kirim pemberitahuan lewat chat pribadi bot ya.', ownerNavMarkup('own:menu'));
  const arg = ctx.message.text.replace(/^\/\w+(@\S+)?\s*/i, '').trim();
  if (!arg) {
    pending.set(String(ctx.from.id), { type: 'broadcast' });
    return ctx.reply(`📢 Kirim teks pemberitahuan yang mau disebar ke ${Object.keys(state.groups).length} grup.`, ownerNavMarkup('own:menu'));
  }
  pending.set(String(ctx.from.id), { type: 'broadcastConfirm', data: { text: arg } });
  return ctx.reply(`📢 Preview pemberitahuan ke ${Object.keys(state.groups).length} grup:\n\n${arg}\n\nKirim sekarang?`,
    Markup.inlineKeyboard([[Markup.button.callback('✅ Kirim', 'own:broadcast-send'), Markup.button.callback('⬅️ Kembali', 'own:cancel')], [Markup.button.callback('🏠 Menu Utama', 'main:menu')]]));
});

bot.on('new_chat_members', async (ctx) => {
  rememberGroup(ctx);
  for (const member of ctx.message.new_chat_members) {
    if (member.is_bot) continue;
    await sendWelcome(ctx, member);
  }
});

bot.on('callback_query', async (ctx) => {
  rememberGroup(ctx);
  const data = ctx.callbackQuery.data || '';
  if (data.startsWith('mod:')) return handleModCallback(ctx, data);
  await ctx.answerCbQuery().catch(() => {});

  if (data === 'main:menu') { clearPending(ctx); return ctx.reply(mainMenuText(), mainMarkup(ctx)); }
  if (data === 'list:menu') { clearPending(ctx); return ctx.reply(listText(), askAdminMarkup('main:menu')); }
  if (data.startsWith('list:item:')) {
    const item = data.slice('list:item:'.length);
    if (!LIST_ITEMS.includes(item)) return;
    const product = await findListProduct(item);
    if (product) return sendProductPricelist(ctx, product, 'list:menu');
    return ctx.reply(listUnavailableText(item), askAdminMarkup('list:menu'));
  }
  if (data === 'pl:menu') {
    clearPending(ctx);
    return ctx.reply(pricelistMenuText(), pricelistMarkup(ctx));
  }
  if (data.startsWith('pl:')) {
    clearPending(ctx);
    const category = data.slice(3);
    return sendCategoryPricelist(ctx, category);
  }

  if (data === 'order:start') {
    clearPending(ctx);
    const all = allPricelistVariants();
    if (all.length === 1) return startVariantOrder(ctx, all[0], all[0].category);
    const cats = pricelistCategories();
    if (cats.length === 1) return sendCategoryPricelist(ctx, cats[0]);
    if (!cats.length) return ctx.reply('Pricelist lagi disiapkan admin, tanya stock langsung ke admin ya.', mainMarkup(ctx));
    return ctx.reply('📦 ORDER BEAST STORE\nPilih kategori, lalu tekan tombol varian yang mau dibeli. Tidak perlu isi format.', pricelistMarkup(ctx));
  }
  if (data.startsWith('order:var:')) {
    // Tombol varian pricelist: varian+harga langsung terisi, pembeli
    // tinggal tekan tombol jumlah (nama dari Telegram).
    const [, , catIdxRaw, varIdxRaw, hash] = data.split(':');
    const category = pricelistCategories()[parseInt(catIdxRaw, 10)];
    const variant = category
      ? parsePricelistVariants(category, state.pricelist[category])[parseInt(varIdxRaw, 10)]
      : null;
    if (!variant || variantHash(variant.label) !== hash) {
      return ctx.reply('Pricelistnya baru berubah 🙏 Buka Pricelist lagi lalu tekan tombol variannya ya.', pricelistMarkup(ctx));
    }
    return startVariantOrder(ctx, variant, category);
  }
  if (data.startsWith('order:qty:')) {
    const qty = parseInt(data.slice('order:qty:'.length), 10);
    if (![1, 2, 3, 4, 5].includes(qty)) return;
    const pend = pending.get('order:' + ctx.from.id)?.data || {};
    if (!pend.produk) {
      return ctx.reply('Pilih variannya dulu ya 🙏', pricelistCategories().length ? pricelistMarkup(ctx) : mainMarkup(ctx));
    }
    return submitOrder(ctx, { nama: pend.nama }, qty, pend.produk, pend.back || 'main:menu', pend);
  }
  if (data.startsWith('order:process:') || data.startsWith('order:send:') || data.startsWith('order:done:') || data.startsWith('order:cancel:')) {
    if (!isOwner(ctx)) return ctx.reply('Tombol ini khusus admin.', navMarkup('main:menu'));
    const action = data.split(':')[1];
    const id = data.slice(('order:' + action + ':').length);
    const order = findOrder(id);
    if (!order) return ctx.reply('Order #' + id + ' tidak ditemukan.', ownerNavMarkup('own:orders'));
    if (!['baru', 'proses'].includes(order.status) || (action === 'process' && order.status === 'proses')) return ctx.reply('Order #' + id + ' statusnya sudah ' + order.status + '.', ownerNavMarkup('own:orders'));
    if (action === 'process') { order.status = 'proses'; await saveState(); let qrSent = true; try { await bot.telegram.sendPhoto(order.buyerId, 'https://beast-store-ruddy.vercel.app/qr-dana.png', { caption: '🔄 Order #' + id + ' lagi dalam proses.' + String.fromCharCode(10) + String.fromCharCode(10) +

'Produk/Tipe: ' + order.produk + String.fromCharCode(10) +
'Jumlah order: x' + order.jumlah + String.fromCharCode(10) + String.fromCharCode(10) +

'Silakan bayar pakai QR DANA ini, lalu kirim bukti pembayaran ke bot/admin ya. Terima kasih!' }); } catch (e) { qrSent = false; } return ctx.reply(qrSent ? '🔄 Order #' + id + ' (' + order.produk + ' x' + order.jumlah + ') ditandai Dalam Proses. QR pembayaran DANA sudah dikirim ke pembeli.' : '🔄 Order #' + id + ' (' + order.produk + ' x' + order.jumlah + ') ditandai Dalam Proses, tapi QR DANA gagal dikirim ke pembeli. Cek/kirim manual ya.', ownerNavMarkup('own:orders')); } if (action === 'send') {
      const auto = await trySendFromStock(ctx, order);
      if (auto.sent) {
        // Owner tes sebagai pembeli: account ikut ditampilkan di
        // konfirmasi ini, jadi pasti terlihat walau pesan Barang di atas
        // kelewat/tertutup preview. Pembeli biasa cukup pesan Barang saja.
        const ownerIsBuyer = String(order.buyerId) === String(ctx.from.id);
        const accountNote = ownerIsBuyer
          ? '\n\n🔑 Account yang terkirim (tes sendiri):\n\n' + auto.accountTexts.join('\n\n━━━━━━━━━━━━━━\n\n')
          : '';
        return ctx.reply('✅ Barang order #' + id + ' (' + order.produk + ' x' + order.jumlah + ') sudah dikirim otomatis dari stok bot ke pembeli.\n🗃️ Stok ' + auto.product.name + ' terhapus ' + auto.qty + ', sisa ' + auto.product.items.length + '. Order selesai.' + accountNote,
          { ...stockViewMarkup(auto.product), disable_web_page_preview: true });
      }
      pending.set(String(ctx.from.id), { type: 'orderSend', data: { orderId: id } });
      const stockList = stockProducts().length
        ? '\n\nStok di bot sekarang:\n' + stockProducts().map((p) => '• ' + p.name + ' — sisa ' + p.items.length).join('\n') + '\nCek/isi di Panel Owner › 🗃️ Stok Barang › pilih produknya.'
        : '\n\nStok bot masih kosong. Isi dulu di Panel Owner › 🗃️ Stok Barang › ➕ Tambah Produk Stok Baru.';
      const why = auto.reason === 'kurang'
        ? '⚠️ Stok ' + auto.product.name + ' cuma sisa ' + auto.product.items.length + ', order butuh ' + order.jumlah + '.'
        : auto.reason === 'gagal'
          ? '⚠️ Bot gagal mengirim stok ke pembeli (stok sudah dibalikin, tidak hilang).'
          : auto.reason === 'kosong'
            ? '⚠️ Stok ' + auto.product.name + ' lagi kosong (sisa 0).'
            : '⚠️ Order "' + order.produk + '" tidak cocok ke stok mana pun di bot.';
      return ctx.reply(why + stockList + '\n\nAtau kirim manual saja: kirim teks account/produk buat order #' + id + ' (' + order.produk + ' x' + order.jumlah + ') ke ' + order.nama + ' sekarang, atau foto, nanti bot teruskan ke pembeli.', ownerNavMarkup('own:orders'));
    }
    // Owner lagi tes sebagai pembeli: jangan kirim pesan yang sama 2x
    // ke chat yang sama, cukup 1 pesan konfirmasi.
    const ownerIsBuyer = String(order.buyerId) === String(ctx.from.id);
    if (action === 'done') {
      order.status = 'selesai';
      await saveState();
      if (!ownerIsBuyer) await bot.telegram.sendMessage(order.buyerId, '✅ Order #' + id + ' selesai. Terima kasih sudah order di BEAST STORE 🙏').catch(() => {});
      return ctx.reply('✅ Order #' + id + ' selesai.' + (ownerIsBuyer ? '' : ' Pembeli sudah dikabari.'), ownerNavMarkup('own:orders'));
    }
    order.status = 'batal';
    await saveState();
    if (!ownerIsBuyer) await bot.telegram.sendMessage(order.buyerId, '🙏 Maaf, stok ga ada. Order #' + id + ' (' + order.produk + ' x' + order.jumlah + ') dibatalkan.').catch(() => {});
    return ctx.reply('❌ Order #' + id + ' dibatalkan, stok ga ada.' + (ownerIsBuyer ? '' : ' Pembeli sudah dikabari.'), ownerNavMarkup('own:orders'));
  }
  if (data === 'call:admin') return callAdmin(ctx);
  if (!isOwner(ctx)) return;
  if (data === 'own:menu') { clearPending(ctx); return ctx.reply(ownerMenuText(), ownerMarkup()); }
  if (data === 'own:stock-menu') {
    clearPending(ctx);
    return ctx.reply(stockMenuText(), stockMenuMarkup());
  }
  if (data === 'own:stock-add') {
    pending.set(String(ctx.from.id), { type: 'stockProduct' });
    return ctx.reply('👑 Panel Owner › 🗃️ Stok Barang › ➕ Produk Baru\n\nTulis nama produk stoknya. Contoh: AM private 1 tahun\n\nKalau kamu tulis am / aligmation / alightmation saja, bot rapikan otomatis jadi AM private 1 tahun.', ownerNavMarkup('own:stock-menu'));
  }
  if (data.startsWith('own:stock-var:')) {
    clearPending(ctx);
    const [, , catIdxRaw, varIdxRaw, hash] = data.split(':');
    const category = pricelistCategories()[parseInt(catIdxRaw, 10)];
    const variant = category
      ? parsePricelistVariants(category, state.pricelist[category])[parseInt(varIdxRaw, 10)]
      : null;
    if (!variant || variantHash(variant.label) !== hash) {
      return ctx.reply('Pricelistnya baru berubah, buka Stok Barang lagi ya.', stockMenuMarkup());
    }
    const prod = await ensureStockForVariant(variant);
    return ctx.reply(stockViewText(prod) + '\n\nVarian ini sesuai tombol 📦 ' + variant.name + (variant.price ? ' — ' + variant.price : '') + ' di pricelist ' + category + '.', stockViewMarkup(prod));
  }
  if (data.startsWith('own:stock-addto:')) {
    clearPending(ctx);
    const p = findStockProduct(data.slice('own:stock-addto:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    return ctx.reply(stockShelfText(p, 'add'), stockShelfMarkup(p, 'add'));
  }
  if (data.startsWith('own:stock-expdate:')) {
    const [, , mode, productId] = data.split(':');
    const p = findStockProduct(productId);
    if (!p || !['add', 'set'].includes(mode)) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    pending.set(String(ctx.from.id), { type: 'stockExpiryDate', data: { productId: p.id, mode } });
    return ctx.reply('👑 Panel Owner › 🗃️ Stok Barang › 📦 ' + p.name + ' › 📅 Tanggal Kadaluarsa\n\nTulis tanggal kadaluarsa stoknya. Contoh: 1 Oktober 2027\n\nBoleh juga: 1 Okt 2027, 01/10/2027, atau 1 Oktober saja. Stok berlaku sampai akhir tanggal itu, lewat itu otomatis dihapus + kamu dapat notif.', ownerNavMarkup('own:stock-view:' + p.id));
  }
  if (data.startsWith('own:stock-shelf-custom:')) {
    const [, , mode, productId] = data.split(':');
    const p = findStockProduct(productId);
    if (!p || !['add', 'set'].includes(mode)) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    pending.set(String(ctx.from.id), { type: 'stockShelfCustom', data: { productId: p.id, mode } });
    return ctx.reply('👑 Panel Owner › 🗃️ Stok Barang › 📦 ' + p.name + ' › ⏳ Masa Aktif\n\nTulis masa aktifnya. Contoh: 7 hari, 2 minggu, 1 bulan, 1 tahun, atau tanpa.\n\nAtau tulis tanggal kadaluarsanya langsung, contoh: 1 Oktober 2027.', ownerNavMarkup('own:stock-view:' + p.id));
  }
  if (data.startsWith('own:stock-shelf-add:') || data.startsWith('own:stock-shelf-set:')) {
    const mode = data.startsWith('own:stock-shelf-add:') ? 'add' : 'set';
    const rest = data.slice(('own:stock-shelf-' + mode + ':').length);
    const sep = rest.lastIndexOf(':');
    const p = findStockProduct(rest.slice(0, sep));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    const rawDays = rest.slice(sep + 1);
    if (mode === 'add' && rawDays === 'auto' && productExpiryDate(p)) {
      const expiresAt = productExpiryDate(p);
      pending.set(String(ctx.from.id), { type: 'stockItems', data: { productId: p.id, expiresAt } });
      return ctx.reply(stockAddPromptText(p, null, expiresAt), ownerNavMarkup('own:stock-view:' + p.id));
    }
    const shelfDays = rawDays === 'auto' ? productShelfDays(p) : parseShelfDays(rawDays);
    if (shelfDays === null) return ctx.reply('Masa aktifnya tidak kebaca, pilih tombolnya lagi ya.', stockShelfMarkup(p, mode));
    if (mode === 'add') {
      pending.set(String(ctx.from.id), { type: 'stockItems', data: { productId: p.id, shelfDays } });
      return ctx.reply(stockAddPromptText(p, shelfDays), ownerNavMarkup('own:stock-view:' + p.id));
    }
    return applyProductShelf(ctx, p, shelfDays);
  }
  if (data.startsWith('own:stock-shelf:')) {
    clearPending(ctx);
    const p = findStockProduct(data.slice('own:stock-shelf:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    return ctx.reply(stockShelfText(p, 'set'), stockShelfMarkup(p, 'set'));
  }
  if (data.startsWith('own:stock-view:')) {
    clearPending(ctx);
    const p = findStockProduct(data.slice('own:stock-view:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    return ctx.reply(stockViewText(p), stockViewMarkup(p));
  }
  if (data === 'own:stock-unhide-all') {
    clearPending(ctx);
    const n = hiddenStockKeys().size;
    state.stockHidden = [];
    await saveState();
    return ctx.reply('♻️ ' + n + ' slot stok yang dihapus sudah dimunculkan lagi di Stok Barang. Account stok yang dulu ikut terhapus tidak bisa balik ya.\n\n' + stockMenuText(), stockMenuMarkup());
  }
  if (data.startsWith('own:stock-del-slot-yes:')) {
    clearPending(ctx);
    const p = findStockProduct(data.slice('own:stock-del-slot-yes:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    const n = p.items.length;
    // Sembunyikan slot varian yang terhubung ke produk ini juga,
    // biar slotnya tidak muncul lagi walau pricelistnya masih ada.
    const hidden = hiddenStockKeys();
    hidden.add(stockKey(p.name));
    for (const slot of variantStockSlots(true)) {
      if (slot.stock?.id === p.id) hidden.add(slot.key);
    }
    state.stockHidden = [...hidden];
    state.stock = stockProducts().filter((x) => x.id !== p.id);
    await saveState();
    return ctx.reply('🗑️ Slot stok ' + p.name + ' sudah dihapus' + (n ? ' beserta ' + n + ' account stok di dalamnya' : '') + '. Slot ini tidak muncul lagi di Stok Barang.\n\nKalau nanti mau ditampilkan lagi, tekan ♻️ Munculkan Slot Dihapus di menu Stok Barang (account yang terhapus tidak bisa balik).\n\n' + stockMenuText(), stockMenuMarkup());
  }
  if (data.startsWith('own:stock-del-slot:')) {
    clearPending(ctx);
    const p = findStockProduct(data.slice('own:stock-del-slot:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    return ctx.reply('Yakin hapus slot / produk stok ini?\n\n📦 ' + p.name + '\nSisa stok: ' + p.items.length + ' account\n\nSlotnya hilang dari Stok Barang dan tidak muncul lagi walau variannya masih ada di pricelist. ' + (p.items.length ? p.items.length + ' account stok di dalamnya ikut terhapus permanen dan tidak bisa balik. ' : '') + 'Tombol order varian di pricelist tidak berubah; kalau ada order varian ini, kirim barangnya manual.\n\nKalau cuma mau kosongkan account-nya saja, tekan ⬅️ Kembali lalu 🗑️ Hapus Semua Stok.',
      Markup.inlineKeyboard([[Markup.button.callback('✅ Ya, Hapus Slot Ini', 'own:stock-del-slot-yes:' + p.id), Markup.button.callback('⬅️ Kembali', 'own:stock-view:' + p.id)], [Markup.button.callback('👑 Panel Owner', 'own:menu'), Markup.button.callback('🏠 Menu Utama', 'main:menu')]]));
  }
  if (data.startsWith('own:stock-del-one:')) {
    const p = findStockProduct(data.slice('own:stock-del-one:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    if (!p.items.length) return ctx.reply('Stok ' + p.name + ' sudah kosong.', stockViewMarkup(p));
    p.items.shift();
    await saveState();
    return ctx.reply('🗑️ 1 stok ' + p.name + ' sudah dihapus.\n🗃️ Sisa stok: ' + p.items.length + ' account.', stockViewMarkup(p));
  }
  if (data.startsWith('own:stock-del-all-yes:')) {
    const p = findStockProduct(data.slice('own:stock-del-all-yes:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    const n = p.items.length;
    p.items = [];
    await saveState();
    return ctx.reply('🗑️ Semua stok ' + p.name + ' (' + n + ') sudah dihapus. Sisa stok: 0.', stockViewMarkup(p));
  }
  if (data.startsWith('own:stock-del-all:')) {
    const p = findStockProduct(data.slice('own:stock-del-all:'.length));
    if (!p) return ctx.reply('Produk stoknya tidak ditemukan.', stockMenuMarkup());
    return ctx.reply('Yakin hapus semua stok ' + p.name + ' (' + p.items.length + ' account)? Yang sudah dihapus tidak bisa balik.',
      Markup.inlineKeyboard([[Markup.button.callback('✅ Ya, Hapus Semua', 'own:stock-del-all-yes:' + p.id), Markup.button.callback('⬅️ Kembali', 'own:stock-view:' + p.id)], [Markup.button.callback('👑 Panel Owner', 'own:menu'), Markup.button.callback('🏠 Menu Utama', 'main:menu')]]));
  }
  if (data === 'own:pl-menu') {
    clearPending(ctx);
    const cats = pricelistCategories();
    return ctx.reply(cats.length ? `🧾 EDIT PRICELIST\nKategori sekarang: ${cats.join(', ')}\n\nTekan ✏️ buat ganti isi pricelist kategori itu, atau ➕ Kategori Baru buat bikin kategori baru.` : '🧾 EDIT PRICELIST\nPricelist masih kosong. Tekan ➕ Kategori Baru, tulis nama kategorinya, terus tulis pricelistnya.', ownerPricelistMarkup());
  }
  if (data === 'own:pl-new') {
    pending.set(String(ctx.from.id), { type: 'plCategory' });
    return ctx.reply('Tulis nama kategori baru. Contoh: Streaming', ownerNavMarkup('own:pl-menu'));
  }
  if (data.startsWith('own:pl-edit:')) {
    const category = data.slice('own:pl-edit:'.length);
    pending.set(String(ctx.from.id), { type: 'plText', data: { category } });
    return ctx.reply(`Kirim pricelist baru buat kategori ${category}. Tulis bebas, contoh:\n\nCanva Head — Rp2.000\nCanva Sharing — Rp3.000`, ownerNavMarkup('own:pl-menu'));
  }
  if (data.startsWith('own:pl-del:')) {
    const category = data.slice('own:pl-del:'.length);
    delete state.pricelist[category];
    await saveState();
    return ctx.reply(`🗑️ Kategori ${category} sudah dihapus.`, ownerPricelistMarkup());
  }
  if (data === 'own:pl-clear') {
    state.pricelist = {};
    await saveState();
    return ctx.reply('🗑️ Semua pricelist sudah dihapus. Tekan ➕ Kategori Baru buat isi lagi.', ownerPricelistMarkup());
  }
  if (data === 'own:start-photo') {
    pending.set(String(ctx.from.id), { type: 'startPhoto' });
    return ctx.reply('Kirim foto buat tampilan pas orang tekan Start bot.', ownerNavMarkup('own:menu'));
  }
  if (data === 'own:start-photo-del') {
    state.startPhoto = '';
    await saveState();
    return ctx.reply('🗑️ Foto Start sudah dihapus, balik ke kartu member.', ownerMarkup());
  }
  if (data === 'own:welcome-toggle') {
    state.welcomeEnabled = !state.welcomeEnabled;
    await saveState();
    return ctx.reply(`Welcome sekarang ${state.welcomeEnabled ? 'ON' : 'OFF'}.`, ownerMarkup());
  }
  if (data === 'own:welcome-text') {
    pending.set(String(ctx.from.id), { type: 'welcomeText' });
    return ctx.reply('Kirim teks welcome baru. Pakai {name} buat nama anggota baru.', ownerNavMarkup('own:menu'));
  }
  if (data === 'own:welcome-photo') {
    pending.set(String(ctx.from.id), { type: 'welcomePhoto' });
    return ctx.reply('Kirim foto welcome baru.', ownerNavMarkup('own:menu'));
  }
  if (data === 'own:welcome-preview') {
    return sendWelcome(ctx, ctx.from, true);
  }
  if (data === 'own:welcome-reset') {
    state.welcomeText = DEFAULT_WELCOME;
    state.welcomePhoto = '';
    state.welcomeEnabled = true;
    await saveState();
    return ctx.reply('Welcome sudah direset.', ownerMarkup());
  }
  if (data === 'own:orders') {
    clearPending(ctx);
    const newOrders = (state.orders || []).filter((order) => order.status === 'baru' || order.status === 'proses').slice(-10);
    if (!newOrders.length) return ctx.reply('📦 Belum ada order baru/dalam proses yang masuk.', ownerMarkup());
    await ctx.reply('📦 Order masuk terakhir (' + newOrders.length + ' order status baru/dalam proses):');
    for (const order of newOrders) {
      await ctx.reply(adminOrderText(order), adminOrderMarkup(order.id));
      if (!order.forwarded) order.forwarded = true;
    }
    await saveState();
    return ctx.reply('⬅️ Kembali ke Panel Owner, atau 🏠 Menu Utama:', ownerNavMarkup('own:menu'));
  }
  if (data === 'own:broadcast') {
    pending.set(String(ctx.from.id), { type: 'broadcast' });
    return ctx.reply(`📢 Kirim teks pemberitahuan yang mau disebar ke ${Object.keys(state.groups).length} grup.`, ownerNavMarkup('own:menu'));
  }
  if (data === 'own:broadcast-send') {
    const item = pending.get(String(ctx.from.id));
    if (!item?.data?.text) return ctx.reply('Pemberitahuannya sudah kedaluwarsa, buat lagi ya.', ownerMarkup());
    pending.delete(String(ctx.from.id));
    let ok = 0;
    for (const chatId of Object.keys(state.groups)) {
      try {
        await bot.telegram.sendMessage(chatId, item.data.text);
        ok++;
      } catch {}
    }
    return ctx.reply(`✅ Pemberitahuan terkirim ke ${ok} grup.`, ownerMarkup());
  }
  if (data === 'own:cancel') {
    pending.delete(String(ctx.from.id));
    return ctx.reply('Dibatalkan.', ownerMarkup());
  }
});

bot.on('photo', async (ctx) => {
  rememberGroup(ctx);
  const item = pending.get(String(ctx.from.id));
  if (isOwner(ctx) && item?.type === 'orderSend') {
    const order = findOrder(item.data?.orderId);
    if (!order) { pending.delete(String(ctx.from.id)); return ctx.reply('Ordernya tidak ditemukan.', ownerNavMarkup('own:orders')); }
    if (order.status !== 'baru' && order.status !== 'proses') { pending.delete(String(ctx.from.id)); return ctx.reply('Order #' + order.id + ' statusnya sudah ' + order.status + '.', ownerNavMarkup('own:orders')); }
    const caption = (ctx.message.caption || '').trim();
    if (!caption) {
      // Foto tanpa caption = pesan Barang tanpa account. Coba stok bot
      // dulu; kalau stok tidak ada, JANGAN tandai selesai — minta owner
      // kirim account-nya sebagai teks / caption foto.
      const auto = await trySendFromStock(ctx, order);
      if (auto.sent) {
        pending.delete(String(ctx.from.id));
        const ownerIsBuyer = String(order.buyerId) === String(ctx.from.id);
        return ctx.reply('✅ Barang order #' + order.id + ' terkirim otomatis dari stok bot (' + auto.product.name + '), sisa stok ' + auto.product.items.length + '. Order selesai.' +
          (ownerIsBuyer ? '\n\n🔑 Account yang terkirim (tes sendiri):\n\n' + auto.accountTexts.join('\n\n━━━━━━━━━━━━━━\n\n') : ''),
          { ...ownerNavMarkup('own:orders'), disable_web_page_preview: true });
      }
      return ctx.reply('⚠️ Foto itu tidak ada caption account-nya, jadi belum aku kirim ke pembeli dan order #' + order.id + ' belum selesai.\n\nKirim account-nya sekarang sebagai teks biasa, atau kirim foto lagi dengan caption berisi account-nya. Nanti bot teruskan ke pembeli lengkap dengan account-nya.', ownerNavMarkup('own:orders'));
    }
    pending.delete(String(ctx.from.id));
    try {
      await bot.telegram.sendMessage(order.buyerId, barangOrderText(order, [caption]),
        { disable_web_page_preview: true });
      await bot.telegram.sendPhoto(order.buyerId, ctx.message.photo.at(-1).file_id,
        { caption: '📦 Foto barang order #' + order.id });
    } catch {
      return ctx.reply('Gagal kirim barang ke pembeli order #' + order.id + ', coba lagi ya.', ownerNavMarkup('own:orders'));
    }
    order.status = 'selesai';
    await saveState();
    const ownerIsBuyer = String(order.buyerId) === String(ctx.from.id);
    return ctx.reply('✅ Barang order #' + order.id + ' terkirim ke pembeli, order selesai.' +
      (ownerIsBuyer ? '\n\n🔑 Account yang terkirim (tes sendiri):\n\n' + caption : ''),
      { ...ownerNavMarkup('own:orders'), disable_web_page_preview: true });
  }
  if (isOwner(ctx) && item?.type === 'startPhoto') {
    state.startPhoto = ctx.message.photo.at(-1).file_id;
    pending.delete(String(ctx.from.id));
    await saveState();
    return ctx.reply('🖼️ Foto Start sudah diganti. Coba tekan /start buat lihat.', ownerMarkup());
  }
  if (isOwner(ctx) && item?.type === 'welcomePhoto') {
    state.welcomePhoto = ctx.message.photo.at(-1).file_id;
    pending.delete(String(ctx.from.id));
    await saveState();
    return ctx.reply('🖼️ Foto welcome sudah diganti.', ownerMarkup());
  }

  if (isPrivate(ctx)) {
    // Payment proof: buyer, or owner testing as buyer. Pending Kirim Barang/welcome/start above already returned, so they still take priority.
    const mine = state.orders.filter((o) => String(o.buyerId) === String(ctx.from.id));
    const order = mine.filter((o) => o.status === 'proses').at(-1) || mine.filter((o) => o.status === 'baru').at(-1);
    const fileId = ctx.message.photo.at(-1).file_id;
    const buyer = ctx.from.username ? '@' + ctx.from.username : (ctx.from.first_name || '-');
    const note = ctx.message.caption ? '\n\nCatatan pembeli: ' + ctx.message.caption.slice(0, 500) : '';
    const adminId = isOwner(ctx) ? String(ctx.from.id) : adminChatId(); if (isOwner(ctx) && !order) return ctx.reply('📷 Fotonya sudah diterima, tapi kamu belum punya order aktif (baru/dalam proses).', mainMarkup(ctx));
    if (order) {
      let forwarded = false;
      if (adminId) {
        try {
          await bot.telegram.sendPhoto(adminId, fileId, {
            caption: '🧾 BUKTI PEMBAYARAN\n\nOrder #' + order.id + '\nNama pembeli: ' + (order.nama || order.buyerName || buyer) + '\nUsername: ' + buyer + '\nProduk/Tipe: ' + order.produk + '\nJumlah: ' + order.jumlah + '\nStatus order: ' + order.status + note,
            ...adminOrderMarkup(order.id),
          });
          forwarded = true;
        } catch (e) { console.error('Gagal teruskan bukti pembayaran:', e?.message || e); }
      }
      if (!forwarded) return ctx.reply('🧾 Bukti pembayaran order #' + order.id + ' sudah diterima, tapi bot gagal meneruskannya ke admin. Tolong hubungi admin ya, jangan kirim pembayaran lagi.', mainMarkup(ctx));
      if (isOwner(ctx)) return; // foto bukti + tombolnya sudah jadi konfirmasi, jangan dobel
      return ctx.reply('🧾 Bukti pembayaran order #' + order.id + ' sudah diterima dan diteruskan ke admin. Admin lagi cek, sabar ya, jangan rush 🙏', mainMarkup(ctx));
    }
    if (adminId) {
      try {
        await bot.telegram.sendPhoto(adminId, fileId, {
          caption: '📷 FOTO DARI PEMBELI TANPA ORDER AKTIF\n\nNama: ' + (ctx.from.first_name || '-') + '\nUsername: ' + buyer + '\nID pembeli: ' + ctx.from.id + '\nPembeli ini tidak punya order aktif (baru/proses).' + note,
        });
      } catch (e) { console.error('Gagal teruskan foto pembeli:', e?.message || e); }
    }
    return ctx.reply('📷 Fotonya sudah diterima. Ini bukti pembayaran untuk order apa ya? Kamu belum punya order aktif. Kalau mau order, tekan tombol Order dulu ya, lalu kirim bukti pembayarannya setelah order dibuat.', mainMarkup(ctx));
  }
});

bot.on('text', async (ctx) => {
  rememberGroup(ctx);
  const text = ctx.message.text.trim();
  if (await handleSpam(ctx, text)) return;
  if (isOwner(ctx) && !isPrivate(ctx) && (text === '.' || /^mod$/i.test(text))) {
    const target = ctx.message.reply_to_message?.from;
    if (!target) return ctx.reply('Reply pesan orangnya dulu, lalu ketik titik (.) buat tombol Kick/Mute/Hapus.');
    const who = target.username ? `@${target.username}` : (target.first_name || 'member');
    return ctx.reply(`🛡️ Moderasi ${who} — klik tombolnya:`,
      modMarkup(ctx.chat.id, target.id, ctx.message.reply_to_message.message_id));
  }
  if (text.startsWith('/')) return;

  const item = pending.get(String(ctx.from.id));
  if (isOwner(ctx) && isPrivate(ctx) && item) {
    if (item.type === 'orderSend') {
      const order = findOrder(item.data?.orderId);
      pending.delete(String(ctx.from.id));
      if (!order) return ctx.reply('Ordernya tidak ditemukan.', ownerNavMarkup('own:orders'));
      if (order.status !== 'baru' && order.status !== 'proses') return ctx.reply('Order #' + order.id + ' statusnya sudah ' + order.status + '.', ownerNavMarkup('own:orders'));
      try {
        await bot.telegram.sendMessage(order.buyerId, barangOrderText(order, [text]),
          { disable_web_page_preview: true });
      } catch {
        return ctx.reply('Gagal kirim barang ke pembeli order #' + order.id + ', coba lagi ya.', ownerNavMarkup('own:orders'));
      }
      order.status = 'selesai';
      await saveState();
      const ownerIsBuyer = String(order.buyerId) === String(ctx.from.id);
      return ctx.reply('✅ Barang order #' + order.id + ' terkirim ke pembeli, order selesai.' +
        (ownerIsBuyer ? '\n\n🔑 Account yang terkirim (tes sendiri):\n\n' + text : ''),
        { ...ownerNavMarkup('own:orders'), disable_web_page_preview: true });
    }
    if (item.type === 'stockProduct') {
      const name = stockCanonicalName(text.slice(0, 60).trim());
      if (!name) return ctx.reply('Nama produknya kosong, tulis lagi ya. Contoh: AM private 1 tahun', ownerNavMarkup('own:stock-menu'));
      mergeDuplicateStock();
      let p = stockProducts().find((x) => stockKey(x.name) === stockKey(name));
      if (!p) {
        p = { id: crypto.randomBytes(3).toString('hex'), name, items: [] };
        stockProducts().push(p);
        await saveState();
      }
      return ctx.reply(stockShelfText(p, 'add'), stockShelfMarkup(p, 'add'));
    }
    if (item.type === 'stockExpiryDate' || item.type === 'stockShelfCustom') {
      const p = findStockProduct(item.data?.productId);
      const mode = item.data?.mode;
      if (!p || !['add', 'set'].includes(mode)) { pending.delete(String(ctx.from.id)); return ctx.reply('Produk stoknya tidak ditemukan, coba dari Panel Owner → Stok Barang lagi ya.', ownerMarkup()); }
      // Tanggal kadaluarsa langsung, mis. 1 Oktober 2027.
      const parsedDate = parseExpiryDate(text);
      if (parsedDate?.past) return ctx.reply('Tanggalnya sudah lewat beb, tulis tanggal yang belum lewat ya. Contoh: 1 Oktober 2027.', ownerNavMarkup('own:stock-view:' + p.id));
      if (parsedDate?.expiresAt) {
        pending.delete(String(ctx.from.id));
        if (mode === 'add') {
          pending.set(String(ctx.from.id), { type: 'stockItems', data: { productId: p.id, expiresAt: parsedDate.expiresAt } });
          return ctx.reply(stockAddPromptText(p, null, parsedDate.expiresAt), ownerNavMarkup('own:stock-view:' + p.id));
        }
        return applyProductExpiryDate(ctx, p, parsedDate.expiresAt);
      }
      if (item.type === 'stockExpiryDate') return ctx.reply('Tanggalnya tidak kebaca. Tulis contoh: 1 Oktober 2027, 1 Okt 2027, atau 01/10/2027.', ownerNavMarkup('own:stock-view:' + p.id));
      const shelfDays = parseShelfDays(text);
      if (shelfDays === null) return ctx.reply('Masa aktifnya tidak kebaca. Tulis contoh: 7 hari, 2 minggu, 1 bulan, 1 tahun, tanpa, atau tanggal kadaluarsa 1 Oktober 2027.', ownerNavMarkup('own:stock-view:' + p.id));
      pending.delete(String(ctx.from.id));
      if (mode === 'add') {
        pending.set(String(ctx.from.id), { type: 'stockItems', data: { productId: p.id, shelfDays } });
        return ctx.reply(stockAddPromptText(p, shelfDays), ownerNavMarkup('own:stock-view:' + p.id));
      }
      return applyProductShelf(ctx, p, shelfDays);
    }
    if (item.type === 'stockItems') {
      const p = findStockProduct(item.data?.productId);
      pending.delete(String(ctx.from.id));
      if (!p) return ctx.reply('Produk stoknya tidak ditemukan, coba dari Panel Owner → Stok Barang lagi ya.', ownerMarkup());
      const items = parseStockItems(text);
      if (!items.length) return ctx.reply('Account-nya kosong, stok tidak ditambah.', stockViewMarkup(p));
      const directExpiry = item.data?.expiresAt || null;
      const shelfDays = directExpiry ? null
        : item.data?.shelfDays === undefined || item.data?.shelfDays === null
          ? productShelfDays(p) : Number(item.data.shelfDays);
      const now = Date.now();
      const expiresAt = directExpiry || (shelfDays > 0 ? new Date(now + shelfDays * DAY_MS).toISOString() : null);
      for (const chunk of items) {
        p.items.push({ id: crypto.randomBytes(3).toString('hex'), text: chunk.slice(0, 3000), addedAt: new Date(now).toISOString(), shelfDays, expiresAt });
      }
      await saveState();
      return ctx.reply('✅ ' + items.length + ' stok ' + p.name + ' sudah masuk bot.\n🗃️ Sisa stok sekarang: ' + p.items.length + ' account.' +
        (directExpiry
          ? '\n📅 Kadaluarsa: ' + formatExpiryDate(expiresAt) + ', lewat tanggal itu stok ini otomatis dihapus + kamu dapat notif.'
          : expiresAt ? '\n⏳ Masa aktif: ' + shelfLabel(shelfDays) + ' — kadaluarsa ' + formatExpiryDate(expiresAt) + ', lewat itu stok ini otomatis dihapus + kamu dapat notif.' : '\n⏳ Masa aktif: Tanpa kadaluarsa.') +
        '\n\nAksesnya di Panel Owner › 🗃️ Stok Barang › 📦 ' + p.name + '.\nNanti pas order masuk dan kamu tekan 📦 Kirim Barang, bot kirim stok ini ke pembeli terus menghapusnya dari bot.', stockViewMarkup(p));
    }
    if (item.type === 'welcomeText') {
      state.welcomeText = text;
      pending.delete(String(ctx.from.id));
      await saveState();
      return ctx.reply('✏️ Teks welcome sudah diganti.', ownerMarkup());
    }
    if (item.type === 'plCategory') {
      const category = text.slice(0, 40);
      pending.set(String(ctx.from.id), { type: 'plText', data: { category } });
      return ctx.reply(`Kategori: ${category}\n\nSekarang kirim pricelistnya. Tulis bebas, contoh:\n\nCanva Head — Rp2.000\nCanva Sharing — Rp3.000`, ownerNavMarkup('own:pl-menu'));
    }
    if (item.type === 'plText') {
      state.pricelist[item.data.category] = text;
      pending.delete(String(ctx.from.id));
      await saveState();
      const vars = parsePricelistVariants(item.data.category, text);
      const varLines = vars.length
        ? '\n\nTombol varian pembeli + stoknya:\n' + vars.map((v) => '• 📦 ' + v.name + (v.price ? ' — ' + v.price : '') + ' — sisa stok ' + (stockForVariantName(v.name)?.items.length || 0)).join('\n') +
          '\n\nIsi stoknya di Panel Owner › 🗃️ Stok Barang › tekan tombol variannya.'
        : '\n\n⚠️ Belum ada varian kebaca. Tulis tiap varian 1 baris ada harganya, contoh:\nCanva Head — Rp2.000\nCanva Sharing — Rp3.000';
      return ctx.reply(`✅ Pricelist kategori ${item.data.category} sudah disimpan.` + varLines, ownerPricelistMarkup());
    }
    if (item.type === 'broadcast') {
      pending.set(String(ctx.from.id), { type: 'broadcastConfirm', data: { text } });
      return ctx.reply(`📢 Preview pemberitahuan ke ${Object.keys(state.groups).length} grup:\n\n${text}\n\nKirim sekarang?`,
        Markup.inlineKeyboard([[Markup.button.callback('✅ Kirim', 'own:broadcast-send'), Markup.button.callback('⬅️ Kembali', 'own:cancel')], [Markup.button.callback('🏠 Menu Utama', 'main:menu')]]));
    }
  }

  const orderPending = pending.get('order:' + ctx.from.id);
  if (orderPending?.type === 'order') {
    if (/^batal$/i.test(text)) {
      pending.delete('order:' + ctx.from.id);
      return ctx.reply('Order dibatalkan.', mainMarkup(ctx));
    }
    const pend = orderPending.data || {};
    if (/^(nama|produk\/tipe|produk|tipe|jumlah|catatan)\s*:/im.test(text)) {
      // Format lama tetap diterima kalau ada yang terlanjur kirim.
      const fields = parseOrderFormat(text);
      return submitOrder(ctx, fields, fields.jumlah, pend.produk, pend.back || 'main:menu', pend);
    }
    if (pend.produk && text.length <= 60) {
      // Ketik nama saja = ganti nama, lalu pilih jumlah (tekan angka 1-5).
      pend.nama = text;
      pending.set('order:' + ctx.from.id, { type: 'order', data: pend });
      return ctx.reply('📦 ' + pend.produk + (pend.harga ? ' — ' + pend.harga : '') + '\nNama: ' + pend.nama + (ctx.from.username ? ' (@' + ctx.from.username + ')' : '') + '\n\nPilih jumlah: tekan angka 1-5 di bawah buat order.', orderQtyMarkup(pend.back || 'main:menu'));
    }
    return ctx.reply('Pilih variannya dulu ya 🙏', pricelistCategories().length ? pricelistMarkup(ctx) : mainMarkup(ctx));
  }
  if (/^(admin|max|panggil admin|admin max)$/i.test(text)) return callAdmin(ctx);

  // Kata kunci produk: "capcut", "canva", "netflix", "yt", dst langsung keluar pricelistnya.
  if (text.length <= 30) {
    const product = await findProduct(text);
    if (product) return sendProductPricelist(ctx, product);
    const listItem = text.toLowerCase();
    if (LIST_ITEMS.includes(listItem)) return ctx.reply(listUnavailableText(listItem), askAdminMarkup('list:menu'));
  }
});

bot.catch((error) => console.error('Bot error', error));

// Cek stok kadaluarsa berkala, biar tetap terhapus + owner dapat notif
// walau tidak ada yang membuka menu/order.
const expiryTimer = setInterval(() => {
  if (purgeExpiredStock() > 0) saveState().catch(() => {});
  flushExpiryNotices().catch(() => {});
}, 10 * 60 * 1000);
if (expiryTimer.unref) expiryTimer.unref();

loadState().then(async () => {
  purgeExpiredStock();
  await flushExpiryNotices().catch(() => {});
  console.log('BEAST notify bot online');
  return bot.launch();
}).catch((error) => console.error('Bot launch gagal', error));

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

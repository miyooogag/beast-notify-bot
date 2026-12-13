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
  'Ketik nama produk buat lihat harga, contoh: am, capcut, canva, neflix, disney, yt',
  'Atau tekan tombol Pricelist di bawah.',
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
  pricelist: {}, // kategori -> teks pricelist yang diisi owner sendiri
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
      state = { ...state, ...parsed, groups: parsed.groups || {}, pricelist: parsed.pricelist || {}, startPhoto: parsed.startPhoto || state.startPhoto };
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

function isOwner(ctx) {
  if (!ctx.from) return false;
  if (ADMIN_ID && String(ctx.from.id) === ADMIN_ID) return true;
  return (ctx.from.username || '').toLowerCase() === ADMIN_USERNAME;
}

function isPrivate(ctx) {
  return ctx.chat?.type === 'private';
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

function pricelistMarkup() {
  const categories = pricelistCategories();
  const rows = [];
  for (let i = 0; i < categories.length; i += 2) {
    rows.push(categories.slice(i, i + 2).map((category) =>
      Markup.button.callback(`⚡ ${category}`, `pl:${category}`)));
  }
  return Markup.inlineKeyboard(rows);
}

function pricelistMenuText() {
  if (!pricelistCategories().length) return '⚡━━━ PRICELIST BEAST STORE ━━━⚡\nPricelist lagi disiapkan admin, tanya stock langsung ke admin ya.';
  return '⚡━━━ PRICELIST BEAST STORE ━━━⚡\nPilih kategori:';
}

const LIST_ITEMS = [
  'aiodrama', 'am', 'amazon', 'apple music', 'apple tv', 'b', 'bstation', 'canva', 'cc', 'crunchyroll',
  'd', 'dazzcam', 'disney', 'dramabox', 'dramawave', 'duolingo', 'filmkita', 'fizzo novel', 'gemini', 'getcontact',
  'goodnotes', 'gpt', 'hbo', 'humata', 'ibis paint', 'iqiyi', 'lightroom', 'llovepdf', 'loklok', 'meitu',
  'melolo', 'moviebox', 'n', 'netflix', 'nokos', 'oldroll', 'p', 'pay', 'prime video', 'r',
  'rcti', 'reelshort', 'remini', 'scribd', 'shortmax', 'spo', 'strava', 'sunshiroll', 'vidio', 'viki',
  'vision+', 'viu', 'wetv', 'wibuku', 'wink', 'wps', 'youku', 'yt', 'zoom',
];

const LIST_ALIASES = {
  cc: 'capcut',
  yt: 'youtube',
  am: 'alight',
  spo: 'spotify',
  gpt: 'chatgpt',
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
    'Silakan ketik nama list untuk melihat detailnya.',
  ].join('\n');
}

function listMarkup() {
  const rows = [];
  for (let i = 0; i < LIST_ITEMS.length; i += 3) {
    rows.push(LIST_ITEMS.slice(i, i + 3).map((item) => Markup.button.callback(item, 'list:item:' + item)));
  }
  rows.push([Markup.button.callback('⚡ Pricelist', 'pl:menu'), Markup.button.callback('📣 Panggil Admin', 'call:admin')]);
  return Markup.inlineKeyboard(rows);
}

function listUnavailableText(item) {
  return ['✅ List ' + item + ' tersedia di BEAST STORE.', '', 'Pricelist-nya lagi disiapkan admin. Silakan tanya stock & harga ke admin ya 🙏'].join('\n');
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
  rows.push([Markup.button.callback('⬅️ Panel Owner', 'own:menu')]);
  return Markup.inlineKeyboard(rows);
}

const ALIASES = [
  [/^(am|alightmotion|alightmation|alight motion)$/i, /alight/i],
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

async function findProduct(keyword) {
  const clean = keyword.trim().toLowerCase();
  const terms = [clean];
  for (const [alias, pattern] of ALIASES) {
    if (alias.test(clean)) terms.push(pattern.source.replace(/\\/g, ''));
  }
  for (const [category, text] of Object.entries(state.pricelist || {})) {
    const haystack = `${category}\n${text}`.toLowerCase();
    if (terms.some((term) => term && haystack.includes(term.split('|')[0]))) {
      return { name: category, customText: text, variants: [] };
    }
  }
  return null;
}

async function callAdmin(ctx) {
  const who = ctx.from?.username ? `@${ctx.from.username}` : (ctx.from?.first_name || 'member');
  const where = ctx.chat?.type === 'private' ? 'chat pribadi bot' : `grup ${ctx.chat?.title || ''}`;
  await bot.telegram.sendMessage(
    ADMIN_ID || `@${ADMIN_USERNAME}`,
    `📣 PANGGILAN ADMIN\nDari: ${who}\nDi: ${where}\n\nAda yang manggil Admin Max, cek grup ya.`,
  ).catch(() => {});
  return ctx.reply(`📣 Admin Max dipanggil...\n@${ADMIN_USERNAME} ada yang butuh bantuan nih, ditunggu ya. Sabar, jangan rush admin 🙏`, mainMarkup(ctx));
}

function mainMarkup(ctx) {
  const rows = [
    [Markup.button.callback('📋 Daftar List', 'list:menu'), Markup.button.callback('⚡ Pricelist', 'pl:menu')],
    [Markup.button.callback('📣 Panggil Admin', 'call:admin')],
  ];
  if (isOwner(ctx)) rows.push([Markup.button.callback('👑 Panel Owner', 'own:menu')]);
  return Markup.inlineKeyboard(rows);
}

function ownerMarkup() {
  return Markup.inlineKeyboard([
    [Markup.button.callback(state.welcomeEnabled ? '🟢 Welcome: ON' : '🔴 Welcome: OFF', 'own:welcome-toggle')],
    [Markup.button.callback('✏️ Ganti Teks Welcome', 'own:welcome-text'), Markup.button.callback('🖼️ Ganti Foto Welcome', 'own:welcome-photo')],
    [Markup.button.callback('👁️ Preview Welcome', 'own:welcome-preview'), Markup.button.callback('↩️ Reset Welcome', 'own:welcome-reset')],
    [Markup.button.callback('📢 Kirim Pemberitahuan', 'own:broadcast')],
    [Markup.button.callback('🧾 Edit Pricelist', 'own:pl-menu')],
    [Markup.button.callback('🖼️ Ganti Foto Start', 'own:start-photo'), Markup.button.callback('🗑️ Hapus Foto Start', 'own:start-photo-del')],
    [Markup.button.callback('⚡ Pricelist', 'pl:menu')],
  ]);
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

async function sendWelcome(ctx, member) {
  if (!state.welcomeEnabled) return;
  const name = member.first_name || member.username || 'kak';
  const text = state.welcomeText.replaceAll('{name}', name);
  const markup = Markup.inlineKeyboard([
    [Markup.button.callback('📋 Daftar List', 'list:menu'), Markup.button.callback('⚡ Pricelist', 'pl:menu')],
    [Markup.button.callback('📣 Panggil Admin', 'call:admin')],
  ]);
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
    'Ketik nama produk buat lihat harga langsung, contoh: am, capcut, canva, neflix, disney, yt',
    '',
    'Atau tekan tombol Pricelist di bawah.',
  ].join('\n');
  if (state.startPhoto) {
    await ctx.replyWithPhoto(state.startPhoto, { caption, ...mainMarkup(ctx) })
      .catch(() => ctx.reply(caption, mainMarkup(ctx)));
    return;
  }
  try {
    const card = await memberCard(ctx.from);
    await ctx.replyWithPhoto({ source: card }, { caption, ...mainMarkup(ctx) });
  } catch {
    await ctx.reply(caption, mainMarkup(ctx));
  }
});

bot.command(['menu', 'help'], async (ctx) => {
  rememberGroup(ctx);
  await ctx.reply('⚡ BEAST STORE ⚡\nKetik nama produk atau tekan Pricelist.', mainMarkup(ctx));
});

bot.command(['list', 'daftar', 'daftarlist'], async (ctx) => {
  rememberGroup(ctx);
  return ctx.reply(listText(), listMarkup());
});

bot.command(['pricelist', 'harga', 'price'], async (ctx) => {
  rememberGroup(ctx);
  const arg = ctx.message.text.replace(/^\/\w+(@\S+)?\s*/i, '').trim();
  if (arg) {
    const product = await findProduct(arg);
    if (product) return ctx.reply(productText(product), mainMarkup(ctx));
  }
  return ctx.reply(pricelistMenuText(), pricelistMarkup());
});

bot.command(['admin', 'panggiladmin', 'max'], async (ctx) => {
  rememberGroup(ctx);
  return callAdmin(ctx);
});

bot.command('owner', async (ctx) => {
  if (!isOwner(ctx)) return; // panel owner disembunyikan dari orang lain
  if (!isPrivate(ctx)) {
    await bot.telegram.sendMessage(ctx.from.id, '👑 PANEL OWNER BEAST STORE', ownerMarkup()).catch(() => {});
    return;
  }
  return ctx.reply('👑 PANEL OWNER BEAST STORE', ownerMarkup());
});

bot.command(['broadcast', 'notify', 'pengumuman'], async (ctx) => {
  if (!isOwner(ctx)) return;
  if (!isPrivate(ctx)) return ctx.reply('Kirim pemberitahuan lewat chat pribadi bot ya.');
  const arg = ctx.message.text.replace(/^\/\w+(@\S+)?\s*/i, '').trim();
  if (!arg) {
    pending.set(String(ctx.from.id), { type: 'broadcast' });
    return ctx.reply(`📢 Kirim teks pemberitahuan yang mau disebar ke ${Object.keys(state.groups).length} grup.`);
  }
  pending.set(String(ctx.from.id), { type: 'broadcastConfirm', data: { text: arg } });
  return ctx.reply(`📢 Preview pemberitahuan ke ${Object.keys(state.groups).length} grup:\n\n${arg}\n\nKirim sekarang?`,
    Markup.inlineKeyboard([[Markup.button.callback('✅ Kirim', 'own:broadcast-send'), Markup.button.callback('❌ Batal', 'own:cancel')]]));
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
  await ctx.answerCbQuery().catch(() => {});

  if (data === 'list:menu') return ctx.reply(listText(), listMarkup());
  if (data.startsWith('list:item:')) {
    const item = data.slice('list:item:'.length);
    if (!LIST_ITEMS.includes(item)) return;
    const product = await findListProduct(item);
    if (product) return ctx.reply(productText(product), mainMarkup(ctx));
    return ctx.reply(listUnavailableText(item), mainMarkup(ctx));
  }
  if (data === 'pl:menu') {
    return ctx.reply(pricelistMenuText(), pricelistMarkup());
  }
  if (data.startsWith('pl:')) {
    const category = data.slice(3);
    const text = (state.pricelist || {})[category];
    if (!text) return ctx.reply('Kategori ini lagi kosong.');
    return ctx.reply(`⚡━━━ PRICELIST ${category.toUpperCase()} ━━━⚡\n\n${text}`, mainMarkup(ctx));
  }

  if (data === 'call:admin') return callAdmin(ctx);
  if (!isOwner(ctx)) return;
  if (data === 'own:menu') return ctx.reply('👑 PANEL OWNER BEAST STORE', ownerMarkup());
  if (data === 'own:pl-menu') {
    const cats = pricelistCategories();
    return ctx.reply(cats.length ? `🧾 EDIT PRICELIST\nKategori sekarang: ${cats.join(', ')}\n\nTekan ✏️ buat ganti isi pricelist kategori itu, atau ➕ Kategori Baru buat bikin kategori baru.` : '🧾 EDIT PRICELIST\nPricelist masih kosong. Tekan ➕ Kategori Baru, tulis nama kategorinya, terus tulis pricelistnya.', ownerPricelistMarkup());
  }
  if (data === 'own:pl-new') {
    pending.set(String(ctx.from.id), { type: 'plCategory' });
    return ctx.reply('Tulis nama kategori baru. Contoh: Streaming');
  }
  if (data.startsWith('own:pl-edit:')) {
    const category = data.slice('own:pl-edit:'.length);
    pending.set(String(ctx.from.id), { type: 'plText', data: { category } });
    return ctx.reply(`Kirim pricelist baru buat kategori ${category}. Tulis bebas, contoh:\n\n★ CapCut Pro\n◆ sharing 7d — Rp7.000\n◆ privat 7d — Rp10.000`);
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
    return ctx.reply('Kirim foto buat tampilan pas orang tekan Start bot.');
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
    return ctx.reply('Kirim teks welcome baru. Pakai {name} buat nama anggota baru.');
  }
  if (data === 'own:welcome-photo') {
    pending.set(String(ctx.from.id), { type: 'welcomePhoto' });
    return ctx.reply('Kirim foto welcome baru.');
  }
  if (data === 'own:welcome-preview') {
    return sendWelcome(ctx, ctx.from);
  }
  if (data === 'own:welcome-reset') {
    state.welcomeText = DEFAULT_WELCOME;
    state.welcomePhoto = '';
    state.welcomeEnabled = true;
    await saveState();
    return ctx.reply('Welcome sudah direset.', ownerMarkup());
  }
  if (data === 'own:broadcast') {
    pending.set(String(ctx.from.id), { type: 'broadcast' });
    return ctx.reply(`📢 Kirim teks pemberitahuan yang mau disebar ke ${Object.keys(state.groups).length} grup.`);
  }
  if (data === 'own:broadcast-send') {
    const item = pending.get(String(ctx.from.id));
    if (!item?.data?.text) return ctx.reply('Pemberitahuannya sudah kedaluwarsa, buat lagi ya.');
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
});

bot.on('text', async (ctx) => {
  rememberGroup(ctx);
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;

  const item = pending.get(String(ctx.from.id));
  if (isOwner(ctx) && isPrivate(ctx) && item) {
    if (item.type === 'welcomeText') {
      state.welcomeText = text;
      pending.delete(String(ctx.from.id));
      await saveState();
      return ctx.reply('✏️ Teks welcome sudah diganti.', ownerMarkup());
    }
    if (item.type === 'plCategory') {
      const category = text.slice(0, 40);
      pending.set(String(ctx.from.id), { type: 'plText', data: { category } });
      return ctx.reply(`Kategori: ${category}\n\nSekarang kirim pricelistnya. Tulis bebas, contoh:\n\n★ CapCut Pro\n◆ sharing 7d — Rp7.000\n◆ privat 7d — Rp10.000`);
    }
    if (item.type === 'plText') {
      state.pricelist[item.data.category] = text;
      pending.delete(String(ctx.from.id));
      await saveState();
      return ctx.reply(`✅ Pricelist kategori ${item.data.category} sudah disimpan.`, ownerPricelistMarkup());
    }
    if (item.type === 'broadcast') {
      pending.set(String(ctx.from.id), { type: 'broadcastConfirm', data: { text } });
      return ctx.reply(`📢 Preview pemberitahuan ke ${Object.keys(state.groups).length} grup:\n\n${text}\n\nKirim sekarang?`,
        Markup.inlineKeyboard([[Markup.button.callback('✅ Kirim', 'own:broadcast-send'), Markup.button.callback('❌ Batal', 'own:cancel')]]));
    }
  }

  if (/^(admin|max|panggil admin|admin max)$/i.test(text)) return callAdmin(ctx);

  // Kata kunci produk: "am", "capcut", "neflix", dst langsung keluar pricelistnya.
  if (text.length <= 30) {
    const product = await findProduct(text);
    if (product) return ctx.reply(productText(product), mainMarkup(ctx));
    const listItem = text.toLowerCase();
    if (LIST_ITEMS.includes(listItem)) return ctx.reply(listUnavailableText(listItem), mainMarkup(ctx));
  }
});

bot.catch((error) => console.error('Bot error', error));

loadState().then(() => {
  console.log('BEAST notify bot online');
  return bot.launch();
}).catch((error) => console.error('Bot launch gagal', error));

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

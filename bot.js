// Türkiye Pati Canlar — 7/24 WhatsApp otomatik cevap botu (bulutta çalışır, Mac gerekmez)
// Bağlantı: Baileys (bağlı cihaz). Oturum + durum: Cloudflare Worker (pati-canlar-wa) → D1.
// Her mesajı Workers AI (Llama 3.3) okuyup cevaplar. IBAN ve dekont teşekkürü onaylı SABİT metinle gider (AI IBAN yazmaz).
// Yetkili telefondan elle yazınca o sohbette AI 12 saat susar.
import http from "node:http";
import makeWASocket, { Browsers, BufferJSON, DisconnectReason, initAuthCreds, proto } from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

const WORKER = process.env.WORKER_URL || "https://pati-canlar-wa.pasamyedek10.workers.dev";
const KEY = process.env.BOT_KEY;
const PORT = Number(process.env.PORT || 3000);
const MERGE_MS = 8000;            // arka arkaya gelen mesajları birleştir
const MAX_AGE_S = 6 * 3600;       // bundan eski mesajlara cevap verme
const H = 3600e3;
if (!KEY) { console.error("BOT_KEY yok"); process.exit(1); }

// ---------- Onaylı metinler ----------
const IBAN_METNI = `Desteğiniz için gönülden teşekkür ederiz 💛🐾 Bir paket mama bile bir canın bu gece tok uyuması demek.

Bağışınızı aşağıdaki hesaba gönderebilirsiniz 👇

IBAN: TR76 0006 7010 0000 0035 7062 73
Alıcı: Burak Duru
Banka: Yapı Kredi

📝 Açıklamaya lütfen "Patili Can Dostlar Derneği - Mama bağışı" yazın.

🧾 Teyit için dekontu bu sohbete iletmeniz gerekiyor; dilerseniz isim soyisim ve gönderdiğiniz tutarı yazmanız da yeterlidir.

Küçük canlarımız için her şey önemli, çok sağ olun 🙏`;

const DEKONT_METNI = `Dekontunuz bize ulaştı, gönülden teşekkür ederiz 💛🐾

Bağışınız kayda alındı ve canlarımızın maması için kullanılacak. Sizin gibi güzel kalpli insanlar sayesinde sokaktaki dostlarımız yalnız değil.

Küçük canlarımız için her şey önemli, çok sağ olun 🙏`;

const ADRES_METNI = `İlginiz için çok teşekkür ederiz 🐾

📍 Patili Can Dostlar Derneği
Orta İmrahor, 06705 Mamak / Ankara

Haritada açmak için: https://share.google/S5dxPuR1obbfap3ds

Ziyarete gelmeden önce lütfen buradan yazın, sizi karşılayalım 💛`;

// ---------- Niyet ----------
const low = (s) => String(s || "").toLocaleLowerCase("tr-TR");
function niyet(text) {
  const t = low(text).replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (/dekont|makbuz|gönderdim|gonderdim|yatırdım|yatirdim|havale ettim|eft yaptım|attım|attim|yaptım bağış|bağış yaptım|bagis yaptim|ödedim/.test(t)) return "dekont";
  if (/\biban\b|ıban|hesap (no|numara)|hesap bilgi|hesabınız|hesabiniz/.test(t)) return "iban";
  if (/\d[\d.,]*\s*(tl|₺|lira|bin)\b/.test(t) || /^(tl|₺|\d[\d.,]{1,9}\s*(tl|₺)?)$/.test(t)) return "iban";
  if (/(yarım|\d+|bir|iki|üç|beş|on)\s*paket/.test(t)) return "iban";
  if (/yeriniz|neredesiniz|nerdesiniz|adresiniz|adres|konumunuz|ziyaret/.test(t)) return "adres";
  return null;
}

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });
let status = "başlıyor", lastQR = null, sock = null;
const son = [];   // son olaylar (panel için)
const olay = (s) => { son.unshift(new Date().toISOString().slice(0, 16).replace("T", " ") + " " + s); son.length = Math.min(son.length, 40); console.log(s); };

// ---------- Worker API ----------
async function api(path, body) {
  const r = await fetch(WORKER + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-bot-key": KEY },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${path} ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// ---------- Oturum + durum (D1) ----------
const store = new Map();
const dirty = new Map();
async function loadAuth() {
  const rows = await api("/wa/auth");
  for (const [k, v] of Object.entries(rows)) store.set(k, v);
  console.log(`oturum yüklendi: ${store.size} anahtar`);
}
function put(k, val) {
  const s = val == null ? null : JSON.stringify(val, BufferJSON.replacer);
  if (s == null) store.delete(k); else store.set(k, s);
  dirty.set(k, s);
}
const get = (k) => (store.has(k) ? JSON.parse(store.get(k), BufferJSON.reviver) : null);
let flushing = false;
async function flush() {
  if (flushing || !dirty.size) return;
  flushing = true;
  const batch = Object.fromEntries(dirty);
  dirty.clear();
  try { await api("/wa/auth", { set: batch }); }
  catch (e) { for (const [k, v] of Object.entries(batch)) if (!dirty.has(k)) dirty.set(k, v); console.error("flush", e.message); }
  finally { flushing = false; }
}
setInterval(flush, 15000);
async function clearAuth() {
  const del = {};
  for (const k of store.keys()) if (!k.startsWith("st-")) del[k] = null;
  for (const k of Object.keys(del)) store.delete(k);
  dirty.clear();
  if (Object.keys(del).length) await api("/wa/auth", { set: del });
}

function authState() {
  const creds = get("creds") || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            let v = get(`${type}-${id}`);
            if (type === "app-state-sync-key" && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          }
          return out;
        },
        set: async (data) => {
          for (const cat in data) for (const id in data[cat]) put(`${cat}-${id}`, data[cat][id]);
        },
      },
    },
    saveCreds: async () => { put("creds", creds); await flush(); },
  };
}

// Sohbet durumu: { iban: ms, dekont: ms, adres: ms }
const st = (jid) => get(`st-${num(jid)}`) || {};
const setSt = (jid, patch) => put(`st-${num(jid)}`, { ...st(jid), ...patch });

// ---------- Mesaj ----------
const botSent = new Set();
const buffers = new Map();

function inner(m) {
  const msg = m.message || {};
  return msg.ephemeralMessage?.message || msg.viewOnceMessage?.message || msg.viewOnceMessageV2?.message || msg.documentWithCaptionMessage?.message || msg;
}
function textOf(i) {
  return i.conversation || i.extendedTextMessage?.text || i.imageMessage?.caption || i.videoMessage?.caption || i.documentMessage?.caption ||
    i.buttonsResponseMessage?.selectedDisplayText || i.listResponseMessage?.title || "";
}
const isMedia = (i) => !!(i.imageMessage || i.documentMessage);

const skipJid = (jid) => !jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter") || jid === "status@broadcast";
const num = (jid) => String(jid || "").split("@")[0].split(":")[0];

// Meta'nın kendi otomasyon metinleri (karşılama / SSS) → insan cevabı sayılmaz
const OTOMATIK = /bize ulaştığınız için gönülden teşekkür|Desteğiniz için gönülden teşekkür ederiz 💛🐾 Bir paket mama|Bağışlarınızın tamamı|Haber verdiğiniz için teşekkür ederiz|Aramıza katılmak istemeniz/;
const SELAM = /^(merhaba|merhabalar|mrb|slm|selam|selamlar|selamün aleyküm|selamun aleykum|iyi akşamlar|iyi günler|günaydın|hayırlı akşamlar|hello|hi|hey)[\s!.,🙏🐾❤️😊]*$/i;
const ACIL = /yaralı|yarali|kırık|kirik|kanıyor|kaniyor|ezildi|araba çarp|çarpmış|cok hasta|çok hasta|ölmek üzere|nefes alam|zehirlen|acil/i;
const HIST_MAX = 20;
// Kişinin KENDİ hayatı tehlikede (intihar, kendine zarar, şiddet) → AI'sız sabit kriz cevabı + yetkiliye bildir
const KRIZ = /intihar|kendimi (öldür|oldur|kes|as)|kendime zarar|ölmek istiyorum|olmek istiyorum|yaşamak istemiyorum|yasamak istemiyorum|(kollarımı|kolumu|bileklerimi|bileğimi) kest|canıma kıy|beni dövüyor|beni dovuyor|bana şiddet|tecavüz|beni öldürecek/i;
const KRIZ_METNI = "Yazdıklarınızı okuduk ve sizin için gerçekten çok endişelendik 💛 Hayatınız çok değerli ve yalnız değilsiniz.\n\n🚑 Lütfen HEMEN *112*'yi arayın. Kanama varsa yaraya temiz bir bezle bastırın ve yanınızdaki birinden yardım isteyin.\n👮 Şiddet görüyorsanız *155* Polis'i, destek için *183* Sosyal Destek Hattı'nı arayabilirsiniz.\n\nEkibimizden biri de size buradan yazacak 🙏";
// Reklamın hazır mesajları → AI'ya gerek yok (kota tasarrufu)
const MIN_SORU = /minimum miktar|en az ne kadar|alt (sınır|limit)|minimum (tutar|bağış)/i;
const BILGI_SORU = /^merhaba!? bunun hakkında daha fa?zl?a bilgi alabilir miyim\??$/i;
const MIN_METNI = "Merhaba, ilginiz için gönülden teşekkür ederiz 💛🐾\n\nHiçbir alt sınırımız yok; dilediğiniz tutarda destek olabilirsiniz. Küçücük bir bağış bile bir canın bu gece tok uyuması demek 🐶🐱\n\nKarar verdiğiniz tutarı ya da \"IBAN\" yazmanız yeterli, bilgilerimizi hemen iletelim 🙏";

function addHist(jid, role, content) {
  const h = (st(jid).h || []).concat([{ role, content: String(content).slice(0, 1200) }]).slice(-HIST_MAX);
  setSt(jid, { h });
}

function describe(i) {
  const t = textOf(i);
  if (i.imageMessage) return `[fotoğraf gönderdi]${t ? " " + t : ""}`;
  if (i.videoMessage) return `[video gönderdi]${t ? " " + t : ""}`;
  if (i.documentMessage) return `[belge gönderdi: ${i.documentMessage.fileName || ""}]${t ? " " + t : ""}`;
  if (i.audioMessage) return "[sesli mesaj gönderdi — dinleyemiyoruz]";
  if (i.locationMessage || i.liveLocationMessage) {
    const l = i.locationMessage || i.liveLocationMessage;
    return `[konum gönderdi: ${l.degreesLatitude},${l.degreesLongitude} ${l.name || ""} ${l.address || ""}]`;
  }
  if (i.contactMessage) return `[kişi kartı gönderdi]`;
  if (i.stickerMessage) return "[çıkartma gönderdi]";
  return t || null;
}

function onMessage(m) {
  const jid = m.key.remoteJid;
  if (skipJid(jid)) return;
  const i = inner(m);
  const text = describe(i);
  if (text == null) return;
  if (m.key.fromMe) {
    if (botSent.has(m.key.id)) return;                     // botun kendi mesajı (zaten geçmişte)
    if (/TR76 0006 7010/.test(text)) setSt(jid, { iban: Date.now() });
    addHist(jid, "assistant", text);
    // Telefondan elle yazıldı → AI bu sohbette 12 saat sussun (Meta otomasyonu hariç)
    if (!OTOMATIK.test(text)) {
      setSt(jid, { pause: Date.now() + 12 * H });
      if (buffers.has(jid)) { clearTimeout(buffers.get(jid).timer); buffers.delete(jid); }
      olay(`elle cevap → ${num(jid).slice(0, -4)}**** 12 saat AI sessiz`);
    } else setSt(jid, { jid, oto: Date.now(), sonBiz: Date.now() });
    return;
  }
  const ts = Number(m.messageTimestamp || 0);
  if (ts && Date.now() / 1000 - ts > MAX_AGE_S) return;
  setSt(jid, { jid, sonOnlar: Date.now(), sonOnlarMetin: text.slice(0, 200) });
  const b = buffers.get(jid) || { parts: [], media: false };
  b.parts.push(text);
  b.last = { key: m.key, messageTimestamp: m.messageTimestamp };
  if (isMedia(i)) b.media = true;
  b.ad = m.pushName || b.ad || "";
  clearTimeout(b.timer);
  b.timer = setTimeout(() => answer(jid).catch((e) => console.error("answer", e.message)), MERGE_MS);
  buffers.set(jid, b);
}

async function send(jid, text, etiket) {
  await sock.presenceSubscribe(jid).catch(() => {});
  await sock.sendPresenceUpdate("composing", jid).catch(() => {});
  await new Promise((r) => setTimeout(r, Math.min(8000, 1500 + text.length * 20)));
  await sock.sendPresenceUpdate("paused", jid).catch(() => {});
  const sent = await sock.sendMessage(jid, { text });
  if (sent?.key?.id) { botSent.add(sent.key.id); setTimeout(() => botSent.delete(sent.key.id), 6 * H); }
  addHist(jid, "assistant", text);
  if (etiket !== "hatırlatma") setSt(jid, { jid, sonBiz: Date.now() });
  olay(`${etiket} → ${num(jid).slice(0, -4)}****`);
  return sent;
}

async function answer(jid) {
  const b = buffers.get(jid);
  if (!b) return;
  buffers.delete(jid);
  const gelen = b.parts.join("\n");
  addHist(jid, "user", gelen);
  const s = st(jid);
  const now = Date.now();
  if (s.pause && now < s.pause) { await flush(); return; }   // yetkili ilgileniyor
  const ibanYakin = s.iban && now - s.iban < 72 * H;
  const n = niyet(gelen);

  // 0) Kriz: kişinin kendi hayatı tehlikede → sabit güvenlik mesajı, AI 12 saat susar, sohbet okunmadı
  if (KRIZ.test(gelen)) {
    if (!(s.kriz && now - s.kriz < 10 * 60e3)) await send(jid, KRIZ_METNI, "KRİZ");
    setSt(jid, { kriz: now, acil: now, pause: now + 12 * H, sonKat: "kriz" });
    await sock.chatModify({ markRead: false, lastMessages: [b.last] }, jid).catch(() => {});
    olay(`🚨 KRİZ → ${num(jid).slice(0, -4)}**** (telefondan HEMEN bakın)`);
    api("/wa/log", { n: num(jid).slice(0, -4) + "****", gelen: gelen.slice(0, 300), kategori: "kriz", acil: true, gonderilen: "kriz" }).catch(() => {});
    await flush(); return;
  }

  // 0b) Reklamın hazır soruları → sabit cevap
  if ((MIN_SORU.test(gelen) || BILGI_SORU.test(gelen.trim())) && gelen.length < 160 && !(s.min && now - s.min < 24 * H)) {
    await send(jid, MIN_METNI, "minimum/bilgi"); setSt(jid, { min: now, sonKat: "bilgi" });
    api("/wa/log", { n: num(jid).slice(0, -4) + "****", gelen: gelen.slice(0, 300), kategori: "bilgi", gonderilen: "sabit" }).catch(() => {});
    await flush(); return;
  }

  // 1) Sadece selam + Meta karşılaması az önce gitti → bekle
  if (SELAM.test(gelen.trim()) && s.oto && now - s.oto < 10 * 60e3) { await flush(); return; }

  // 2) IBAN sonrası fotoğraf/belge ya da "gönderdim" → sabit dekont teşekkürü
  if (ibanYakin && (b.media || n === "dekont")) {
    if (!(s.dekont && now - s.dekont < 24 * H)) { await send(jid, DEKONT_METNI, "dekont teşekkürü"); setSt(jid, { dekont: now }); }
    await flush(); return;
  }

  // 2b) Adres/konum soruyor → HİÇ cevap verme (kullanıcı isteği 12 Ara 2026), yetkili görsün diye okunmadı
  if (n === "adres") {
    await sock.chatModify({ markRead: false, lastMessages: [b.last] }, jid).catch(() => {});
    olay(`adres sorusu (cevapsız) → ${num(jid).slice(0, -4)}****`);
    api("/wa/log", { n: num(jid).slice(0, -4) + "****", gelen: gelen.slice(0, 300), kategori: "adres", gonderilen: "yok" }).catch(() => {});
    await flush(); return;
  }

  // 3) Yapay zeka (her zaman cevap metni ister)
  const ibanGitti = !!(s.iban && now - s.iban < 24 * H);
  let out = {};
  try { out = await api("/wa/ai", { ad: b.ad || "", hist: st(jid).h || [], iban_gitti: ibanGitti }); }
  catch (e) { console.error("ai", e.message); out = { hata: e.message }; }

  const ibanIstek = out.iban || n === "iban";
  const acik = /\biban\b|ıban|hesap/i.test(gelen);       // açıkça IBAN/hesap istedi → tekrar da ver
  let gonderilen = "yok";
  if (ibanIstek && (!ibanGitti || ((acik || n === "iban") && !(s.iban && now - s.iban < 10 * 60e3)))) {
    await new Promise((r) => setTimeout(r, 3000));          // Meta SSS IBAN'ı önce gelirse yakala
    if (!(st(jid).iban && Date.now() - st(jid).iban < 60e3)) {
      await send(jid, IBAN_METNI, "IBAN");
      setSt(jid, { iban: Date.now() });
      gonderilen = "iban";
    }
  } else if (out.reply && !out.skip) {
    await send(jid, out.reply, `AI (${out.kategori || "?"})`);
    gonderilen = "ai";
  } else if (out.skip) {
    gonderilen = "skip";
  } else {
    // AI boş/başarısız → kişi cevapsız kalmasın
    const yedek = ibanGitti && ibanIstek
      ? "Çok teşekkür ederiz 💛🐾 IBAN bilgimizi yukarıda paylaştık; açıklamaya \"Patili Can Dostlar Derneği - Mama bağışı\" yazmanız yeterli. Teyit için dekontu ya da isim soyisim ve tutarı buraya iletebilirsiniz. Küçük canlarımız için her şey önemli, çok sağ olun 🙏"
      : "Mesajınız için çok teşekkür ederiz 💛🐾 Hemen ilgilenip size dönüş yapıyoruz 🙏";
    if (!(s.yedek && now - s.yedek < 30 * 60e3)) { await send(jid, yedek, "yedek"); setSt(jid, { yedek: now }); }
    gonderilen = "yedek";
    // AI cevap veremedi → yetkili telefondan görsün
    await sock.chatModify({ markRead: false, lastMessages: [b.last] }, jid).catch(() => {});
  }

  const acil = out.acil || ACIL.test(gelen);
  setSt(jid, { sonKat: out.kategori || "", ...(out.kategori === "dekont" ? { dekont: Date.now() } : {}), ...(acil ? { acil: Date.now() } : {}) });
  if (acil) {
    // Yetkili telefonda görsün diye sohbeti okunmadı işaretle
    await sock.chatModify({ markRead: false, lastMessages: [b.last] }, jid).catch(() => {});
    olay(`ACİL → ${num(jid).slice(0, -4)}****`);
  }
  api("/wa/log", { n: num(jid).slice(0, -4) + "****", gelen: gelen.slice(0, 300), kategori: out.kategori, iban: !!ibanIstek, acil, gonderilen, hata: out.hata || null }).catch(() => {});
  await flush();
}

// ---------- Bağlantı ----------
async function connect() {
  const { state, saveCreds } = authState();
  sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.macOS("Pati Canlar"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) { lastQR = qr; status = "QR bekliyor"; }
    if (connection === "open") { lastQR = null; status = "bağlı ✅"; olay("WhatsApp bağlı"); await flush(); }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      olay(`bağlantı kapandı ${code}`);
      if (code === DisconnectReason.loggedOut) {
        status = "çıkış yapıldı — yeniden QR gerekli";
        await clearAuth().catch(() => {});
      } else status = "yeniden bağlanıyor";
      setTimeout(() => connect().catch((e) => console.error("connect", e)), code === DisconnectReason.loggedOut ? 2000 : 5000);
    }
  });
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;
    for (const m of messages) {
      if (type === "append" && !m.key.fromMe) continue;
      try { onMessage(m); } catch (e) { console.error("msg", e.message); }
    }
  });
}

// ---------- Hatırlatma: 1 saat cevap gelmezse tatlı bir dönüş ----------
const HATIR_IBAN = "Merhaba, tekrar biz 🐾 Bir süredir sizden haber alamadık, umarız her şey yolundadır 💛\n\nIBAN bilgimizi yukarıda paylaşmıştık; bağışınızı yaptıysanız dekontu ya da isim soyisim ve tutarı buraya iletmeniz yeterli 🧾\n\nAklınıza takılan bir şey olursa hep buradayız. Canlarımız adına gönülden teşekkür ederiz 🙏";
const HATIR_GENEL = "Merhaba, tekrar biz 🐾 Sizden bir süredir geri dönüş alamadık, umarız her şey yolundadır 💛\n\nMinik dostlarımız için destek olmak isterseniz tutarı ya da \"IBAN\" yazmanız yeterli; sormak istediğiniz bir şey varsa da seve seve yardımcı oluruz 🐶🐱\n\nGüzel kalbiniz için şimdiden teşekkür ederiz 🙏";
const VEDA = /teşekkür|tesekkur|sağ ?ol|sag ?ol|eyvallah|iyi günler|iyi akşamlar|iyi geceler|görüşürüz|hayırlı|kolay gelsin|rica ederim/i;
const trSaat = () => Number(new Date().toLocaleString("en-US", { timeZone: "Europe/Istanbul", hour: "numeric", hour12: false })) % 24;
async function hatirlat() {
  if (status !== "bağlı ✅" || !sock) return;
  const saat = trSaat();
  if (saat < 9 || saat >= 22) return;                       // gece rahatsız etme
  const now = Date.now();
  for (const k of [...store.keys()]) {
    if (!k.startsWith("st-")) continue;
    const s = get(k) || {};
    if (!s.jid || !s.sonBiz) continue;
    if ((s.sonOnlar || 0) > s.sonBiz) continue;              // son söz onlarda → bot zaten cevaplıyor
    if (now - s.sonBiz < H || now - s.sonBiz > 20 * H) continue;
    if (s.hatir && s.hatir > s.sonBiz) continue;             // bu sessizlik için zaten hatırlattık
    if (s.pause && now < s.pause) continue;                  // yetkili ilgileniyor
    if (s.iban && s.dekont && s.dekont >= s.iban) continue;  // bağış tamamlandı (dekont/teyit geldi)
    if (["dekont", "kapanis", "sikayet", "ihbar"].includes(s.sonKat)) continue; // kapandı ya da yetkili konusu
    if (s.acil && now - s.acil < 24 * H) continue;
    if (s.sonOnlarMetin && VEDA.test(s.sonOnlarMetin) && !s.iban) continue; // vedalaştı
    if (buffers.has(s.jid)) continue;
    setSt(s.jid, { hatir: now });
    const ibanBekliyor = s.iban && !(s.dekont && s.dekont >= s.iban);
    try { await send(s.jid, ibanBekliyor ? HATIR_IBAN : HATIR_GENEL, "hatırlatma"); }
    catch (e) { console.error("hatırlatma", e.message); }
    await new Promise((r) => setTimeout(r, 4000));
  }
  await flush().catch(() => {});
}
setInterval(() => hatirlat().catch((e) => console.error("hatirlat", e.message)), 5 * 60e3);

// ---------- Web (sağlık + QR + panel) ----------
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/qr") {
    if (u.searchParams.get("key") !== KEY) { res.writeHead(401).end("yetkisiz"); return; }
    const img = lastQR ? `<img src="${await QRCode.toDataURL(lastQR, { width: 360, margin: 2 })}">` : "";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      `<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="15"><title>Pati Canlar WA</title>
<body style="font:17px system-ui;text-align:center;padding:30px"><h2>🐾 Pati Canlar WhatsApp botu</h2><p>Durum: <b>${status}</b></p>${img}
${lastQR ? "<p>WhatsApp Business (işletme numarası) → Ayarlar → Bağlı cihazlar → Cihaz bağla → bu kodu okut</p>" : ""}
<h3>Son olaylar</h3><pre style="text-align:left;display:inline-block">${esc(son.join("\n"))}</pre></body>`);
    return;
  }
  if (u.pathname === "/test") {   // gönderim yok: /test?q=1000 tl
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(String(niyet(u.searchParams.get("q") || "")));
    return;
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(`Pati Canlar WA botu: ${status}`);
}).listen(PORT, () => console.log("web", PORT));

process.on("SIGTERM", async () => { await flush().catch(() => {}); process.exit(0); });
process.on("unhandledRejection", (e) => console.error("unhandled", e));

await loadAuth();
await connect();

// Türkiye Pati Canlar — 7/24 WhatsApp otomatik cevap botu (bulutta çalışır, Mac gerekmez)
// Bağlantı: Baileys (bağlı cihaz). Oturum + durum: Cloudflare Worker (pati-canlar-wa) → D1.
// Yapay zeka YOK: sadece onaylı sabit metinler gönderilir (IBAN, dekont teşekkürü, adres).
import http from "node:http";
import makeWASocket, { Browsers, BufferJSON, DisconnectReason, initAuthCreds, proto } from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

const WORKER = process.env.WORKER_URL || "https://pati-canlar-wa.pasamyedek10.workers.dev";
const KEY = process.env.BOT_KEY;
const PORT = Number(process.env.PORT || 3000);
const MERGE_MS = 6000;            // arka arkaya gelen mesajları birleştir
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

Dekontunuzu bu sohbete iletirseniz bağışınızı kayda alıp size dönüş yaparız. Küçük canlarımız için her şey önemli, çok sağ olun 🙏`;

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
  if (/ba[gğ][iı][sş]/.test(t)) return "iban";
  if (/\d[\d.,]*\s*(tl|₺|lira|bin)\b/.test(t) || /^(tl|₺|\d[\d.,]{1,9}\s*(tl|₺)?)$/.test(t)) return "iban";
  if (/(yarım|\d+|bir|iki|üç|beş|on)\s*paket/.test(t)) return "iban";
  if (/destek ol|yardım etmek ist|yardım edeyim|katkı|mama al|mama gönder|para gönder|para at/.test(t)) return "iban";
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

function onMessage(m) {
  const jid = m.key.remoteJid;
  if (skipJid(jid)) return;
  const i = inner(m);
  const text = textOf(i);
  if (m.key.fromMe) {
    // Bizim taraftan (telefon, Meta otomasyonu veya bot) IBAN gittiyse tekrar gönderme
    if (/TR76 0006 7010/.test(text)) setSt(jid, { iban: Date.now() });
    if (/Dekontunuz bize ulaştı|kayda alındı/.test(text)) setSt(jid, { dekont: Date.now() });
    if (/Orta İmrahor/.test(text)) setSt(jid, { adres: Date.now() });
    return;
  }
  const ts = Number(m.messageTimestamp || 0);
  if (ts && Date.now() / 1000 - ts > MAX_AGE_S) return;
  const b = buffers.get(jid) || { parts: [], media: false };
  if (text) b.parts.push(text);
  if (isMedia(i)) b.media = true;
  clearTimeout(b.timer);
  b.timer = setTimeout(() => answer(jid).catch((e) => console.error("answer", e.message)), MERGE_MS);
  buffers.set(jid, b);
}

async function send(jid, text, etiket) {
  await sock.presenceSubscribe(jid).catch(() => {});
  await sock.sendPresenceUpdate("composing", jid).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));
  await sock.sendPresenceUpdate("paused", jid).catch(() => {});
  const sent = await sock.sendMessage(jid, { text });
  if (sent?.key?.id) { botSent.add(sent.key.id); setTimeout(() => botSent.delete(sent.key.id), 6 * H); }
  olay(`${etiket} → ${num(jid).slice(0, -4)}****`);
  return sent;
}

async function answer(jid) {
  const b = buffers.get(jid);
  if (!b) return;
  buffers.delete(jid);
  const s = st(jid);
  const now = Date.now();
  const ibanYakin = s.iban && now - s.iban < 72 * H;
  let n = niyet(b.parts.join("\n"));
  // IBAN gönderildikten sonra gelen fotoğraf/belge = dekont
  if (b.media && ibanYakin) n = "dekont";
  if (n === "dekont") {
    if (!ibanYakin && !b.media) return;                    // IBAN gitmemişse "gönderdim" belirsiz → elle
    if (s.dekont && now - s.dekont < 24 * H) return;
    await send(jid, DEKONT_METNI, "dekont teşekkürü");
    setSt(jid, { dekont: now });
  } else if (n === "iban") {
    if (s.iban && now - s.iban < 24 * H) return;           // son 24 saatte gönderildi
    await new Promise((r) => setTimeout(r, 4000));         // Meta SSS cevabı önce gelirse yakala
    if (st(jid).iban && Date.now() - st(jid).iban < 24 * H) return;
    await send(jid, IBAN_METNI, "IBAN");
    setSt(jid, { iban: Date.now() });
  } else if (n === "adres") {
    if (s.adres && now - s.adres < 24 * H) return;
    await send(jid, ADRES_METNI, "adres");
    setSt(jid, { adres: now });
  }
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
${lastQR ? "<p>WhatsApp Business (0533) → Ayarlar → Bağlı cihazlar → Cihaz bağla → bu kodu okut</p>" : ""}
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

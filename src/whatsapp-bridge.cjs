/**
 * ClaudeClaw — WhatsApp Bridge (Baileys)
 *
 * Runs as a standalone Node.js subprocess managed by the ClaudeClaw daemon.
 * Connects to WhatsApp via QR code scan (like WhatsApp Web).
 *
 * Communication:
 *   - Receives commands from ClaudeClaw via HTTP server on BRIDGE_PORT
 *   - Forwards incoming WhatsApp messages to CALLBACK_URL (ClaudeClaw adapter)
 *
 * Endpoints served:
 *   POST /send       — { to: "972...", text: "..." }
 *   GET  /status     — { connected, user }
 *   POST /disconnect — unlink WhatsApp (logs out, deletes auth state)
 *   POST /shutdown   — graceful shutdown
 *
 * Environment:
 *   BRIDGE_PORT    — port for this HTTP server (default: 4633)
 *   CALLBACK_URL   — where to POST incoming messages (required)
 *   AUTH_DIR       — path for WhatsApp auth state (default: .claude/claudeclaw/whatsapp-auth)
 */

process.on("uncaughtException", (err) => {
  console.error("[WhatsApp Bridge] Uncaught error:", err.message);
});
process.on("unhandledRejection", (err) => {
  console.error("[WhatsApp Bridge] Unhandled rejection:", err?.message || err);
});

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require("baileys");
const http = require("http");
const path = require("path");
const fs = require("fs");
const qrcodeTerminal = require("qrcode-terminal");

const BRIDGE_PORT = parseInt(process.env.BRIDGE_PORT || "4633", 10);
const CALLBACK_URL = process.env.CALLBACK_URL || "";
const AUTH_DIR = process.env.AUTH_DIR || path.join(process.cwd(), ".claude", "claudeclaw", "whatsapp-auth");

if (!CALLBACK_URL) {
  console.error("[WhatsApp Bridge] CALLBACK_URL is required");
  process.exit(1);
}

let sock = null;
let isConnected = false;
let connectedUser = null;

// ── LID → Phone number resolution map ─────────────────────────
// WhatsApp assigns LIDs (Linked Identity IDs) as privacy aliases.
// Baileys 6.x doesn't include phone numbers in messages from LID senders.
// We build this map from contacts.upsert events and persist it.
const lidToPhone = new Map();  // "203693320314910" → "972508800914"
const phoneToLid = new Map();  // reverse lookup
const LID_MAP_FILE = path.join(AUTH_DIR, "lid-map.json");

function loadLidMap() {
  try {
    // 1. Read our own persisted map
    if (fs.existsSync(LID_MAP_FILE)) {
      const data = JSON.parse(fs.readFileSync(LID_MAP_FILE, "utf-8"));
      for (const [lid, phone] of Object.entries(data)) {
        lidToPhone.set(lid, phone);
        phoneToLid.set(phone, lid);
      }
    }
    // 2. Read Baileys' native lid-mapping-{phone}.json files from auth dir
    //    These are auto-created by Baileys and contain the LID string
    if (fs.existsSync(AUTH_DIR)) {
      const files = fs.readdirSync(AUTH_DIR);
      for (const file of files) {
        const match = file.match(/^lid-mapping-(\d+)\.json$/);
        if (match) {
          const phone = match[1];
          try {
            const raw = fs.readFileSync(path.join(AUTH_DIR, file), "utf-8");
            const lid = JSON.parse(raw);
            if (typeof lid === "string" && lid.length > 0) {
              lidToPhone.set(lid, phone);
              phoneToLid.set(phone, lid);
            }
          } catch { /* skip corrupt files */ }
        }
      }
    }
    if (lidToPhone.size > 0) {
      console.log(`[WhatsApp Bridge] Loaded ${lidToPhone.size} LID mappings`);
      for (const [lid, phone] of lidToPhone) {
        console.log(`  LID ${lid} -> phone ${phone}`);
      }
    }
  } catch (err) {
    console.error(`[WhatsApp Bridge] Failed to load LID map: ${err.message}`);
  }
}

function saveLidMap() {
  try {
    fs.mkdirSync(path.dirname(LID_MAP_FILE), { recursive: true });
    const obj = Object.fromEntries(lidToPhone);
    fs.writeFileSync(LID_MAP_FILE, JSON.stringify(obj, null, 2));
  } catch (err) {
    console.error(`[WhatsApp Bridge] Failed to save LID map: ${err.message}`);
  }
}

// Resolve a JID/LID to a clean phone number
function resolveToPhone(jid) {
  if (!jid) return "";
  // Already a phone JID: "972508800914@s.whatsapp.net"
  if (jid.endsWith("@s.whatsapp.net")) {
    return jid.replace("@s.whatsapp.net", "").replace(/:.*/,"");
  }
  // LID format: "203693320314910@lid"
  if (jid.endsWith("@lid")) {
    const lidNum = jid.replace("@lid", "");
    // 1. Check our persistent map
    const phone = lidToPhone.get(lidNum);
    if (phone) {
      console.log(`[WhatsApp Bridge] Resolved LID ${lidNum} → phone ${phone} (from map)`);
      return phone;
    }
    // 2. Check Baileys v7 runtime signalRepository.lidMapping
    if (sock && sock.signalRepository && sock.signalRepository.lidMapping) {
      try {
        const mapping = sock.signalRepository.lidMapping;
        // The mapping may be a Map or object with LID→Phone entries
        const resolved = typeof mapping.get === 'function' ? mapping.get(jid) : mapping[jid];
        if (resolved) {
          const resolvedPhone = resolved.replace("@s.whatsapp.net", "").replace(/:.*/,"");
          console.log(`[WhatsApp Bridge] Resolved LID ${lidNum} → phone ${resolvedPhone} (from signalRepository)`);
          // Cache it
          lidToPhone.set(lidNum, resolvedPhone);
          phoneToLid.set(resolvedPhone, lidNum);
          saveLidMap();
          return resolvedPhone;
        }
      } catch (err) {
        console.log(`[WhatsApp Bridge] signalRepository.lidMapping error: ${err.message}`);
      }
    }
    console.log(`[WhatsApp Bridge] Unknown LID ${lidNum} — no phone mapping yet`);
    return `lid:${lidNum}`;  // prefix so adapter knows it's unresolved
  }
  // Bare number or other format
  return jid.replace(/@.*/, "").replace(/:.*/,"");
}

loadLidMap();

// ── Forward incoming message to ClaudeClaw adapter ────────────
async function forwardToClaudeClaw(sender, text, isGroup, groupJid, groupName, mentionedMe) {
  const payload = JSON.stringify({
    sender,
    text,
    isGroup,
    groupJid: groupJid || null,
    groupName: groupName || null,
    mentionedMe: !!mentionedMe,
    timestamp: Date.now(),
  });

  return new Promise((resolve, reject) => {
    const url = new URL(CALLBACK_URL);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve({ text: data });
        }
      });
    });

    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// ── WhatsApp connection ───────────────────────────────────────
async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: {
      level: "silent",
      info: () => {},
      debug: () => {},
      warn: () => {},
      error: () => {},
      trace: () => {},
      child: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {}, trace: () => {}, child: () => ({}) }),
    },
  });

  // QR Code & connection state
  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("\n📱 Scan this QR code with WhatsApp:\n");
      qrcodeTerminal.generate(qr, { small: true });
      console.log("\n   WhatsApp → Settings → Linked Devices → Link a Device\n");
    }

    if (connection === "close") {
      isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log(
        `[WhatsApp Bridge] Connection closed (code ${statusCode}). ${
          shouldReconnect ? "Reconnecting..." : "Logged out — delete auth dir and restart."
        }`
      );

      if (shouldReconnect) {
        setTimeout(startWhatsApp, 3000);
      }
    }

    if (connection === "open") {
      isConnected = true;
      connectedUser = sock.user;
      console.log(`[WhatsApp Bridge] Connected as ${connectedUser?.name || connectedUser?.id || "unknown"}`);
    }
  });

  sock.ev.on("creds.update", saveCreds);

  // ── Contact updates — build LID → Phone map ──────────────────
  sock.ev.on("contacts.upsert", (contacts) => {
    let newMappings = 0;
    for (const contact of contacts) {
      // contact.id is phone JID ("972508800914@s.whatsapp.net")
      // contact.lid is LID JID ("203693320314910@lid")
      const phoneJid = contact.id;
      const lidJid = contact.lid;
      if (phoneJid && lidJid) {
        const phone = phoneJid.replace("@s.whatsapp.net", "").replace(/:.*/,"");
        const lid = lidJid.replace("@lid", "");
        if (!lidToPhone.has(lid)) {
          newMappings++;
        }
        lidToPhone.set(lid, phone);
        phoneToLid.set(phone, lid);
      }
    }
    if (newMappings > 0) {
      console.log(`[WhatsApp Bridge] Learned ${newMappings} new LID→Phone mappings (total: ${lidToPhone.size})`);
      saveLidMap();
    }
  });

  // Also try messaging-history.set which fires on initial sync
  sock.ev.on("messaging-history.set", ({ contacts: histContacts }) => {
    if (!histContacts || !histContacts.length) return;
    let newMappings = 0;
    for (const contact of histContacts) {
      const phoneJid = contact.id;
      const lidJid = contact.lid;
      if (phoneJid && lidJid) {
        const phone = phoneJid.replace("@s.whatsapp.net", "").replace(/:.*/,"");
        const lid = lidJid.replace("@lid", "");
        if (!lidToPhone.has(lid)) newMappings++;
        lidToPhone.set(lid, phone);
        phoneToLid.set(phone, lid);
      }
    }
    if (newMappings > 0) {
      console.log(`[WhatsApp Bridge] History sync: ${newMappings} new LID→Phone mappings (total: ${lidToPhone.size})`);
      saveLidMap();
    }
  });

  // Incoming messages
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const isGroup = msg.key.remoteJid.endsWith("@g.us");

      // Priority 1: msg.key.senderPn (Baileys v7 — direct phone number)
      // Priority 2: resolve from JID/LID via map + signalRepository
      let sender = "";
      if (msg.key.senderPn) {
        sender = msg.key.senderPn.replace("@s.whatsapp.net", "").replace(/:.*/,"");
        console.log(`[WhatsApp Bridge] Got sender phone from senderPn: ${sender}`);
        // Also learn the LID mapping if we have both
        const rawJid = isGroup ? (msg.key.participant || "") : msg.key.remoteJid;
        if (rawJid.endsWith("@lid")) {
          const lid = rawJid.replace("@lid", "");
          if (!lidToPhone.has(lid)) {
            lidToPhone.set(lid, sender);
            phoneToLid.set(sender, lid);
            saveLidMap();
            console.log(`[WhatsApp Bridge] Learned LID mapping: ${lid} → ${sender}`);
          }
        }
      } else {
        const rawSenderJid = isGroup
          ? (msg.key.participant || "")
          : msg.key.remoteJid;
        sender = resolveToPhone(rawSenderJid);
      }

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        "";
      if (!text.trim()) continue;

      // Check if the bot was mentioned in group messages
      const mentionedJids = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
      const mentionedMe = connectedUser && mentionedJids.some(
        (jid) => jid === connectedUser.id || jid === connectedUser.id?.replace(/:.*@/, "@")
      );

      let groupName = null;
      if (isGroup) {
        try {
          const groupMeta = await sock.groupMetadata(msg.key.remoteJid);
          groupName = groupMeta?.subject || null;
        } catch {
          // ignore
        }
      }

      console.log(`[WhatsApp Bridge] ${isGroup ? `[${groupName || msg.key.remoteJid}] ` : ""}${sender}: ${text.slice(0, 80)}`);

      try {
        const response = await forwardToClaudeClaw(sender, text.trim(), isGroup, isGroup ? msg.key.remoteJid : null, groupName, mentionedMe);

        if (response && response.text) {
          await sock.sendMessage(msg.key.remoteJid, { text: response.text });
          console.log(`[WhatsApp Bridge] → ${response.text.slice(0, 80)}`);
        }
      } catch (err) {
        console.error(`[WhatsApp Bridge] Error handling message: ${err.message}`);
      }
    }
  });
}

// ── HTTP server for ClaudeClaw adapter ────────────────────────
const server = http.createServer(async (req, res) => {
  // CORS and content type
  res.setHeader("Content-Type", "application/json");

  if (req.method === "GET" && req.url === "/status") {
     res.end(JSON.stringify({
      connected: isConnected,
      user: connectedUser ? { id: connectedUser.id, name: connectedUser.name } : null,
      lidMappings: Object.fromEntries(lidToPhone),
    }));
    return;
  }

  if (req.method === "POST" && req.url === "/send") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { to, text } = JSON.parse(body);
        if (!to || !text) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "Missing 'to' or 'text'" }));
          return;
        }

        if (!sock || !isConnected) {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: "WhatsApp not connected" }));
          return;
        }

        const jid = to.includes("@") ? to : `${to}@s.whatsapp.net`;
        await sock.sendMessage(jid, { text });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/disconnect") {
    console.log("[WhatsApp Bridge] Disconnect requested — logging out...");
    try {
      if (sock) {
        await sock.logout();
        console.log("[WhatsApp Bridge] Logged out from WhatsApp");
      }
      // Delete auth state so next start requires fresh QR scan
      if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        console.log("[WhatsApp Bridge] Auth state deleted");
      }
      isConnected = false;
      connectedUser = null;
      res.end(JSON.stringify({ ok: true, message: "Disconnected and auth state cleared" }));
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/shutdown") {
    res.end(JSON.stringify({ ok: true }));
    console.log("[WhatsApp Bridge] Shutdown requested");
    setTimeout(() => process.exit(0), 500);
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(BRIDGE_PORT, "127.0.0.1", () => {
  console.log(`[WhatsApp Bridge] HTTP server on http://127.0.0.1:${BRIDGE_PORT}`);
  startWhatsApp();
});

process.on("SIGTERM", () => {
  console.log("[WhatsApp Bridge] SIGTERM received, shutting down...");
  server.close();
  process.exit(0);
});
process.on("SIGINT", () => {
  console.log("[WhatsApp Bridge] SIGINT received, shutting down...");
  server.close();
  process.exit(0);
});

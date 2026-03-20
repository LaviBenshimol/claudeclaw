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

  // Incoming messages
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const isGroup = msg.key.remoteJid.endsWith("@g.us");
      const sender = isGroup
        ? (msg.key.participant || "").replace("@s.whatsapp.net", "")
        : msg.key.remoteJid.replace("@s.whatsapp.net", "");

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

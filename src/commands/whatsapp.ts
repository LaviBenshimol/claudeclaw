import { ensureProjectClaudeMd, run, runUserMessage } from "../runner";
import { getSettings, loadSettings, type WhatsAppConfig } from "../config";
import { resetSession } from "../sessions";
import { transcribeAudioToText } from "../whisper";
import { resolveSkillPrompt, listSkills } from "../skills";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

// --- Constants ---

const BRIDGE_PORT = 4633;
const CALLBACK_PORT = 4634;
const AUTH_DIR = join(process.cwd(), ".claude", "claudeclaw", "whatsapp-auth");

// --- State ---

let bridgeProcess: ChildProcess | null = null;
let callbackServer: ReturnType<typeof Bun.serve> | null = null;
let whatsappDebug = false;
let knownNumbers = new Set<string>();

function debugLog(message: string): void {
  if (!whatsappDebug) return;
  console.log(`[WhatsApp][debug] ${message}`);
}

function ts(): string {
  return new Date().toLocaleTimeString();
}

// --- Bridge communication ---

async function callBridge<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return (await res.json()) as T;
}

export async function sendMessage(to: string, text: string): Promise<void> {
  const MAX_LEN = 4096;
  for (let i = 0; i < text.length; i += MAX_LEN) {
    await callBridge("POST", "/send", { to, text: text.slice(i, i + MAX_LEN) });
  }
}

export async function getBridgeStatus(): Promise<{ connected: boolean; user: { id: string; name: string } | null }> {
  try {
    return await callBridge("GET", "/status");
  } catch {
    return { connected: false, user: null };
  }
}

// --- Message handler ---

interface IncomingMessage {
  sender: string;
  text: string;
  isGroup: boolean;
  groupJid: string | null;
  groupName: string | null;
  mentionedMe: boolean;
  timestamp: number;
}

async function handleMessage(msg: IncomingMessage): Promise<string> {
  const config = getSettings().whatsapp;
  const sender = msg.sender;
  const isGroup = msg.isGroup;

  // Build the full allowed list: master + allowedNumbers
  const allAllowed = [config.masterNumber, ...config.allowedNumbers].filter(Boolean);

  // Check authorization
  if (allAllowed.length > 0 && !allAllowed.includes(sender)) {
    // New contact alert
    if (config.alerts.newContact && config.masterNumber) {
      const alertText = `📱 New contact tried to message: +${sender}\nMessage: "${msg.text.slice(0, 200)}"`;
      sendMessage(config.masterNumber, alertText).catch((err) =>
        console.error(`[WhatsApp] Failed to alert master about new contact: ${err}`)
      );
    }
    console.log(`[WhatsApp] Ignored message from unauthorized number: ${sender}`);
    return "";
  }

  // Group message filtering
  if (isGroup) {
    if (!config.groups.enabled) {
      debugLog(`Skip group message from ${sender} — groups disabled`);
      return "";
    }
    if (config.groups.allowedGroups.length > 0 && msg.groupJid && !config.groups.allowedGroups.includes(msg.groupJid)) {
      debugLog(`Skip group message from ${msg.groupJid} — not in allowedGroups`);
      return "";
    }
    if (config.groups.mentionOnly && !msg.mentionedMe) {
      debugLog(`Skip group message from ${sender} — not mentioned`);
      return "";
    }
  }

  // Track known numbers
  if (!knownNumbers.has(sender)) {
    knownNumbers.add(sender);
    if (config.alerts.newContact && config.masterNumber && sender !== config.masterNumber) {
      const alertText = `📱 First message from +${sender}: "${msg.text.slice(0, 200)}"`;
      sendMessage(config.masterNumber, alertText).catch(() => {});
    }
  }

  const text = msg.text.trim();
  if (!text) return "";

  // Handle commands
  if (text.toLowerCase() === "/reset") {
    await resetSession();
    return "Session reset. Next message starts fresh.";
  }

  const label = `+${sender}`;
  const groupLabel = isGroup ? ` [${msg.groupName || msg.groupJid || "group"}]` : "";
  console.log(`[${ts()}] WhatsApp ${label}${groupLabel}: "${text.slice(0, 60)}${text.length > 60 ? "..." : ""}"`);

  try {
    // Skill routing
    let skillContext: string | null = null;
    const command = text.startsWith("/") ? text.split(/\s+/, 1)[0].toLowerCase() : null;
    if (command && command !== "/reset") {
      try {
        skillContext = await resolveSkillPrompt(command);
        if (skillContext) debugLog(`Skill resolved for ${command}: ${skillContext.length} chars`);
      } catch (err) {
        debugLog(`Skill resolution failed for ${command}: ${err instanceof Error ? err.message : err}`);
      }
    }

    const promptParts = [`[WhatsApp from +${sender}]`];
    if (isGroup) promptParts.push(`[group: ${msg.groupName || msg.groupJid || "unknown"}]`);

    if (skillContext && command) {
      const args = text.trim().slice(command.length).trim();
      promptParts.push(`<command-name>${command}</command-name>`);
      promptParts.push(skillContext);
      if (args) promptParts.push(`User arguments: ${args}`);
    } else {
      promptParts.push(`Message: ${text}`);
    }

    const prefixedPrompt = promptParts.join("\n");
    const result = await runUserMessage("whatsapp", prefixedPrompt);

    if (result.exitCode !== 0) {
      return `Error (exit ${result.exitCode}): ${result.stderr || "Unknown error"}`;
    }

    return result.stdout || "(empty response)";
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[WhatsApp] Error for ${label}: ${errMsg}`);
    return `Error: ${errMsg}`;
  }
}

// --- Callback HTTP server (receives messages from bridge) ---

function startCallbackServer(): void {
  callbackServer = Bun.serve({
    port: CALLBACK_PORT,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method === "POST") {
        try {
          const msg = (await req.json()) as IncomingMessage;
          const reply = await handleMessage(msg);
          return new Response(JSON.stringify({ text: reply }), {
            headers: { "Content-Type": "application/json" },
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error(`[WhatsApp] Callback error: ${errMsg}`);
          return new Response(JSON.stringify({ text: "" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      return new Response("Not found", { status: 404 });
    },
  });
  console.log(`[${ts()}] WhatsApp callback server on http://127.0.0.1:${CALLBACK_PORT}`);
}

// --- Bridge process management ---

export function startBridge(debug = false): void {
  whatsappDebug = debug;

  startCallbackServer();

  const nodePath = process.platform === "win32" ? "node" : "node";
  const bridgeScript = join(import.meta.dir, "..", "src", "whatsapp-bridge.cjs");
  // Resolve bridge script relative to the installation
  const scriptPath = join(import.meta.dir, "whatsapp-bridge.cjs");

  bridgeProcess = spawn(nodePath, [scriptPath], {
    env: {
      ...process.env,
      BRIDGE_PORT: String(BRIDGE_PORT),
      CALLBACK_URL: `http://127.0.0.1:${CALLBACK_PORT}/`,
      AUTH_DIR,
    },
    stdio: ["ignore", "inherit", "inherit"],
  });

  bridgeProcess.on("exit", (code) => {
    console.log(`[${ts()}] WhatsApp bridge exited (code ${code})`);
    bridgeProcess = null;
  });

  console.log(`[${ts()}] WhatsApp bridge started (PID: ${bridgeProcess.pid})`);
}

export function stopBridge(): void {
  if (bridgeProcess) {
    bridgeProcess.kill("SIGTERM");
    bridgeProcess = null;
  }
  if (callbackServer) {
    callbackServer.stop();
    callbackServer = null;
  }
}

// --- Standalone entry point ---

export async function whatsapp() {
  await loadSettings();
  const config = getSettings().whatsapp;

  console.log("WhatsApp integration status:");
  console.log(`  Enabled: ${config.enabled}`);
  console.log(`  Master: ${config.masterNumber || "(not set)"}`);
  console.log(`  Allowed numbers: ${config.allowedNumbers.length === 0 ? "master only" : config.allowedNumbers.join(", ")}`);
  console.log(`  Groups: ${config.groups.enabled ? `enabled (mention-only: ${config.groups.mentionOnly})` : "disabled"}`);
  console.log(`  Alerts: heartbeat=${config.alerts.forwardHeartbeat}, jobs=${config.alerts.forwardJobs}, newContact=${config.alerts.newContact}`);

  const status = await getBridgeStatus();
  console.log(`  Bridge: ${status.connected ? `connected as ${status.user?.name || status.user?.id || "unknown"}` : "not connected"}`);
}

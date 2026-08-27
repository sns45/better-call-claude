#!/usr/bin/env node
/**
 * Baileys Pairing Script
 * Run this standalone to scan the QR code and establish a WhatsApp session.
 * The session is saved under the per-user state directory (~/.better-call-claude
 * by default) and reused by the daemon.
 *
 * IMPORTANT: Must run with Node.js (not Bun) because Bun's WebSocket doesn't support
 * the 'upgrade' event that Baileys needs for the initial QR handshake.
 *
 * Usage: npx tsx scripts/baileys-pair.ts
 */

import { BaileysClient } from "../src/baileys.js";
import { loadConfig } from "../src/config.js";

// Resolved through loadConfig so the script and the daemon can never disagree
// about where the session lives.
const authDir = loadConfig().baileysAuthDir;

console.log("=== Baileys WhatsApp Pairing ===");
console.log(`Auth directory: ${authDir}`);
console.log("");
console.log("1. Open WhatsApp on your phone");
console.log("2. Go to Settings > Linked Devices > Link a Device");
console.log("3. Scan the QR code that appears below");
console.log("");

const client = new BaileysClient(authDir, { printQR: true });

try {
  await client.connect();
  // Wait for creds to flush to disk before exiting
  await new Promise((r) => setTimeout(r, 2000));
  console.log("");
  console.log("Paired successfully! Session saved.");
  console.log("Restart the daemon to pick it up: better-call-claude --stop");
  client.disconnect();
  process.exit(0);
} catch (err) {
  console.error("Pairing failed:", err);
  process.exit(1);
}

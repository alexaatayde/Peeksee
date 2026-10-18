import 'dotenv/config';
import { createTransport } from 'nodemailer';
import { loadConfig } from '../config.js';
import { resolveSmtpSettings } from '../services/emailService.js';

/**
 * Sends ONE real test email through the configured SMTP relay.
 *   npm run mail:test -- you@example.com
 * Prints success or the exact SMTP error. Never prints the password or any
 * other setting value — variable names only.
 */
async function main(): Promise<void> {
  const to = process.argv[2]?.trim();
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    console.error('mail:test — usage: npm run mail:test -- you@example.com');
    process.exit(1);
  }

  const config = loadConfig();
  const resolved = resolveSmtpSettings(config);
  if (!resolved.settings) {
    console.error(`mail:test — SMTP not configured, missing: ${resolved.missing.join(', ')}`);
    process.exit(1);
  }

  const smtp = resolved.settings;
  const transporter = createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
  });

  try {
    await transporter.sendMail({
      from: smtp.from,
      to,
      subject: 'PeekSee mail test',
      text: 'This is a test email from the PeekSee backend SMTP configuration.',
    });
    console.log(`mail:test — OK: message accepted by ${smtp.host}:${smtp.port} for ${to}`);
  } catch (err) {
    console.error(`mail:test — FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`mail:test — FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

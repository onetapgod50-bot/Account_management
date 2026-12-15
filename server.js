import express from 'express';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const isMedia = /\.(mp4|webm|png|jpe?g|woff2)$/i.test(name);
    const method = isMedia ? 0 : 8;
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const ALLOWED_SCRIPT_HOSTS = new Set(['script.google.com', 'script.googleusercontent.com']);

function validateAppsScriptUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Enter a valid Google Apps Script Web App URL');
  }
  if (u.protocol !== 'https:' || u.username || u.password) {
    throw new Error('Web App URL must use HTTPS without embedded credentials');
  }
  if (u.hostname.toLowerCase() !== 'script.google.com' || !u.pathname.startsWith('/macros/s/')) {
    throw new Error('URL must be a Google Apps Script Web App URL (https://script.google.com/macros/s/...)');
  }
  return u.toString();
}

function validateRedirectUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('Invalid redirect URL from Google Apps Script');
  }
  const host = u.hostname.toLowerCase();
  if (host === 'accounts.google.com') {
    const err = new Error('Google Sign-In required. In Apps Script click Deploy → Manage deployments → Edit → set "Who has access" to "Anyone" and deploy a new version.');
    err.code = 'AUTH_REQUIRED';
    throw err;
  }
  if (u.protocol !== 'https:' || u.username || u.password || !ALLOWED_SCRIPT_HOSTS.has(host)) {
    throw new Error('Blocked unexpected redirect host from Apps Script response');
  }
  return u.toString();
}

function extractHtmlError(html) {
  const visible = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (/Script function not found:\s*doGet/i.test(visible)) {
    return {
      code: 'MISSING_DOGET',
      error: 'Web App reached, but doGet() is missing in the deployed version. In Google Sheets open Extensions → Apps Script, paste the connector script, Save, then click Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy (or paste your new /exec URL here).'
    };
  }
  if (/Script function not found:\s*doPost/i.test(visible)) {
    return {
      code: 'MISSING_DOPOST',
      error: 'Web App reached, but doPost() is missing in the deployed version. In Google Sheets open Extensions → Apps Script, paste the connector script, Save, then click Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy (or paste your new /exec URL here).'
    };
  }
  if (/Sign in|ServiceLogin|Google Accounts/i.test(visible)) {
    return {
      code: 'AUTH_REQUIRED',
      error: 'Google Sign-In required. Set Apps Script Web App "Who has access" to "Anyone" and deploy a new version.'
    };
  }
  return {
    code: 'HTML_RESPONSE',
    error: visible ? 'Apps Script error: ' + visible.slice(0, 220) : 'Google Apps Script returned an HTML page instead of JSON.'
  };
}

async function callAppsScript(startUrl, method, bodyObj) {
  let currentUrl = validateAppsScriptUrl(startUrl);
  let currentMethod = method;
  let currentBody = bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    for (let hop = 0; hop < 6; hop++) {
      const headers = {};
      if (currentMethod === 'POST' && currentBody !== undefined) {
        headers['Content-Type'] = 'text/plain;charset=utf-8';
      }
      const upstream = await fetch(currentUrl, {
        method: currentMethod,
        headers,
        body: currentMethod === 'POST' ? currentBody : undefined,
        redirect: 'manual',
        signal: controller.signal
      });

      if ([301, 302, 303, 307, 308].includes(upstream.status)) {
        const loc = upstream.headers.get('location');
        if (!loc) {
          return { ok: false, code: 'REDIRECT_ERROR', error: 'Google Apps Script returned an incomplete redirect' };
        }
        currentUrl = validateRedirectUrl(new URL(loc, currentUrl).toString());
        if ([301, 302, 303].includes(upstream.status)) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        continue;
      }

      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      const text = await upstream.text();
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          if (!upstream.ok && parsed.ok === undefined) parsed.ok = false;
          return parsed;
        }
      } catch {
        // Non-JSON response handled below
      }

      if (ct.includes('text/html') || /^\s*<!doctype|^\s*<html/i.test(text)) {
        return { ok: false, ...extractHtmlError(text), status: upstream.status };
      }

      return {
        ok: false,
        code: 'UPSTREAM_ERROR',
        status: upstream.status,
        error: text ? text.slice(0, 220) : `Google Apps Script returned HTTP ${upstream.status}`
      };
    }

    return { ok: false, code: 'TOO_MANY_REDIRECTS', error: 'Too many redirects from Google Apps Script' };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, code: 'TIMEOUT', error: 'Timed out waiting for Google Apps Script response' };
    }
    if (err && err.code === 'AUTH_REQUIRED') {
      return { ok: false, code: 'AUTH_REQUIRED', error: err.message };
    }
    return { ok: false, code: 'NETWORK_ERROR', error: err?.message || 'Could not reach Google Apps Script Web App' };
  } finally {
    clearTimeout(timer);
  }
}

const app = express();
const PORT = 3000;
const entryFile = path.join(__dirname, 'ledgernest.html');

app.use('/api/sheets', express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/sheets/test', async (req, res) => {
  const url = req.body && req.body.url;
  try {
    validateAppsScriptUrl(url);
  } catch (err) {
    return res.status(400).json({ ok: false, code: 'INVALID_URL', error: err.message });
  }
  const result = await callAppsScript(url, 'GET');
  return res.status(result.code === 'NETWORK_ERROR' || result.code === 'TIMEOUT' ? 502 : 200).json(result);
});

app.post('/api/sheets/sync', async (req, res) => {
  const url = req.body && req.body.url;
  const payload = req.body && req.body.payload;
  try {
    validateAppsScriptUrl(url);
  } catch (err) {
    return res.status(400).json({ ok: false, code: 'INVALID_URL', error: err.message });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ ok: false, code: 'INVALID_PAYLOAD', error: 'Sync payload must be a JSON object' });
  }
  const result = await callAppsScript(url, 'POST', payload);
  return res.status(result.code === 'NETWORK_ERROR' || result.code === 'TIMEOUT' ? 502 : 200).json(result);
});

app.get('/able-heat-engineering.zip', (_req, res) => {
  const relPaths = [
    'ledgernest.html',
    'server.js',
    'package.json',
    'metadata.json',
    'public/assets/aistudio/gemini_generated_video_7673052b_c872a895.mp4'
  ];
  const files = [];
  for (const rel of relPaths) {
    const abs = path.join(__dirname, rel);
    if (fs.existsSync(abs)) {
      files.push({ name: `able-heat-engineering/${rel}`, data: fs.readFileSync(abs) });
    }
  }
  const readme = Buffer.from(
    'ABLE Heat Engineering — Local Setup\n' +
    '1. Run: npm install\n' +
    '2. Run: npm start\n' +
    '3. Open: http://localhost:3000\n',
    'utf8'
  );
  files.push({ name: 'able-heat-engineering/README.txt', data: readme });

  const zipBuf = buildZip(files);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="able-heat-engineering.zip"');
  res.setHeader('Content-Length', String(zipBuf.length));
  res.send(zipBuf);
});

app.get(['/', '/ledgernest.html'], (_req, res) => {
  res.sendFile(entryFile);
});

app.use((_req, res) => {
  res.sendFile(entryFile);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ABLE Heat Engineering server listening on http://0.0.0.0:${PORT}`);
});

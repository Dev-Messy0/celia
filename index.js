// index.js
import {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    delay,
    jidNormalizedUser,
} from "@whiskeysockets/baileys";

import pino from "pino";
import { Boom } from "@hapi/boom";
import express from "express";
import fs from "fs";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';
import setupGroupHandlers from './system/group-handler.js';
import setupCeliaAIHandler from './handler.js';
import config from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = config.PORT;
const sessionsDir = path.join(__dirname, 'accounts');
const dataDir = path.join(__dirname, 'data');
const adminDir = path.join(__dirname, 'public');
const adminTokenPath = path.join(dataDir, 'admin-token.txt');

app.use(express.json({ limit: '10mb' }));

if (!global.celiaSessions) {
    global.celiaSessions = new Map();
}

if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
if (!fs.existsSync(adminDir)) fs.mkdirSync(adminDir, { recursive: true });

let adminToken = String(config.ADMIN_TOKEN || '').trim();
const adminPasswordHash = String(config.ADMIN_PASSWORD_SHA256 || '').trim().toLowerCase();
if (!adminToken && !adminPasswordHash) {
    if (fs.existsSync(adminTokenPath)) {
        adminToken = fs.readFileSync(adminTokenPath, 'utf8').trim();
    } else {
        adminToken = crypto.randomBytes(32).toString('hex');
        fs.writeFileSync(adminTokenPath, adminToken, { mode: 0o600 });
        console.log(`[Admin] Jeton initial (à garder privé) : ${adminToken}`);
    }
}

app.use(express.static(adminDir, { index: 'index.html' }));

function requireAdmin(req, res, next) {
    const supplied = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    let authorized = false;
    if (adminPasswordHash && /^[a-f0-9]{64}$/.test(adminPasswordHash)) {
        const expectedBuffer = Buffer.from(adminPasswordHash, 'hex');
        const suppliedBuffer = crypto.createHash('sha256').update(supplied).digest();
        authorized = crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
    } else {
        const expectedBuffer = Buffer.from(adminToken);
        const suppliedBuffer = Buffer.from(supplied);
        authorized = suppliedBuffer.length === expectedBuffer.length
            && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
    }
    if (!authorized) return res.status(401).json({ success: false, error: 'Mot de passe administrateur invalide.' });
    next();
}

app.use('/api/admin', requireAdmin);
app.use(['/pair', '/sessions'], requireAdmin);
const connectAttempts = new Map();
const reconnectTimers = new Map();
const reconnectAttempts = new Map();
function validatePhoneNumber(value) {
    const number = String(value || '').replace(/[\s()+-]/g, '');
    return /^\d{8,15}$/.test(number) ? number : null;
}

function scheduleSessionReconnect(phoneNumber, reason = 'connexion interrompue') {
    const sessionName = `session_${phoneNumber.replace(/[^0-9]/g, '')}`;
    if (reconnectTimers.has(sessionName)) return;
    const attempt = reconnectAttempts.get(sessionName) || 0;
    const waitMs = Math.min(60_000, 5_000 * (2 ** Math.min(attempt, 4)));
    console.warn(`[${phoneNumber}] Nouvelle tentative de connexion ${attempt + 1} dans ${Math.ceil(waitMs / 1000)} s (${reason}).`);
    const timer = setTimeout(async () => {
        reconnectTimers.delete(sessionName);
        if (global.celiaSockets[sessionName]) return;
        try {
            await startCeliaBot(phoneNumber);
        } catch (error) {
            reconnectAttempts.set(sessionName, attempt + 1);
            console.error(`[${phoneNumber}] Le redémarrage du socket a échoué: ${error.message}`);
            scheduleSessionReconnect(phoneNumber, error.name || 'erreur de démarrage');
        }
    }, waitMs);
    timer.unref?.();
    reconnectTimers.set(sessionName, timer);
}

function allowConnectionAttempt(req, res) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const last = connectAttempts.get(ip) || 0;
    if (Date.now() - last < 8000) {
        res.status(429).json({ success: false, error: 'Attends quelques secondes avant de réessayer.' });
        return false;
    }
    connectAttempts.set(ip, Date.now());
    return true;
}

// Connexions WhatsApp actives
global.celiaSockets = {};
global.celiaConnectionStates = {};
global.celiaQrCodes = {};
global.msgStore = {};

const store = {
    messages: {},
    loadMessage: async (jid, id) => {
        return store.messages[jid]?.[id] || null;
    },
    bind: (ev, socket) => {
        socket.contactStore = new Map();
        const cacheContacts = contacts => {
            for (const contact of Array.isArray(contacts) ? contacts : [contacts]) {
                const id = String(contact?.id || contact?.jid || '').trim();
                if (!id) continue;
                socket.contactStore.set(id, { ...(socket.contactStore.get(id) || {}), ...contact, id });
            }
        };
        ev.on('contacts.upsert', cacheContacts);
        ev.on('contacts.update', cacheContacts);
        ev.on('messages.upsert', ({ messages }) => {
            for (const msg of messages) {
                const jid = msg.key.remoteJid;
                if (!store.messages[jid]) store.messages[jid] = {};
                store.messages[jid][msg.key.id] = msg;
            }
        });
    }
};

function saveActiveSessions() {
    if (!global.celiaSessions) return;
    const sessionsData = {
        activeNumbers: Array.from(global.celiaSessions.keys()),
        timestamp: Date.now()
    };
    const dataDir = path.join(__dirname, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
        path.join(dataDir, 'active_sessions.json'),
        JSON.stringify(sessionsData, null, 2)
    );
    console.log(`💾 Sessions sauvegardées: ${sessionsData.activeNumbers.length}`);
}

async function loadActiveSessions() {
    try {
        const dataDir = path.join(__dirname, 'data');
        const sessionsFile = path.join(dataDir, 'active_sessions.json');
        if (fs.existsSync(sessionsFile)) {
            const data = JSON.parse(fs.readFileSync(sessionsFile, 'utf-8'));
            if (data.activeNumbers && Array.isArray(data.activeNumbers)) {
                console.log(`📂 ${data.activeNumbers.length} sessions à restaurer...`);
                for (const num of data.activeNumbers) {
                    const sessionPath = path.join(sessionsDir, `session_${num}`);
                    if (fs.existsSync(sessionPath)) {
                        console.log(`🔄 Démarrage: ${num}`);
                        await startCeliaBot(num);
                        await delay(3000);
                    }
                }
            }
        }
    } catch (err) {
        console.error("❌ Erreur loadActiveSessions:", err.message);
    }
}

async function restoreSessions() {
    console.log("📂 [RESTORE] Scan du dossier accounts/...");
    const validSessions = [];
    const sessionsToDelete = [];

    if (fs.existsSync(sessionsDir)) {
        const folders = fs.readdirSync(sessionsDir);
        for (const folder of folders) {
            if (folder.startsWith('session_')) {
                const phoneNumber = folder.replace('session_', '');
                const credsPath = path.join(sessionsDir, folder, 'creds.json');
                if (fs.existsSync(credsPath)) {
                    validSessions.push(phoneNumber);
                } else {
                    sessionsToDelete.push(folder);
                }
            }
        }

        for (const folder of sessionsToDelete) {
            try {
                fs.rmSync(path.join(sessionsDir, folder), { recursive: true, force: true });
                console.log(`✅ Supprimé: ${folder}`);
            } catch (e) {}
        }

        const sessionsToStart = validSessions.filter(num => !global.celiaSockets[`session_${num}`]);
        for (const num of sessionsToStart) {
            await startCeliaBot(num);
            await delay(3000);
        }
    }
    console.log(`\n✅ Restauration terminée. ${global.celiaSessions?.size || 0} sessions actives`);
}

async function startCeliaBot(phoneNumber, isPairing = false) {
    const sessionName = `session_${phoneNumber.replace(/[^0-9]/g, '')}`;
    const sessionPath = path.join(sessionsDir, sessionName);

    if (isPairing) {
        if (global.celiaSockets[sessionName]) {
            try {
                global.celiaSockets[sessionName].end();
                delete global.celiaSockets[sessionName];
            } catch (e) { }
        }
        if (fs.existsSync(sessionPath)) {
            fs.rmSync(sessionPath, { recursive: true, force: true });
        }
        global.celiaSessions?.delete(phoneNumber);
        saveActiveSessions();
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const celia = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ["Ubuntu", "Chrome", "20.0.04"],
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
        },
        getMessage: async key => {
            const jid = jidNormalizedUser(key.remoteJid);
            const msg = await store.loadMessage(jid, key.id);
            return msg?.message || '';
        },
    });

    celia.public = false;
    global.celiaSockets[sessionName] = celia;
    global.celiaConnectionStates[sessionName] = {
        phoneNumber: phoneNumber.replace(/\D/g, ''),
        status: 'connecting',
        updatedAt: Date.now(),
    };
    store.bind(celia.ev, celia);

    celia.ev.on("connection.update", async (update) => {
        if (global.celiaSockets[sessionName] !== celia) return;
        const { connection, lastDisconnect } = update;

        if (update.qr) {
            global.celiaQrCodes[sessionName] = update.qr;
            global.celiaConnectionStates[sessionName] = {
                phoneNumber: phoneNumber.replace(/\D/g, ''), status: 'scan_qr', updatedAt: Date.now(),
            };
        }
        if (connection === 'connecting') {
            global.celiaConnectionStates[sessionName] = {
                phoneNumber: phoneNumber.replace(/\D/g, ''), status: 'connecting', updatedAt: Date.now(),
            };
        }

        if (connection === "close") {
            global.celiaConnectionStates[sessionName] = {
                phoneNumber: phoneNumber.replace(/\D/g, ''), status: 'disconnected', updatedAt: Date.now(),
            };
            delete global.celiaQrCodes[sessionName];
            const reason = lastDisconnect?.error ? new Boom(lastDisconnect.error).output.statusCode : undefined;
            const wasActive = global.celiaSessions?.has(phoneNumber) || Boolean(state.creds?.registered);
            if (global.celiaSockets[sessionName]) delete global.celiaSockets[sessionName];
            if (reason === DisconnectReason.loggedOut) {
                reconnectAttempts.delete(sessionName);
                const pendingReconnect = reconnectTimers.get(sessionName);
                if (pendingReconnect) clearTimeout(pendingReconnect);
                reconnectTimers.delete(sessionName);
                global.celiaSessions?.delete(phoneNumber);
                saveActiveSessions();
                console.log(`❌ [${phoneNumber}] Session déconnectée explicitement (logout).`);
            } else if (wasActive) {
                global.celiaSessions?.set(phoneNumber, true);
                saveActiveSessions();
                scheduleSessionReconnect(phoneNumber, `code ${reason ?? 'inconnu'}`);
            } else {
                console.log(`⚠️ [${phoneNumber}] Connexion fermée avant la fin de l’appairage.`);
            }

        } else if (connection === "open") {
            reconnectAttempts.delete(sessionName);
            const pendingReconnect = reconnectTimers.get(sessionName);
            if (pendingReconnect) clearTimeout(pendingReconnect);
            reconnectTimers.delete(sessionName);
            delete global.celiaQrCodes[sessionName];
            global.celiaConnectionStates[sessionName] = {
                phoneNumber: phoneNumber.replace(/\D/g, ''), status: 'connected', updatedAt: Date.now(),
            };
            console.log(`✅ [${phoneNumber}] Session Connectée !`);
            if (global.celiaSessions) {
                global.celiaSessions.set(phoneNumber, true);
                saveActiveSessions();
            }


            setupGroupHandlers(celia, config);
            setupCeliaAIHandler(celia, config);

        }
    });

    celia.ev.on("creds.update", saveCreds);
    return celia;
}

// ==================== PAIRING / HEALTH ====================

function waitForQr(sessionName, celia, timeoutMs = 30000) {
    const cachedQr = global.celiaQrCodes[sessionName];
    if (cachedQr) return Promise.resolve(cachedQr);
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            celia.ev.removeListener('connection.update', onUpdate);
        };
        const onUpdate = update => {
            if (update.qr) {
                cleanup();
                resolve(update.qr);
            } else if (update.connection === 'open') {
                cleanup();
                reject(new Error('Cette session est déjà connectée.'));
            } else if (update.connection === 'close') {
                cleanup();
                reject(new Error('La connexion WhatsApp a été interrompue.'));
            }
        };
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error('Le QR n’est pas arrivé à temps. Réessaie.'));
        }, timeoutMs);
        celia.ev.on('connection.update', onUpdate);
    });
}

app.get('/api/admin/status', (req, res) => {
    const connections = Object.values(global.celiaConnectionStates || {});
    res.json({
        success: true,
        connections,
        active: global.celiaSessions?.size || 0,
    });
});

app.get('/api/admin/diagnostics', (req, res) => {
    const current = global.celiaDiagnostics || {};
    res.json({
        success: true,
        diagnostics: {
            handlerAttached: current.handlerAttached || 0,
            events: current.events || {},
            inbound: current.inbound || 0,
            readAttempts: current.readAttempts || 0,
            readSuccess: current.readSuccess || 0,
            readErrors: current.readErrors || 0,
            dmRegistrationRequired: current.dmRegistrationRequired || 0,
            groupIgnored: current.groupIgnored || 0,
            aiAttempts: current.aiAttempts || 0,
            repliesSent: current.repliesSent || 0,
            aiErrors: current.aiErrors || 0,
            lastEventAt: current.lastEventAt || null,
            lastEventType: current.lastEventType || null,
            lastStage: current.lastStage || 'starting',
            lastErrorAt: current.lastErrorAt || null,
            lastErrorName: current.lastErrorName || null,
        },
    });
});

app.post('/api/admin/connect/pair', async (req, res) => {
    if (!allowConnectionAttempt(req, res)) return;
    const number = validatePhoneNumber(req.body?.number);
    if (!number) return res.status(400).json({ success: false, error: 'Entre un numéro international valide, chiffres seulement.' });
    try {
        const celia = await startCeliaBot(number, true);
        await delay(8000);
        if (celia.user) return res.json({ success: true, connected: true, message: 'WhatsApp est déjà connecté.' });
        const code = await celia.requestPairingCode(number);
        res.json({ success: true, code });
    } catch (error) {
        console.error('[Admin pairing] Erreur:', error.message);
        res.status(500).json({ success: false, error: 'Impossible de générer le code de liaison. Réessaie.' });
    }
});

app.post('/api/admin/connect/qr', async (req, res) => {
    if (!allowConnectionAttempt(req, res)) return;
    const number = validatePhoneNumber(req.body?.number);
    if (!number) return res.status(400).json({ success: false, error: 'Entre le numéro du compte WhatsApp à connecter.' });
    const sessionName = `session_${number}`;
    try {
        let celia = global.celiaSockets[sessionName];
        if (!celia) celia = await startCeliaBot(number, false);
        if (celia.user) return res.status(409).json({ success: false, error: 'Ce compte est déjà connecté.' });
        const qr = await waitForQr(sessionName, celia);
        const image = await QRCode.toDataURL(qr, { width: 300, margin: 2, errorCorrectionLevel: 'M' });
        res.json({ success: true, qr: image, message: 'Scanne ce QR depuis Appareils connectés dans WhatsApp.' });
    } catch (error) {
        console.error('[Admin QR] Erreur:', error.message);
        res.status(504).json({ success: false, error: error.message || 'Impossible de générer le QR.' });
    }
});

app.get("/pair", async (req, res) => {
    const num = validatePhoneNumber(req.query.number);
    if (!num) return res.status(400).json({ error: "Numéro international requis" });
    try {
        const celia = await startCeliaBot(num, true);
        await delay(8000);
        const code = await celia.requestPairingCode(num.trim());
        res.json({ success: true, code: code });
    } catch (e) {
        res.json({ success: false, error: "Erreur de connexion" });
    }
});

app.get("/sessions/count", (req, res) => {
    try {
        const count = fs.readdirSync(sessionsDir).filter(f => f.startsWith('session_')).length;
        res.json({ count, active: global.celiaSessions?.size || 0 });
    } catch (e) {
        res.json({ count: 0, active: 0 });
    }
});

app.get("/sessions/active", (req, res) => {
    try {
        const activeSessions = Array.from(global.celiaSessions?.keys() || []);
        res.json({ count: activeSessions.length, sessions: activeSessions });
    } catch (e) {
        res.json({ count: 0, sessions: [] });
    }
});

app.get("/health", (req, res) => {
    res.json({
        status: 'online',
        activeSessions: global.celiaSessions?.size || 0,
        uptime: process.uptime()
    });
});

setInterval(() => {
    saveActiveSessions();
}, 1000 * 60 * 5);

const shutdown = () => {
    saveActiveSessions();
    process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

app.listen(port, config.HOST, async () => {
    console.log(`🌐 Serveur démarré sur le port ${port}`);
    await loadActiveSessions();
    await restoreSessions();
    console.log(`🚀 Prêt! ${global.celiaSessions?.size || 0} sessions actives`);
});

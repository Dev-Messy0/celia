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
import path from "path";
import { fileURLToPath } from 'url';
import setupGroupHandlers from './system/group-handler.js';
import setupCeliaAIHandler from './handler.js';
import config from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = process.env.PORT || 3777;
const sessionsDir = path.join(__dirname, 'accounts');

app.use(express.json({ limit: '10mb' }));

if (!global.celiaSessions) {
    global.celiaSessions = new Map();
}

if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });
if (!fs.existsSync(path.join(__dirname, 'data'))) fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });

// Connexions WhatsApp actives
global.celiaSockets = {};
global.msgStore = {};

const store = {
    messages: {},
    loadMessage: async (jid, id) => {
        return store.messages[jid]?.[id] || null;
    },
    bind: (ev) => {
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
                        startCeliaBot(num);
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
                    if (global.celiaSessions?.has(phoneNumber)) {
                        validSessions.push(phoneNumber);
                    } else {
                        sessionsToDelete.push(folder);
                    }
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
    store.bind(celia.ev);

    celia.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === "close") {
            let reason = new Boom(lastDisconnect?.error)?.output.statusCode;
            if (global.celiaSessions?.has(phoneNumber)) {
                global.celiaSessions.delete(phoneNumber);
                saveActiveSessions();
                console.log(`❌ [${phoneNumber}] Déconnecté`);
            }
            if (global.celiaSockets[sessionName]) delete global.celiaSockets[sessionName];
            if (reason !== DisconnectReason.loggedOut) {
                console.log(`🔄 [${phoneNumber}] Reconnexion dans 5s...`);
                setTimeout(() => startCeliaBot(phoneNumber), 5000);
            }

        } else if (connection === "open") {
            console.log(`✅ [${phoneNumber}] Session Connectée !`);
            if (global.celiaSessions) {
                global.celiaSessions.set(phoneNumber, true);
                saveActiveSessions();
            }


            setupGroupHandlers(celia, config);
            setupCeliaAIHandler(celia);

        }
    });

    celia.ev.on("creds.update", saveCreds);
    return celia;
}

// ==================== PAIRING / HEALTH ====================

app.get("/pair", async (req, res) => {
    const num = req.query.number;
    if (!num) return res.json({ error: "Numéro requis" });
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

process.on('SIGINT', () => {
    saveActiveSessions();
    process.exit(0);
});

app.listen(port, process.env.HOST || '127.0.0.1', async () => {
    console.log(`🌐 Serveur démarré sur le port ${port}`);
    await loadActiveSessions();
    await restoreSessions();
    console.log(`🚀 Prêt! ${global.celiaSessions?.size || 0} sessions actives`);
});

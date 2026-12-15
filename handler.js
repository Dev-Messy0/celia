import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { checkIsOwner, getGroupInfo, getMessageInfo, getQuotedMessage, getUserPermissions } from './Utils/messageUtils.js';

const promptPath = fileURLToPath(new URL('./system/celia-prompt.txt', import.meta.url));
const histories = new Map();
const memoryWriteQueues = new Map();
const lastResponses = new Map();
const lastAuthorResponses = new Map();
const groupIdleTimers = new Map();
const recentGroupMessages = new Map();
const lastStatusComments = new Map();
const seenMessages = new Set();
const replyQueues = new Map();
const lastGroupReactions = new Map();
const pendingDmFollowups = new Map();
const dmFollowupTimers = new Map();
const knownOwnMessages = new Set();
// Diagnostic process-local only: counts and stages, never message text or JIDs.
const diagnostics = global.celiaDiagnostics ||= {
    handlerAttached: 0, events: {}, inbound: 0, readAttempts: 0, readSuccess: 0,
    readErrors: 0, dmRegistrationRequired: 0, groupIgnored: 0, aiAttempts: 0,
    repliesSent: 0, aiErrors: 0, lastEventAt: null, lastEventType: null,
    lastStage: 'starting', lastErrorAt: null, lastErrorName: null,
};
const ownMessagesPath = fileURLToPath(new URL('./data/celia-own-messages.txt', import.meta.url));
let ownMessagesLoaded;
const attachedCeliaSockets = new WeakSet();
// Keep twenty complete user/assistant exchanges so callbacks and older turns
// stay available without sending an unbounded transcript to the model.
const MAX_HISTORY = 40;
const MEMORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MEMORY_MAX_CHARS = 1200;
let geminiKeyCursor = 0;

async function enqueueReply(chatId, task) {
    const previous = replyQueues.get(chatId) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    replyQueues.set(chatId, next);
    try {
        return await next;
    } finally {
        if (replyQueues.get(chatId) === next) replyQueues.delete(chatId);
    }
}

function limitReplyLength(value, limit = 350) {
    const answer = String(value || '').trim();
    if (answer.length <= limit) return answer;
    const shortened = answer.slice(0, Math.max(1, limit - 1));
    const boundary = shortened.lastIndexOf(' ');
    return `${shortened.slice(0, boundary > limit * 0.65 ? boundary : shortened.length).trim()}…`;
}

function getGeminiApiKeys(config) {
    return [...new Set([...(Array.isArray(config.GEMINI_API_KEYS) ? config.GEMINI_API_KEYS : []), config.GEMINI_API_KEY]
        .filter(key => typeof key === 'string' && key.trim())
        .map(key => key.trim()))];
}

function hasGeminiApiKey(config) {
    return getGeminiApiKeys(config).length > 0;
}

async function fetchWithGeminiKeyFallback(url, options, config) {
    const keys = getGeminiApiKeys(config);
    if (!keys.length) throw new Error('Clé Gemini absente de la configuration.');

    let lastResponse;
    for (let offset = 0; offset < keys.length; offset++) {
        const keyIndex = (geminiKeyCursor + offset) % keys.length;
        const headers = new Headers(options.headers || {});
        headers.set('x-goog-api-key', keys[keyIndex]);
        try {
            const response = await fetch(url, { ...options, headers });
            if (response.ok) {
                geminiKeyCursor = (keyIndex + 1) % keys.length;
                return response;
            }

            lastResponse = response;
            const retryable = [400, 401, 403, 404, 429, 500, 502, 503, 504].includes(response.status);
            if (!retryable || offset === keys.length - 1) return response;
            console.warn(`[Célia IA] Une clé Gemini a échoué (HTTP ${response.status}); essai de la clé de secours ${offset + 1}/${keys.length - 1}.`);
            await response.arrayBuffer();
        } catch (error) {
            if (offset === keys.length - 1) throw error;
            console.warn(`[Célia IA] Requête Gemini impossible (${error.name}); essai d’une clé de secours.`);
        }
    }
    return lastResponse;
}

const stickerDirectories = [
    fileURLToPath(new URL('./stickers/', import.meta.url)),
    fileURLToPath(new URL('./data/stickers/', import.meta.url)),
];

async function listStickerFiles(directory) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const files = [];
    for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) files.push(...await listStickerFiles(fullPath));
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.webp')) files.push(fullPath);
    }
    return files;
}

async function makeSticker() {
    const files = (await Promise.all(stickerDirectories.map(listStickerFiles))).flat();
    if (!files.length) return null;
    return readFile(files[Math.floor(Math.random() * files.length)]);
}

function getStickerPackName(text = '') {
    return String(text).match(/https?:\/\/t\.me\/addstickers\/([A-Za-z0-9_]+)/i)?.[1] || '';
}

async function importTelegramStickerPack(celia, chatId, message, packName, config) {
    const token = String(config.TELEGRAM_BOT_TOKEN || '').trim();
    if (!token) {
        await celia.sendMessage(chatId, { text: 'Le téléchargement des packs Telegram n’est pas configuré.' }, { quoted: message });
        return;
    }
    const api = `https://api.telegram.org/bot${token}`;
    const response = await fetch(`${api}/getStickerSet?name=${encodeURIComponent(packName)}`);
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error('Telegram a refusé la lecture du pack.');
    const pack = result.result;
    const safeName = String(pack.name || packName).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 70);
    const destination = path.join(stickerDirectories[1], safeName);
    await mkdir(destination, { recursive: true });
    let saved = 0;
    for (const [index, item] of pack.stickers.slice(0, 120).entries()) {
        const fileResponse = await fetch(`${api}/getFile?file_id=${encodeURIComponent(item.file_id)}`);
        const fileResult = await fileResponse.json();
        if (!fileResponse.ok || !fileResult.ok) continue;
        const mediaResponse = await fetch(`https://api.telegram.org/file/bot${token}/${fileResult.result.file_path}`);
        if (!mediaResponse.ok) continue;
        const raw = Buffer.from(await mediaResponse.arrayBuffer());
        try {
            const image = fileResult.result.file_path.endsWith('.webm')
                ? execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vf', 'select=eq(n\\,0)', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], { input: raw, maxBuffer: 8 * 1024 * 1024 })
                : raw;
            const formatted = await sharp(image).rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 58, effort: 6 }).toBuffer();
            await writeFile(path.join(destination, `${String(index + 1).padStart(3, '0')}.webp`), formatted);
            saved++;
        } catch (error) {
            console.warn(`[Célia stickers] Format ignoré dans ${safeName}: ${error.message}`);
        }
    }
    await celia.sendMessage(chatId, { text: `Pack « ${String(pack.title || pack.name).slice(0, 80)} » ajouté : ${saved} stickers.` }, { quoted: message });
}

function unwrapMessage(message = {}) {
    let current = message;
    for (let i = 0; i < 5; i++) {
        const wrapped = current.ephemeralMessage?.message
            || current.documentWithCaptionMessage?.message
            || current.viewOnceMessage?.message
            || current.viewOnceMessageV2?.message
            || current.viewOnceMessageV2Extension?.message;
        if (!wrapped) break;
        current = wrapped;
    }
    return current;
}

async function downloadIncomingAudio(celia, message) {
    const content = unwrapMessage(message.message);
    const audioMessage = content.audioMessage;
    if (!audioMessage) return null;
    // Pass the unwrapped message to Baileys. WhatsApp frequently wraps voice
    // notes in ephemeral/view-once containers, which otherwise fail to decrypt.
    return downloadMediaMessage({ ...message, message: content }, 'buffer', {}, {
        logger: console,
        reuploadRequest: celia.updateMediaMessage,
    });
}

function getAudioFileLength(audioMessage) {
    const length = audioMessage?.fileLength;
    if (typeof length === 'number') return length;
    if (typeof length?.toNumber === 'function') return length.toNumber();
    const parsed = Number(length);
    return Number.isFinite(parsed) ? parsed : 0;
}

function getMessageText(message) {
    const content = unwrapMessage(message);
    return content.conversation
        || content.extendedTextMessage?.text
        || content.imageMessage?.caption
        || content.videoMessage?.caption
        || content.documentMessage?.caption
        || content.buttonsResponseMessage?.selectedDisplayText
        || content.listResponseMessage?.title
        || '';
}

function normalizeJid(jid = '') {
    const value = String(jid || '').trim().replace(/:\d+(?=@)/, '');
    return value && !value.includes('@') ? `${value}@s.whatsapp.net` : value;
}

function getContext(message) {
    const content = unwrapMessage(message.message);
    const context = Object.values(content).find(value => value && typeof value === 'object' && value.contextInfo)?.contextInfo || {};
    const quoted = getQuotedMessage(message);
    return {
        ...context,
        participant: context.participant || quoted?.sender,
        participantAlt: context.participantAlt || context.remoteJid || context.remoteJidAlt,
    };
}

function isTriggered(message, text, botJids) {
    const context = getContext(message);
    const botIds = botJids instanceof Set ? botJids : new Set([normalizeJid(botJids || '')]);
    const matchesBot = jid => botIds.has(normalizeJid(jid));
    const mentionsBot = (context.mentionedJid || []).some(matchesBot);
    const repliedToBot = [context.participant, context.participantAlt].filter(Boolean).some(matchesBot);
    const nameCalled = /(?:^|[^\p{L}\p{N}_])@?c[eé]lia(?:$|[^\p{L}\p{N}_])/iu.test(text);
    return mentionsBot || repliedToBot || nameCalled;
}

function isExplicitAudioReplyRequest(text) {
    return /\b(?:envoie(?:-moi|\s+)?|envoyer|fais(?:-moi|\s+)?|faire|r[eé]ponds?|r[eé]pondre|parle|parler|dis(?:-moi|\s+)?|donne(?:-moi|\s+)?)\b[\s\S]{0,55}\b(?:un\s+)?(?:audio|vocal|message\s+vocal|note\s+vocale)\b/i.test(text)
        || /\b(?:r[eé]ponds?|parle|dis)\b[\s\S]{0,40}\b(?:en\s+audio|en\s+vocal|vocalement)\b/i.test(text);
}

async function loadOwnMessages() {
    ownMessagesLoaded ||= readFile(ownMessagesPath, 'utf8').then(contents => {
        for (const encoded of contents.split('\n').filter(Boolean)) {
            try { knownOwnMessages.add(Buffer.from(encoded, 'base64url').toString('utf8')); } catch {}
        }
    }).catch(error => { if (error.code !== 'ENOENT') console.warn('[Célia] Historique local indisponible:', error.message); });
    await ownMessagesLoaded;
}

async function rememberOwnMessage(text) {
    const normalized = String(text || '').toLocaleLowerCase('fr').normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (!normalized) return;
    await loadOwnMessages();
    if (knownOwnMessages.has(normalized)) return;
    knownOwnMessages.add(normalized);
    await mkdir(path.dirname(ownMessagesPath), { recursive: true });
    await appendFile(ownMessagesPath, `${Buffer.from(normalized).toString('base64url')}\n`);
    if (knownOwnMessages.size > 2000) {
        const recent = [...knownOwnMessages].slice(-2000);
        knownOwnMessages.clear();
        recent.forEach(value => knownOwnMessages.add(value));
        await writeFile(ownMessagesPath, `${recent.map(value => Buffer.from(value).toString('base64url')).join('\n')}\n`);
    }
}

async function ownMessageReference(message, text, history, celia) {
    await loadOwnMessages();
    const ownJids = getBotJids(celia);
    const quoted = getQuotedMessage(message);
    const quotedSender = normalizeJid(quoted?.sender || getContext(message).participant);
    const quotedOwnMessage = quotedSender && ownJids.has(quotedSender);
    const normalizeText = value => String(value || '').toLocaleLowerCase('fr').normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const current = normalizeText(text);
    const matchesHistory = current && (knownOwnMessages.has(current) || (history || []).some(item => item.role === 'model'
        && (item.parts || []).some(part => normalizeText(part.text) === current)));
    if (!quotedOwnMessage && !matchesHistory) return '';
    const source = quotedOwnMessage ? 'Tu avais envoyé le message cité.' : 'Ce texte correspond à un ancien message que tu avais envoyé.';
    return `\n\nCONTEXTE IMPORTANT : ${source} La personne te le renvoie maintenant. Reconnais que ce sont tes propres mots et réponds naturellement à ce sujet; ne répète pas le message comme s’il venait de la personne.`;
}

function getReactionForMessage(text = '') {
    const value = text.toLocaleLowerCase('fr');
    if (/\b(joyeux anniversaire|bon anniversaire|félicitations|felicitations|bravo|bien joué)\b/.test(value)) return '🎉';
    if (/\b(condoléances|condoleances|courage|désolé pour toi|desole pour toi|mes pensées)\b/.test(value)) return '🤍';
    if (/\b(merci|je te remercie|trop gentil|trop gentille)\b/.test(value)) return '🙏';
    if (/\b(je t'aime|je t’adore|je t'adore|tu me manques)\b/.test(value)) return '❤️';
    if (/\b(mdr|ptdr|lol|hilarant|trop drôle|trop drole)\b/.test(value) || /😂|🤣/.test(value)) return '😂';
    return '';
}

function maybeReactToMessage(celia, chatId, message, text, senderKey, config) {
    const reaction = getReactionForMessage(text);
    if (!reaction) return;
    const reactionKey = `${chatId}:${senderKey}`;
    const cooldown = config.GROUP_REACTION_COOLDOWN_MS ?? 15000;
    if (Date.now() - (lastGroupReactions.get(reactionKey) || 0) < cooldown
        || Math.random() >= (config.GROUP_REACTION_CHANCE ?? 0.16)) return;
    lastGroupReactions.set(reactionKey, Date.now());
    celia.sendMessage(chatId, { react: { text: reaction, key: message.key } })
        .catch(error => console.error('[Célia] Réaction impossible:', error.message));
    if (lastGroupReactions.size > 2000) lastGroupReactions.clear();
}

function getBotJids(celia) {
    const user = celia.user || {};
    return new Set([user.id, user.lid, user.phoneNumber]
        .filter(value => typeof value === 'string' && value)
        .map(normalizeJid));
}

const registrationsPath = fileURLToPath(new URL('./data/registered-users.json', import.meta.url));
const statusStatePath = fileURLToPath(new URL('./data/celia-status-published.json', import.meta.url));
const statusContactsPath = fileURLToPath(new URL('./data/celia-status-contacts.json', import.meta.url));
const conversationMemoryDirectory = fileURLToPath(new URL('./data/conversations/', import.meta.url));
let registrationsPromise;

function todayInTimeZone(timeZone) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

async function readJsonFile(filePath, fallback) {
    try {
        return JSON.parse(await readFile(filePath, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') console.error('[Célia] Lecture des données impossible:', error.message);
        return fallback;
    }
}

async function writeJsonFile(filePath, data) {
    await mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rename(temporaryPath, filePath);
}

function conversationMemoryPath(historyKey) {
    const digest = createHash('sha256').update(String(historyKey)).digest('hex');
    return path.join(conversationMemoryDirectory, `${digest}.json`);
}

function normalizeConversationHistory(history) {
    if (!Array.isArray(history)) return [];
    return history.slice(-MAX_HISTORY).flatMap(item => {
        if (!['user', 'model'].includes(item?.role) || !Array.isArray(item.parts)) return [];
        const parts = item.parts.flatMap(part => {
            if (typeof part?.text !== 'string') return [];
            const text = part.text.trim().slice(0, MEMORY_MAX_CHARS);
            return text ? [{ text }] : [];
        });
        return parts.length ? [{ role: item.role, parts }] : [];
    });
}

async function loadConversationHistory(historyKey) {
    if (histories.has(historyKey)) return histories.get(historyKey);
    const filePath = conversationMemoryPath(historyKey);
    const stored = await readJsonFile(filePath, null);
    const fresh = stored && Date.now() - Number(stored.savedAt || 0) <= MEMORY_RETENTION_MS;
    const history = fresh ? normalizeConversationHistory(stored.history) : [];
    if (stored && !fresh) await unlink(filePath).catch(() => {});
    histories.set(historyKey, history);
    return history;
}

async function saveConversationHistory(historyKey, history) {
    const normalized = normalizeConversationHistory(history);
    histories.set(historyKey, normalized);
    const filePath = conversationMemoryPath(historyKey);
    const previous = memoryWriteQueues.get(historyKey) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => writeJsonFile(filePath, {
        savedAt: Date.now(),
        history: normalized,
    }));
    memoryWriteQueues.set(historyKey, next);
    try {
        await next;
    } catch (error) {
        console.warn('[Célia mémoire] Sauvegarde impossible; le contexte reste disponible jusqu’au prochain redémarrage:', error.message);
    } finally {
        if (memoryWriteQueues.get(historyKey) === next) memoryWriteQueues.delete(historyKey);
    }
}

function addStatusContact(contacts, contact) {
    for (const value of [contact?.id, contact?.jid, contact?.phoneNumber]) {
        const jid = normalizeJid(value || '');
        // Limit daily status delivery to WhatsApp phone contacts, never group members or LIDs.
        if (jid.endsWith('@s.whatsapp.net')) contacts.add(jid);
    }
}

function escapeXml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
    })[character]);
}

async function makeStatusCard(text) {
    const safeText = escapeXml(limitReplyLength(text, 120));
    const words = safeText.split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
        if (`${line} ${word}`.trim().length > 24 && line) {
            lines.push(line);
            line = word;
        } else line = `${line} ${word}`.trim();
    }
    if (line) lines.push(line);
    const textLines = lines.slice(0, 5).map((part, index) =>
        `<text x="540" y="${650 + index * 78}" text-anchor="middle" font-family="Arial,sans-serif" font-size="54" font-weight="600" fill="#fff">${part}</text>`
    ).join('');
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#161b2e"/><stop offset=".55" stop-color="#4f46a5"/><stop offset="1" stop-color="#bd618d"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="540" cy="510" r="88" fill="#ffffff" fill-opacity=".13"/><text x="540" y="535" text-anchor="middle" font-family="Arial,sans-serif" font-size="84" font-weight="700" fill="#fff">C</text><text x="540" y="320" text-anchor="middle" font-family="Arial,sans-serif" font-size="34" letter-spacing="8" fill="#ffffff" fill-opacity=".78">CÉLIA</text>${textLines}</svg>`);
    return sharp(svg).png().toBuffer();
}

async function publishDailyStatus(celia, config, contacts) {
    if (config.DAILY_STATUS_ENABLED === false || !contacts.size) return;
    const now = new Date();
    const timeZone = config.DAILY_STATUS_TIME_ZONE || 'Africa/Libreville';
    const day = todayInTimeZone(timeZone);
    const hourParts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
    const hour = Number(hourParts.find(part => part.type === 'hour')?.value || 0);
    if (hour < (config.DAILY_STATUS_HOUR ?? 10)) return;

    const state = await readJsonFile(statusStatePath, {});
    const accountId = normalizeJid(celia.user?.id || celia.user?.phoneNumber || 'unknown');
    if (state[accountId] === day) return;

    promptPromiseStatus ||= readFile(promptPath, 'utf8');
    const prompt = await promptPromiseStatus;
    const phrase = await generateReply(
        prompt,
        [],
        'Célia',
        'Écris une pensée ou une petite phrase chaleureuse pour mon statut WhatsApp du jour. Une phrase courte, naturelle, sans emoji sauf si cela convient vraiment. Réponds uniquement avec cette phrase.',
        config,
    );
    if (!phrase) return;

    const statusJidList = [...contacts].filter(jid => jid !== accountId);
    if (!statusJidList.length) return;
    // One status per local day; alternate between text and image-with-caption.
    const dayNumber = Number(day.replaceAll('-', ''));
    if (dayNumber % 2 === 0) {
        await celia.sendMessage('status@broadcast', {
            image: await makeStatusCard(phrase),
            mimetype: 'image/png',
            caption: phrase,
        }, { statusJidList, broadcast: true });
    } else {
        await celia.sendMessage('status@broadcast', { text: phrase }, {
            statusJidList,
            broadcast: true,
            backgroundColor: '#302a55',
            font: 2,
        });
    }
    state[accountId] = day;
    await writeJsonFile(statusStatePath, state);
    console.info(`[Célia statut] Story quotidienne publiée pour ${day}.`);
}

let promptPromiseStatus;
const statusTimers = new WeakMap();

async function getRegistrations() {
    registrationsPromise ||= readFile(registrationsPath, 'utf8')
        .then(content => {
            const stored = JSON.parse(content);
            return new Map((Array.isArray(stored) ? stored : []).map(entry => {
                if (typeof entry === 'string') return [normalizeJid(entry), { jid: normalizeJid(entry), aliases: [normalizeJid(entry)], name: '' }];
                const jid = normalizeJid(entry?.jid || '');
                return jid ? [jid, { ...entry, jid, aliases: [...new Set([jid, ...(entry.aliases || []).map(normalizeJid)])] }] : null;
            }).filter(Boolean));
        })
        .catch(async error => {
            if (error.code !== 'ENOENT') console.error('[Célia inscriptions] Lecture impossible:', error.message);
            return new Map();
        });
    return registrationsPromise;
}

async function saveRegistrations(registrations) {
    await mkdir(new URL('./data/', import.meta.url), { recursive: true });
    const temporaryPath = `${registrationsPath}.tmp`;
    await writeFile(temporaryPath, JSON.stringify([...registrations.values()], null, 2), { mode: 0o600 });
    await rename(temporaryPath, registrationsPath);
}

function findRegisteredContact(registrations, ids) {
    const wanted = new Set(ids.map(normalizeJid));
    for (const contact of registrations.values()) {
        if ((contact.aliases || [contact.jid]).some(alias => wanted.has(normalizeJid(alias)))) return contact;
    }
    return null;
}

function isRegistrationMessage(text) {
    return /^(?:enregistr[eé](?:\s+(?:mon|ton|le|ce)\s+num[eé]ro)?|c['’]est\s+(?:fait|bon)|j['’]ai\s+(?:enregistr[eé]|sauvegard[eé])(?:\s+(?:mon|ton|le)\s+num[eé]ro)?|num[eé]ro\s+enregistr[eé])(?:\s*[.!])?$/i.test(text.trim());
}

function isUnregistrationMessage(text) {
    return /^(?:se d[eé]sinscrire|d[eé]sinscrire|stop)$/i.test(text.trim());
}

function isCeliaPhotoRequest(text) {
    return /\b(?:envoie(?:-moi|\s+)?|montre(?:-moi|\s+)?|partage(?:-moi|\s+)?|balance(?:-moi|\s+)?|envoi(?:e)?\s+de)\b[\s\S]{0,70}\b(?:photo(?:s)?|image(?:s)?|selfie(?:s)?)\b/i.test(text)
        || /\b(?:peux|pourrais)-tu\s+m['’]envoyer\b[\s\S]{0,50}\b(?:photo(?:s)?|image(?:s)?|selfie(?:s)?)\b/i.test(text)
        || /\b(?:ta|tes|une|plusieurs|toutes?\s+les)\s+(?:photo(?:s)?|image(?:s)?|selfie(?:s)?)\b/i.test(text);
}

function isCeliaVideoRequest(text) {
    return /\b(?:envoie|montre|partage|balance|envoi)\b[\s\S]{0,60}\b(?:vid[eé]o|clip)\b/i.test(text)
        || /\b(?:ta|une)\s+vid[eé]o\b/i.test(text);
}

function isMultipleCeliaPhotosRequest(text) {
    return /\b(?:plusieurs|toutes?(?:\s+les)?|quelques|des|tes|photos|images|selfies)\b/i.test(text)
        || /\b(?:2|3|4|5|plusieurs)\s+(?:photo|image|selfie)/i.test(text);
}

async function getCeliaPhotos(config) {
    const baseDir = path.dirname(fileURLToPath(import.meta.url));
    const configured = Array.isArray(config.CELIA_PHOTO_PATHS) && config.CELIA_PHOTO_PATHS.length
        ? config.CELIA_PHOTO_PATHS
        : [config.CELIA_PHOTO_PATH || 'media/celia-photo.jpg'];
    const photosDir = path.resolve(baseDir, config.CELIA_PHOTOS_DIR || 'media/celia-photos');
    let extraPhotos = [];
    try {
        extraPhotos = (await readdir(photosDir, { withFileTypes: true }))
            .filter(entry => entry.isFile() && /\.(?:jpe?g|png|webp)$/i.test(entry.name))
            .map(entry => path.join(photosDir, entry.name))
            .sort((a, b) => a.localeCompare(b));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    return [...new Set([...configured.map(file => path.resolve(baseDir, file)), ...extraPhotos])];
}

function hasBusyCommitment(text) {
    return /\b(?:je\s+suis\s+)?(?:occup[eé]e?|en\s+route|j['’]arrive|je\s+viens|je\s+suis\s+l[aà]|je\s+te\s+recontacte|je\s+te\s+rappelle|je\s+réponds?\s+(?:après|plus\s+tard)|je\s+parle\s+après|je\s+finis\s+(?:ça|un\s+truc)\s+et\s+je\s+te\s+réponds?)\b/i.test(text);
}

function cancelDmFollowups(jid) {
    for (const [messageId, followup] of pendingDmFollowups) {
        if (followup.jid !== jid) continue;
        const timer = dmFollowupTimers.get(messageId);
        if (timer) clearTimeout(timer);
        dmFollowupTimers.delete(messageId);
        pendingDmFollowups.delete(messageId);
    }
}

async function generateReply(prompt, history, speaker, messageText, config) {
    if (!hasGeminiApiKey(config)) {
        throw new Error('Clé Gemini absente de la configuration.');
    }

    const model = config.GEMINI_MODEL;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
        const response = await fetchWithGeminiKeyFallback(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: `${prompt}\n\nCONTINUITÉ DE CONVERSATION — PRIORITÉ\nL’historique ci-dessous est le fil de la conversation, dans l’ordre. Les messages de l’utilisateur et tes réponses précédentes sont distincts : ne confonds jamais qui a dit quoi. Avant d’écrire, identifie mentalement le sujet en cours, la dernière question posée, ce que la personne attend et les éléments déjà établis. Réponds précisément au dernier message en tenant compte de ce contexte, même s’il est très court (« oui », « pourquoi ? », « et après ? »). Reste sur le sujet déjà engagé tant que la personne ne l’a pas changé ou terminé. Ne lance pas un nouveau sujet, ne réponds pas à côté, ne répète pas une réponse déjà donnée et ne prétends pas qu’une étape est faite si elle ne l’est pas. Si la personne reprend un sujet après une pause, repars des derniers échanges pertinents au lieu de recommencer la conversation. Ne contredis pas les informations établies; si tu as fait une erreur, corrige-la simplement. Si une référence reste vraiment ambiguë malgré l’historique, pose une seule question courte plutôt que d’inventer.` }] },
                    contents: [
                        ...history,
                        { role: 'user', parts: [{ text: `${speaker}: ${messageText}` }] },
                    ],
                    generationConfig: { maxOutputTokens: 220, temperature: 0.9 },
                }),
                signal: controller.signal,
            },
            config,
        );
        if (!response.ok) {
            console.error(`[Célia IA] Gemini HTTP ${response.status}`);
            throw new Error(`Gemini HTTP ${response.status}`);
        }
        const result = await response.json();
        const answer = result.candidates?.[0]?.content?.parts
            ?.map(part => part.text || '')
            .join('')
            .trim() || null;
        if (!answer) throw new Error('Gemini a renvoyé une réponse vide.');
        return answer;
    } finally {
        clearTimeout(timeout);
    }
}

async function transcribeAudio(audio, mimeType, config) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.AUDIO_TRANSCRIBE_TIMEOUT_MS || 60000);
    try {
        const response = await fetchWithGeminiKeyFallback(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_TRANSCRIBE_MODEL || config.GEMINI_MODEL)}:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [
                    { text: 'Écoute attentivement cette note vocale WhatsApp. Transcris fidèlement les paroles en français, en conservant les noms propres et les expressions. Réponds uniquement par la transcription, sans commentaire.' },
                    { inline_data: { mime_type: mimeType || 'audio/ogg', data: audio.toString('base64') } },
                ] }],
                generationConfig: { maxOutputTokens: 1200, temperature: 0.1 },
            }),
            signal: controller.signal,
        }, config);
        if (!response.ok) {
            const detail = (await response.text()).slice(0, 500);
            console.error(`[Célia transcription] Gemini HTTP ${response.status}: ${detail}`);
            return '';
        }
        const result = await response.json();
        const transcript = result.candidates?.[0]?.content?.parts
            ?.map(part => part.text || '').join(' ').trim() || '';
        if (!transcript) console.warn('[Célia transcription] Gemini a reçu l’audio mais n’a renvoyé aucune transcription.');
        return transcript;
    } finally {
        clearTimeout(timeout);
    }
}

async function describeImage(image, mimeType, caption, config) {
    const response = await fetchWithGeminiKeyFallback(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent`,
        {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [
                    { text: `Décris cette image en français pour que Célia comprenne le contexte du groupe. Lis le texte visible si possible. Légende éventuelle : ${caption || '(aucune)'}` },
                    { inline_data: { mime_type: mimeType, data: image.toString('base64') } },
                ] }],
                generationConfig: { maxOutputTokens: 180, temperature: 0.3 },
            }),
        },
        config,
    );
    if (!response.ok) {
        console.error(`[Célia vision] Gemini HTTP ${response.status}`);
        return '';
    }
    const result = await response.json();
    return result.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('').trim() || '';
}

function adminIntent(text) {
    const value = text.toLocaleLowerCase('fr');
    if (/\b(lien|invitation)\b/.test(value) && /\b(groupe|partage|envoi|invite)\b/.test(value)) return 'invite';
    if (/\b(retire|enl[eè]ve|supprime|d[eé]met)\b/.test(value) && /\b(admin|administrat\w*|droits? d['’ ]?admin)\b/.test(value)) return 'demote';
    if (/\b(promouv\w*|nomm\w*|passe\w*|ajoute\w*)\b/.test(value) && /\b(admin|administrat\w*)\b/.test(value)) return 'promote';
    if (/\b(exclu\w*|expulse\w*|kick|banni\w*)\b/.test(value)
        || (/\b(supprime\w*|retire\w*)\b/.test(value)
            && /\b(personne|quelqu'un|quelqu’un|membre|utilisateur|participant|du groupe|le groupe)\b/.test(value))) return 'remove';
    return null;
}

function normalizeGroupName(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLocaleLowerCase('fr').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

async function findNamedGroup(celia, text) {
    if (!/\bgroupe\b/i.test(text) || typeof celia.groupFetchAllParticipating !== 'function') return null;
    const search = normalizeGroupName(text);
    const groups = await celia.groupFetchAllParticipating();
    const matches = Object.entries(groups || {}).map(([id, group]) => ({
        id: group.id || id,
        subject: String(group.subject || '').trim(),
    })).filter(group => group.subject && normalizeGroupName(group.subject).length >= 3
        && search.includes(normalizeGroupName(group.subject)));
    return matches.length === 1 ? matches[0] : null;
}

function requestedTargets(message, botJid) {
    const context = getContext(message);
    const sender = normalizeJid(message.key?.participant || '');
    const mentions = (context.mentionedJid || []).map(normalizeJid);
    const quoted = context.participant && normalizeJid(context.participant);
    return [...new Set([...mentions, ...(quoted ? [quoted] : [])])]
        .filter(jid => jid && jid !== sender && jid !== normalizeJid(botJid || ''));
}

async function handleAdminIntent(celia, message, text, botJid) {
    const action = adminIntent(text);
    if (!action) return false;
    const groupId = message.key.remoteJid;
    const sender = normalizeJid(message.key.participant || '');
    const groupInfo = await getGroupInfo(message, celia);
    const isOwner = checkIsOwner(sender, sender.split('@')[0], message, celia);
    const permissions = getUserPermissions(sender, isOwner, Boolean(groupInfo.isAdmin));
    if (!permissions.canUseAdminCommands) {
        await celia.sendMessage(groupId, {
            text: "t'es pas admin toi 😌 j'écoute que les admins pour ça",
            ...(sender ? { mentions: [sender] } : {}),
        }, { quoted: message });
        return true;
    }
    if (action === 'invite') {
        const code = await celia.groupInviteCode(groupId);
        await celia.sendMessage(groupId, { text: `Voici le lien du groupe : https://chat.whatsapp.com/${code}\nPartagez-le avec les personnes que vous souhaitez inviter.` }, { quoted: message });
        return true;
    }

    const targets = requestedTargets(message, botJid);
    if (!targets.length) {
        await celia.sendMessage(groupId, { text: 'Mentionne la personne ou réponds directement à son message pour que je sache qui tu désignes.' }, { quoted: message });
        return true;
    }
    const operation = action === 'promote' ? 'promote' : action === 'demote' ? 'demote' : 'remove';
    try {
        await celia.groupParticipantsUpdate(groupId, targets, operation);
        const labels = {
            promote: 'D’accord, je lui ai donné les droits administrateur.',
            demote: 'D’accord, je lui ai retiré les droits administrateur.',
            remove: 'D’accord, la personne a été exclue du groupe.',
        };
        await celia.sendMessage(groupId, { text: labels[operation], mentions: targets }, { quoted: message });
    } catch (error) {
        console.error(`[Célia groupe] Action ${operation} impossible:`, error.message);
        await celia.sendMessage(groupId, { text: 'Je n’ai pas pu faire ça. Vérifie que je suis administratrice du groupe.' }, { quoted: message });
    }
    return true;
}

async function generateVoice(text, config) {
    if (!hasGeminiApiKey(config)) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
        const response = await fetchWithGeminiKeyFallback('https://generativelanguage.googleapis.com/v1beta/interactions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                model: config.GEMINI_TTS_MODEL,
                input: [{
                    type: 'user_input',
                    content: [{
                        type: 'text',
                        text,
                        annotations: [{
                            type: 'speech_metadata',
                            style: 'Speak in French with a light Gabonese French accent. Young feminine voice, warm and conversational, natural pacing, clear pronunciation, lively but not theatrical, with human-like intonation and pauses.',
                        }],
                    }],
                }],
                response_format: { type: 'audio' },
                generation_config: { speech_config: [{ voice: config.GEMINI_TTS_VOICE }] },
            }),
            signal: controller.signal,
        }, config);
        if (!response.ok) {
            const details = await response.text();
            console.error(`[Célia TTS] Gemini HTTP ${response.status}: ${details.slice(0, 300)}`);
            return null;
        }
        const result = await response.json();
        const audioBase64 = result.output_audio?.data
            || result.steps?.flatMap(step => step.content || [])
                .filter(item => item.type === 'audio')
                .at(-1)?.data;
        return audioBase64 ? Buffer.from(audioBase64, 'base64') : null;
    } finally {
        clearTimeout(timeout);
    }
}

function toOpusVoiceNote(wavBuffer) {
    return new Promise(resolve => {
        const ffmpeg = spawn('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
            '-c:a', 'libopus', '-b:a', '32k', '-vbr', 'on',
            '-application', 'voip', '-f', 'ogg', 'pipe:1',
        ]);
        const chunks = [];
        ffmpeg.stdout.on('data', chunk => chunks.push(chunk));
        ffmpeg.on('error', () => resolve(null));
        ffmpeg.on('close', code => resolve(code === 0 ? Buffer.concat(chunks) : null));
        ffmpeg.stdin.on('error', () => {});
        ffmpeg.stdin.end(wavBuffer);
    });
}

export default function setupCeliaAIHandler(celia, config) {
    if (attachedCeliaSockets.has(celia)) return;
    attachedCeliaSockets.add(celia);
    diagnostics.handlerAttached += 1;
    diagnostics.lastStage = 'handler_attached';
    let promptPromise;
    const statusContacts = new Set();
    let saveContactsPending = Promise.resolve();
    let statusContactsLoaded = Promise.resolve();
    const persistStatusContacts = () => {
        saveContactsPending = saveContactsPending
            .then(() => writeJsonFile(statusContactsPath, [...statusContacts]))
            .catch(error => console.error('[Célia statut] Sauvegarde des contacts impossible:', error.message));
        return saveContactsPending;
    };
    const rememberStatusContact = async jid => {
        await statusContactsLoaded;
        addStatusContact(statusContacts, { id: jid });
        return persistStatusContacts();
    };
    if (!statusTimers.has(celia)) {
        for (const contact of celia.contactStore?.values?.() || []) addStatusContact(statusContacts, contact);
        statusContactsLoaded = readJsonFile(statusContactsPath, []).then(stored => {
            for (const jid of Array.isArray(stored) ? stored : []) addStatusContact(statusContacts, { id: jid });
        }).catch(error => console.error('[Célia statut] Chargement des contacts impossible:', error.message));
        const rememberContacts = async contacts => {
            await statusContactsLoaded;
            for (const contact of Array.isArray(contacts) ? contacts : [contacts]) addStatusContact(statusContacts, contact);
            await persistStatusContacts();
        };
        celia.ev.on('contacts.upsert', rememberContacts);
        celia.ev.on('contacts.update', rememberContacts);
        const statusTimer = setInterval(() => {
            publishDailyStatus(celia, config, statusContacts)
                .catch(error => console.error('[Célia statut] Publication impossible:', error.message));
        }, 5 * 60 * 1000);
        statusTimer.unref?.();
        statusTimers.set(celia, statusTimer);
        publishDailyStatus(celia, config, statusContacts)
            .catch(error => console.error('[Célia statut] Publication impossible:', error.message));
    }
    const scheduleDmFollowup = (chatId, jid, messageId, historyKey, speaker) => {
        if (config.DM_FOLLOWUP_ENABLED === false || !messageId) return;
        const followupKey = `${chatId}:${messageId}`;
        pendingDmFollowups.set(followupKey, { chatId, jid, historyKey, speaker, read: false });
    };
    celia.ev.on('messages.update', updates => {
        for (const item of updates || []) {
            if (!item.key?.fromMe || !item.key?.remoteJid || item.key.remoteJid.endsWith('@g.us')) continue;
            const status = Number(item.update?.status);
            if (status < 4) continue; // WhatsApp READ acknowledgement
            const followupKey = `${item.key.remoteJid}:${item.key.id}`;
            const followup = pendingDmFollowups.get(followupKey);
            if (!followup || followup.read) continue;
            followup.read = true;
            const delayMs = Math.max(60_000, Number(config.DM_FOLLOWUP_DELAY_MS) || 2 * 60 * 60 * 1000);
            const timer = setTimeout(async () => {
                dmFollowupTimers.delete(followupKey);
                if (pendingDmFollowups.get(followupKey) !== followup) return;
                try {
                    promptPromise ||= readFile(promptPath, 'utf8');
                    const prompt = await promptPromise;
                    const history = await loadConversationHistory(followup.historyKey);
                    const answer = await generateReply(
                        `${prompt}\n\nRELANCE PRIVÉE\nLa personne a lu le dernier message sans répondre. Décide si une petite relance est naturelle dans ce contexte. N'insiste pas, ne reproche rien et ne parle jamais des accusés de lecture. Si la conversation ne demande aucune suite, si la personne avait dit qu'elle était occupée, qu'elle arrivait ou qu'elle répondrait plus tard, réponds exactement [SKIP]. Sinon, écris un seul message bref et léger.`,
                        history,
                        followup.speaker,
                        'Évalue si une relance discrète convient maintenant.',
                        config,
                    );
                    if (pendingDmFollowups.get(followupKey) !== followup) return;
                    if (!answer || /^\[SKIP\]$/i.test(answer.trim())) {
                        pendingDmFollowups.delete(followupKey);
                        return;
                    }
                    const reply = limitReplyLength(answer, config.MAX_REPLY_CHARACTERS);
                    await celia.sendMessage(followup.chatId, { text: reply });
                    pendingDmFollowups.delete(followupKey);
                    await saveConversationHistory(followup.historyKey, [
                        ...history,
                        { role: 'user', parts: [{ text: `${followup.speaker}: [a lu sans répondre]` }] },
                        { role: 'model', parts: [{ text: reply }] },
                    ].slice(-MAX_HISTORY));
                } catch (error) {
                    pendingDmFollowups.delete(followupKey);
                    console.error('[Célia DM] Relance impossible:', error.message);
                }
            }, delayMs);
            timer.unref?.();
            dmFollowupTimers.set(followupKey, timer);
        }
    });
    const scheduleQuietCheck = groupId => {
        clearTimeout(groupIdleTimers.get(groupId));
        const timer = setTimeout(async () => {
            if (Math.random() >= (config.QUIET_GROUP_REPLY_CHANCE ?? 0.25)) return;
            if (Date.now() - (lastResponses.get(groupId) || 0) < (config.RANDOM_GROUP_REPLY_COOLDOWN_MS ?? 90000)) return;
            try {
                promptPromise ||= readFile(promptPath, 'utf8');
                const prompt = await promptPromise;
                const history = await loadConversationHistory(groupId);
                const recent = recentGroupMessages.get(groupId) || [];
                if (!history.length && !recent.length) return;
                const answer = await generateReply(prompt, history, 'Le groupe',
                    `Le groupe est calme depuis un moment. Voici les derniers messages :\n${recent.slice(-8).join('\n')}\nSi cela semble naturel, lance une petite relance liée à la conversation, en un message court. Sinon réponds exactement [SKIP].`, config);
                if (!answer || /^\[SKIP\]$/i.test(answer.trim())) return;
                await celia.sendMessage(groupId, { text: answer.slice(0, 700) });
                lastResponses.set(groupId, Date.now());
            } catch (error) {
                console.error('[Célia] Relance du groupe impossible:', error.message);
            }
        }, config.QUIET_GROUP_REPLY_DELAY_MS ?? 30 * 60 * 1000);
        timer.unref?.();
        groupIdleTimers.set(groupId, timer);
    };

    celia.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' && type !== 'append') return;
        diagnostics.events[type] = (diagnostics.events[type] || 0) + 1;
        diagnostics.lastEventAt = new Date().toISOString();
        diagnostics.lastEventType = type;
        diagnostics.lastStage = 'event_received';
        console.info(`[Célia messages] Événement ${type} reçu (${messages?.length || 0} message(s)).`);
        for (const message of messages || []) {
            const chatId = message.key?.remoteJid;
            const messageId = message.key?.id;
            if (!chatId || !messageId || message.key.fromMe) continue;
            const messageInfo = getMessageInfo(message, celia);
            diagnostics.inbound += 1;
            diagnostics.lastStage = 'inbound_message';

            const isGroup = chatId.endsWith('@g.us');
            if (chatId === 'status@broadcast') {
                const statusOwnerIds = [message.key.participantAlt, message.key.participant, message.key.remoteJidAlt]
                    .filter(value => typeof value === 'string' && value)
                    .map(normalizeJid);
                for (const jid of [...statusOwnerIds]) {
                    if (!jid.endsWith('@lid')) continue;
                    try {
                        const phoneJid = await celia.signalRepository?.lidMapping?.getPNForLID(jid);
                        if (phoneJid) statusOwnerIds.push(normalizeJid(phoneJid));
                    } catch (error) {
                        console.warn('[Célia statut] Résolution du contact impossible:', error.message);
                    }
                }
                const registrations = await getRegistrations();
                const statusOwner = findRegisteredContact(registrations, statusOwnerIds);
                if (!statusOwner?.statusOptIn) continue;
                if (config.AUTO_READ_MESSAGES !== false && typeof celia.readMessages === 'function') {
                    diagnostics.readAttempts += 1;
                    celia.readMessages([message.key]).then(() => {
                        diagnostics.readSuccess += 1;
                    }).catch(error => {
                        diagnostics.readErrors += 1;
                        diagnostics.lastErrorAt = new Date().toISOString();
                        diagnostics.lastErrorName = error?.name || 'Error';
                        console.error('[Célia statut] Lecture impossible:', error.message);
                    });
                }
                const statusOwnerJid = statusOwnerIds.find(jid => jid.endsWith('@s.whatsapp.net'))
                    || (statusOwner.phone ? `${statusOwner.phone}@s.whatsapp.net` : statusOwner.jid);
                if (!statusOwnerJid || !statusOwnerJid.endsWith('@s.whatsapp.net')) continue;
                const lastCommentAt = lastStatusComments.get(statusOwner.jid) || 0;
                const commentCooldown = config.STATUS_REPLY_COOLDOWN_MS ?? 6 * 60 * 60 * 1000;
                if (Date.now() - lastCommentAt < commentCooldown
                    || Math.random() >= (config.STATUS_REPLY_CHANCE ?? 0.10)) continue;

                try {
                    const statusContent = unwrapMessage(message.message);
                    let statusText = statusContent.conversation
                        || statusContent.extendedTextMessage?.text
                        || statusContent.imageMessage?.caption
                        || statusContent.videoMessage?.caption
                        || '';
                    if (statusContent.imageMessage && hasGeminiApiKey(config)) {
                        const image = await downloadMediaMessage(message, 'buffer', {}, {
                            logger: console,
                            reuploadRequest: celia.updateMediaMessage,
                        });
                        const description = await describeImage(image,
                            String(statusContent.imageMessage.mimetype || 'image/jpeg').split(';')[0].trim(), statusText, config);
                        if (description) statusText = `${statusText ? `Légende : ${statusText}\n` : ''}${description}`;
                    }
                    if (statusContent.audioMessage && hasGeminiApiKey(config)) {
                        const audio = await downloadMediaMessage(message, 'buffer', {}, {
                            logger: console,
                            reuploadRequest: celia.updateMediaMessage,
                        });
                        const transcript = await transcribeAudio(audio,
                            String(statusContent.audioMessage.mimetype || 'audio/ogg').split(';')[0].trim(), config);
                        if (transcript) statusText = `Audio : ${transcript}`;
                    }
                    if (!statusText) statusText = 'La personne a partagé un statut visuel.';
                    promptPromise ||= readFile(promptPath, 'utf8');
                    const prompt = await promptPromise;
                    const historyKey = `dm:${statusOwner.jid}`;
                    const history = await loadConversationHistory(historyKey);
                    const answer = await generateReply(prompt, history, statusOwner.name || 'Cette personne',
                        `Elle vient de publier ce statut : ${statusText.slice(0, 1000)}. Écris un commentaire court et précis qui réagit vraiment à ce statut. Si tu n’as rien de naturel à ajouter, réponds exactement [SKIP].`, config);
                    if (!answer || /^\[SKIP\]$/i.test(answer.trim())) continue;
                    const reply = limitReplyLength(answer, config.MAX_REPLY_CHARACTERS);
                    await celia.sendMessage(statusOwnerJid, { text: reply }, { quoted: message });
                    lastStatusComments.set(statusOwner.jid, Date.now());
                    await saveConversationHistory(historyKey, [
                        ...history,
                        { role: 'user', parts: [{ text: `${statusOwner.name || 'Cette personne'} : [statut] ${statusText.slice(0, 700)}` }] },
                        { role: 'model', parts: [{ text: reply }] },
                    ]);
                } catch (error) {
                    console.error('[Célia statut] Lecture ou commentaire impossible:', error.message);
                }
                continue;
            }
            if (config.AUTO_READ_MESSAGES !== false
                && (!isGroup || config.AUTO_READ_GROUP_MESSAGES !== false)
                && typeof celia.readMessages === 'function') {
                diagnostics.readAttempts += 1;
                celia.readMessages([message.key]).then(() => {
                    diagnostics.readSuccess += 1;
                }).catch(error => {
                    diagnostics.readErrors += 1;
                    diagnostics.lastErrorAt = new Date().toISOString();
                    diagnostics.lastErrorName = error?.name || 'Error';
                    diagnostics.lastStage = 'read_error';
                    console.error('[Célia] Lecture auto impossible:', error.message);
                });
            }

            const dedupeKey = `${chatId}:${messageId}`;
            if (seenMessages.has(dedupeKey)) continue;
            seenMessages.add(dedupeKey);
            if (seenMessages.size > 5000) seenMessages.clear();

            // On marque les anciens messages synchronisés comme lus, mais on ne
            // répond pas rétroactivement à un historique reçu après reconnexion.
            if (type === 'append') {
                const timestamp = Number(message.messageTimestamp?.toString?.() || message.messageTimestamp || 0);
                const ageSeconds = timestamp ? Date.now() / 1000 - timestamp : Infinity;
                if (ageSeconds > 120 || ageSeconds < -60) continue;
            }

            const extractedText = getMessageText(message.message).trim();
            let text = extractedText || (/^\[[^\]]+\]$/.test(messageInfo.body) ? '' : String(messageInfo.body || '').trim());
            const stickerPackName = getStickerPackName(text);
            if (stickerPackName) {
                const senderJid = normalizeJid(messageInfo.sender || message.key.participantAlt || message.key.participant || message.key.remoteJid);
                const senderIds = [senderJid, message.key.remoteJidAlt, message.key.participantAlt, message.key.participant]
                    .filter(Boolean).map(normalizeJid);
                const senderNumbers = senderIds.map(jid => jid.split('@')[0].split(':')[0]);
                const isOwner = (config.OWNERS || []).some(owner => senderIds.includes(normalizeJid(owner)))
                    || senderNumbers.includes(String(config.OWNER_NUMBER || ''));
                let isAdmin = false;
                if (isGroup) {
                    try {
                        const metadata = await celia.groupMetadata(chatId);
                        const participant = metadata.participants?.find(item => normalizeJid(item.id || item.jid) === senderJid);
                        isAdmin = participant?.admin === 'admin' || participant?.admin === 'superadmin';
                    } catch (error) {
                        console.warn('[Célia stickers] Impossible de vérifier le statut admin:', error.message);
                    }
                }
                if (isOwner || isAdmin) {
                    try {
                        await importTelegramStickerPack(celia, chatId, message, stickerPackName, config);
                    } catch (error) {
                        console.error('[Célia stickers] Import impossible:', error.message);
                        await celia.sendMessage(chatId, { text: 'Je n’ai pas réussi à importer ce pack Telegram.' }, { quoted: message }).catch(() => {});
                    }
                    continue;
                }
            }
            if (isGroup && text && typeof celia.sendMessage === 'function') {
                const senderKey = normalizeJid(messageInfo.sender || message.key.participantAlt || message.key.participant || '');
                maybeReactToMessage(celia, chatId, message, text, senderKey, config);
            }
            if (!isGroup) {
                const senderIds = [message.key.remoteJid, message.key.remoteJidAlt, message.key.participant, message.key.participantAlt, messageInfo.sender]
                    .filter(value => typeof value === 'string' && value)
                    .map(normalizeJid);
                const senderJid = senderIds[0];
                if (!senderJid) continue;
                cancelDmFollowups(senderJid);

                try {
                    const registrations = await getRegistrations();
                    let registeredContact = findRegisteredContact(registrations, senderIds);
                    const isOwner = checkIsOwner(senderJid, senderIds.find(jid => jid.endsWith('@s.whatsapp.net'))?.split('@')[0], message, celia);
                    if (isOwner && !registeredContact) {
                        registeredContact = {
                            jid: senderJid,
                            aliases: senderIds,
                            name: String(message.pushName || 'Messy').trim().slice(0, 100),
                            phone: '24166230950',
                            registeredAt: new Date().toISOString(),
                            statusOptIn: true,
                            contactSaveRequestedAt: new Date().toISOString(),
                        };
                        registrations.set(registeredContact.jid, registeredContact);
                        await saveRegistrations(registrations);
                        await rememberStatusContact('24166230950@s.whatsapp.net');
                        registrationsPromise = Promise.resolve(registrations);
                    }
                    if (isRegistrationMessage(text)) {
                        const contact = registeredContact || {
                            jid: senderJid,
                            aliases: [],
                            name: String(message.pushName || '').trim().slice(0, 100),
                            registeredAt: new Date().toISOString(),
                        };
                        contact.aliases = [...new Set([...contact.aliases, ...senderIds])];
                        if (!contact.name && message.pushName) contact.name = String(message.pushName).trim().slice(0, 100);
                        contact.phone = senderIds.find(jid => jid.endsWith('@s.whatsapp.net'))?.split('@')[0] || contact.phone || '';
                        contact.statusOptIn = true;
                        contact.contactSaveRequestedAt ||= new Date().toISOString();
                        registrations.set(contact.jid, contact);
                        await saveRegistrations(registrations);
                        if (contact.phone) await rememberStatusContact(`${contact.phone}@s.whatsapp.net`);
                        registrationsPromise = Promise.resolve(registrations);
                        await celia.sendMessage(chatId, { text: `Merci${contact.name ? `, ${contact.name}` : ''}. J’ai gardé ton numéro. Si tes réglages WhatsApp me donnent accès à tes statuts, je pourrai les voir.` }, { quoted: message });
                        continue;
                    }
                    if (isUnregistrationMessage(text)) {
                        if (isOwner) {
                            await celia.sendMessage(chatId, { text: 'Tu es propriétaire, je reste disponible pour toi.' }, { quoted: message });
                            continue;
                        }
                        if (!registeredContact) {
                            await celia.sendMessage(chatId, { text: 'Tu n’étais pas inscrit·e aux discussions privées.' }, { quoted: message });
                            continue;
                        }
                        registrations.delete(registeredContact.jid);
                        await saveRegistrations(registrations);
                        registrationsPromise = Promise.resolve(registrations);
                        await celia.sendMessage(chatId, { text: 'C’est noté, je ne répondrai plus à tes messages privés.' }, { quoted: message });
                        continue;
                    }
                    if (!registeredContact) {
                        registeredContact = {
                            jid: senderJid,
                            aliases: senderIds,
                            name: String(message.pushName || '').trim().slice(0, 100),
                            phone: senderIds.find(jid => jid.endsWith('@s.whatsapp.net'))?.split('@')[0] || '',
                            registeredAt: new Date().toISOString(),
                            statusOptIn: false,
                            contactSaveRequestedAt: new Date().toISOString(),
                        };
                        registrations.set(registeredContact.jid, registeredContact);
                        await saveRegistrations(registrations);
                        registrationsPromise = Promise.resolve(registrations);
                        diagnostics.lastStage = 'dm_contact_saved_locally';
                        const ownNumber = String(celia.user?.id || '').split('@')[0].split(':')[0];
                        await celia.sendMessage(chatId, {
                            text: `J’ai gardé ton numéro. Enregistre aussi le mien${ownNumber ? ` (+${ownNumber})` : ''} dans tes contacts et réponds « c’est fait » si tu veux que je puisse voir tes statuts lorsqu’ils me sont accessibles.`,
                        }, { quoted: message });
                    }
                    if (!registeredContact.contactSaveRequestedAt && !registeredContact.statusOptIn) {
                        registeredContact.contactSaveRequestedAt = new Date().toISOString();
                        registrations.set(registeredContact.jid, registeredContact);
                        await saveRegistrations(registrations);
                        const ownNumber = String(celia.user?.id || '').split('@')[0].split(':')[0];
                        await celia.sendMessage(chatId, {
                            text: `Enregistre mon numéro${ownNumber ? ` (+${ownNumber})` : ''} dans tes contacts et réponds « c’est fait » si tu veux que je puisse voir tes statuts lorsqu’ils me sont accessibles.`,
                        }, { quoted: message });
                    }
                    if (text && typeof celia.sendMessage === 'function') {
                        maybeReactToMessage(celia, chatId, message, text, senderJid, config);
                    }
                    const dmContent = unwrapMessage(message.message);
                    const dmAudio = dmContent.audioMessage;
                    const dmImage = dmContent.imageMessage;
                    const dmSticker = dmContent.stickerMessage;
                    if (dmAudio && hasGeminiApiKey(config)) {
                        const fileLength = getAudioFileLength(dmAudio);
                        if (!fileLength || fileLength <= (config.MAX_AUDIO_INPUT_BYTES || 15 * 1024 * 1024)) {
                            try {
                                const audio = await downloadIncomingAudio(celia, message);
                                if (!audio?.length) throw new Error('Le média audio téléchargé est vide.');
                                if (audio.length > (config.MAX_AUDIO_INPUT_BYTES || 15 * 1024 * 1024)) throw new Error('Audio trop volumineux.');
                                const mimeType = String(dmAudio.mimetype || 'audio/ogg').split(';')[0].trim().toLowerCase();
                                const transcript = await transcribeAudio(audio, mimeType, config);
                                if (transcript) text = `${text ? `${text}\n` : ''}Transcription de l’audio : ${transcript}`;
                            } catch (error) {
                                console.error('[Célia DM] Transcription audio impossible:', error.message);
                            }
                        } else {
                            text = `${text ? `${text}\n` : ''}[La note vocale est trop volumineuse pour être écoutée.]`;
                        }
                    }
                    const hasDeferredReply = hasBusyCommitment(text);
                    if ((dmImage || dmSticker) && hasGeminiApiKey(config)) {
                        try {
                            let image = await downloadMediaMessage(message, 'buffer', {}, {
                                logger: console,
                                reuploadRequest: celia.updateMediaMessage,
                            });
                            let mimeType = String((dmSticker || dmImage).mimetype || (dmSticker ? 'image/webp' : 'image/jpeg')).split(';')[0].trim();
                            if (dmSticker || mimeType === 'image/webp') {
                                image = await sharp(image).png().toBuffer();
                                mimeType = 'image/png';
                            }
                            const description = await describeImage(
                                image,
                                mimeType,
                                `${dmSticker ? 'Autocollant reçu. ' : ''}${dmImage?.caption || text || ''}`,
                                config,
                            );
                            if (description) text = `${text ? `Légende : ${text}\n` : ''}${dmSticker ? 'Description de l’autocollant' : 'Description de l’image'} : ${description}`;
                        } catch (error) {
                            console.error('[Célia DM] Lecture image ou autocollant impossible:', error.message);
                        }
                    }
                    if ((dmImage || dmSticker)
                        && Math.random() >= (config.DM_IMAGE_COMMENT_CHANCE ?? 0.68)) continue;
                    if (isCeliaVideoRequest(text)) {
                        const videoPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), config.CELIA_VIDEO_PATH || 'media/celia-video.mp4');
                        try {
                            const video = await readFile(videoPath);
                            const extension = path.extname(videoPath).toLowerCase();
                            const mimetype = extension === '.webm' ? 'video/webm' : extension === '.mov' ? 'video/quicktime' : 'video/mp4';
                            await celia.sendMessage(chatId, { video, mimetype, caption: config.CELIA_DISPLAY_NAME || 'Célia' }, { quoted: message });
                        } catch (error) {
                            if (error.code !== 'ENOENT') console.error('[Célia DM] Envoi de la vidéo impossible:', error.message);
                            await celia.sendMessage(chatId, { text: 'Je n’ai pas encore de vidéo configurée.' }, { quoted: message });
                        }
                        continue;
                    }
                    if (isCeliaPhotoRequest(text)) {
                        try {
                            const photoPaths = await getCeliaPhotos(config);
                            const selectedPaths = isMultipleCeliaPhotosRequest(text) ? photoPaths : photoPaths.slice(0, 1);
                            let sent = 0;
                            for (const photoPath of selectedPaths) {
                                try {
                                    const photo = await readFile(photoPath);
                                    const extension = path.extname(photoPath).toLowerCase();
                                    const mimetype = extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : 'image/jpeg';
                                    await celia.sendMessage(chatId, {
                                        image: photo,
                                        mimetype,
                                        ...(sent === 0 ? { caption: `${config.CELIA_DISPLAY_NAME || 'Célia'}, ${config.CELIA_AGE || 18} ans.` } : {}),
                                    }, sent === 0 ? { quoted: message } : {});
                                    sent++;
                                } catch (error) {
                                    if (error.code !== 'ENOENT') throw error;
                                }
                            }
                            if (!sent) await celia.sendMessage(chatId, { text: 'Mes photos ne sont pas encore configurées ici.' }, { quoted: message });
                        } catch (error) {
                            console.error('[Célia DM] Envoi des photos impossible:', error.message);
                            await celia.sendMessage(chatId, { text: 'Je n’ai pas réussi à envoyer mes photos.' }, { quoted: message });
                        }
                        continue;
                    }
                    const dmAction = adminIntent(text);
                    if (dmAction) {
                        let targetGroup;
                        try {
                            targetGroup = await findNamedGroup(celia, text);
                        } catch (error) {
                            console.error('[Célia DM] Recherche du groupe impossible:', error.message);
                        }
                        if (!targetGroup) {
                            await celia.sendMessage(chatId, { text: 'Indique le nom exact du groupe dans ton message pour que je sache où agir.' }, { quoted: message });
                            continue;
                        }
                        const senderPhoneJid = senderIds.find(jid => jid.endsWith('@s.whatsapp.net'));
                        const groupCommand = {
                            ...message,
                            key: {
                                ...message.key,
                                remoteJid: targetGroup.id,
                                participant: senderJid,
                                participantAlt: senderPhoneJid && senderPhoneJid !== senderJid ? senderPhoneJid : message.key.participantAlt,
                            },
                        };
                        const groupInfo = await getGroupInfo(groupCommand, celia);
                        const ownerInDm = checkIsOwner(senderJid, senderPhoneJid?.split('@')[0], message, celia);
                        const permissions = getUserPermissions(senderJid, ownerInDm, Boolean(groupInfo.isAdmin));
                        if (!permissions.canUseAdminCommands) {
                            await celia.sendMessage(chatId, { text: 'Tu dois être propriétaire ou administrateur de ce groupe pour me demander ça.' }, { quoted: message });
                            continue;
                        }
                        try {
                            if (await handleAdminIntent(celia, groupCommand, text, [...getBotJids(celia)][0])) {
                                await celia.sendMessage(chatId, { text: `J’ai traité ta demande pour le groupe « ${targetGroup.subject} ».` }, { quoted: message });
                                continue;
                            }
                        } catch (error) {
                            console.error('[Célia DM] Action de groupe impossible:', error.message);
                            await celia.sendMessage(chatId, { text: 'Je n’ai pas pu effectuer cette action dans le groupe.' }, { quoted: message });
                            continue;
                        }
                    }
                    if (!text && dmAudio) {
                        await celia.sendMessage(chatId, { text: 'Je n’ai pas réussi à comprendre cet audio. Tu peux me le renvoyer ou m’écrire ce que tu disais ?' }, { quoted: message }).catch(() => {});
                        continue;
                    }
                    if (!text) continue;

                    try {
                        diagnostics.aiAttempts += 1;
                        diagnostics.lastStage = 'dm_ai_generation';
                        const historyKey = `dm:${registeredContact.jid}`;
                        const speaker = registeredContact.name || message.pushName || senderJid.split('@')[0] || 'Toi';
                        await enqueueReply(chatId, async () => {
                            promptPromise ||= readFile(promptPath, 'utf8');
                            const prompt = await promptPromise;
                            const history = await loadConversationHistory(historyKey);
                            const explicitAudioRequest = isExplicitAudioReplyRequest(text);
                            const wantsAudio = explicitAudioRequest || Math.random() < (config.AUDIO_REPLY_CHANCE ?? 0.32);
                            await celia.sendPresenceUpdate(wantsAudio ? 'recording' : 'composing', chatId);
                            const dmPrompt = `${prompt}\n\nCONVERSATION PRIVÉE APRÈS INSCRIPTION\nCette personne s’est inscrite explicitement aux échanges privés. Tu peux répondre normalement à ses DM. Ne lui demande pas une autorisation supplémentaire, ne la menace pas de blocage et ne prétends pas que les DM sont interdits. Garde ta personnalité habituelle.`;
                            const dmMessageText = `${text}${await ownMessageReference(message, text, history, celia)}`;
                            const answer = await generateReply(dmPrompt, history, speaker, dmMessageText, config);
                            if (!answer) {
                                await celia.sendPresenceUpdate('paused', chatId);
                                return;
                            }
                            const reply = limitReplyLength(answer, config.MAX_REPLY_CHARACTERS);
                            const sendAsAudio = explicitAudioRequest || (reply.length >= 18 && wantsAudio);
                            const audio = sendAsAudio ? await generateVoice(reply, config) : null;
                            let sentReply;
                            if (audio) {
                                const opusAudio = await toOpusVoiceNote(audio);
                                await celia.sendPresenceUpdate('recording', chatId);
                                sentReply = await celia.sendMessage(chatId, opusAudio
                                    ? { audio: opusAudio, mimetype: 'audio/ogg; codecs=opus', ptt: true }
                                    : { audio, mimetype: 'audio/wav', ptt: false }, { quoted: message });
                            } else {
                                await celia.sendPresenceUpdate('composing', chatId);
                                const fallbackText = explicitAudioRequest
                                    ? `${reply}\n\nJe n’ai pas réussi à joindre l’audio cette fois.`
                                    : reply;
                                sentReply = await celia.sendMessage(chatId, { text: fallbackText }, { quoted: message });
                            }
                            diagnostics.repliesSent += 1;
                            diagnostics.lastStage = 'dm_reply_sent';
                            rememberOwnMessage(reply).catch(error => console.warn('[Célia] Mémorisation locale impossible:', error.message));
                            if (!hasDeferredReply) scheduleDmFollowup(chatId, senderJid, sentReply?.key?.id, historyKey, speaker);
                            if (Math.random() < (config.STICKER_REPLY_CHANCE ?? 0.33)) {
                                const sticker = await makeSticker();
                                if (sticker) await celia.sendMessage(chatId, { sticker });
                            }
                            await saveConversationHistory(historyKey, [
                                ...history,
                                { role: 'user', parts: [{ text: `${speaker}: ${text}` }] },
                                { role: 'model', parts: [{ text: reply }] },
                            ].slice(-MAX_HISTORY));
                        });
                        await celia.sendPresenceUpdate('paused', chatId);
                    } catch (error) {
                        diagnostics.aiErrors += 1;
                        diagnostics.lastErrorAt = new Date().toISOString();
                        diagnostics.lastErrorName = error?.name || 'Error';
                        diagnostics.lastStage = 'dm_reply_error';
                        await celia.sendPresenceUpdate('paused', chatId).catch(() => {});
                        console.error('[Célia DM] Erreur de réponse:', error.message);
                        await celia.sendMessage(chatId, { text: 'Je n’arrive pas à répondre pour le moment. Réessaie dans un instant.' }, { quoted: message }).catch(() => {});
                    }
                } catch (error) {
                    console.error('[Célia inscriptions] Traitement impossible:', error.message);
                }
                continue;
            }

            const groupId = chatId;
            {
                const audioMessage = unwrapMessage(message.message).audioMessage;
                if (audioMessage && hasGeminiApiKey(config)) {
                    const fileLength = getAudioFileLength(audioMessage);
                    if (fileLength > (config.MAX_AUDIO_INPUT_BYTES || 15 * 1024 * 1024)) {
                        text = `${text ? `${text}\n` : ''}[La note vocale est trop volumineuse pour être écoutée.]`;
                    } else {
                    try {
                        const audio = await downloadIncomingAudio(celia, message);
                        if (!audio?.length) throw new Error('Le média audio téléchargé est vide.');
                        if (audio.length > (config.MAX_AUDIO_INPUT_BYTES || 15 * 1024 * 1024)) throw new Error('Audio trop volumineux.');
                        const mimeType = String(audioMessage.mimetype || 'audio/ogg').split(';')[0].trim().toLowerCase();
                        const transcript = await transcribeAudio(audio, mimeType, config);
                        text = transcript
                            ? `${text ? `${text}\n` : ''}Transcription de l’audio : ${transcript}`
                            : '[Je n’ai pas réussi à comprendre cette note vocale.]';
                    } catch (error) {
                        console.error('[Célia transcription] Erreur de lecture audio:', error.message);
                        text = '[Je n’ai pas réussi à écouter cette note vocale.]';
                    }
                    }
                }
            }
            const imageMessage = unwrapMessage(message.message).imageMessage;
            const botJids = getBotJids(celia);
            if (!botJids.size) continue;

            const triggered = isTriggered(message, text, botJids);
            const senderJid = normalizeJid(messageInfo.sender || message.key.participantAlt || message.key.participant || '');
            const randomChance = config.RANDOM_GROUP_REPLY_CHANCE ?? 0.035;
            const authorCooldown = config.RANDOM_GROUP_REPLY_COOLDOWN_MS ?? 90000;
            if (imageMessage && hasGeminiApiKey(config)) {
                try {
                    const image = await downloadMediaMessage(message, 'buffer', {}, {
                        logger: console,
                        reuploadRequest: celia.updateMediaMessage,
                    });
                    const mimeType = String(imageMessage.mimetype || 'image/jpeg').split(';')[0].trim();
                    const description = await describeImage(image, mimeType, imageMessage.caption || text, config);
                    if (description) text = `${text ? `Légende du message : ${text}\n` : ''}Description de l’image : ${description}`;
                } catch (error) {
                    console.error('[Célia vision] Erreur de lecture image:', error.message);
                }
            }
            if (!text) text = 'Un membre a partagé une image dans le groupe.';
            const speaker = message.pushName || senderJid.split('@')[0] || 'Membre';
            const recent = recentGroupMessages.get(groupId) || [];
            recent.push(`${speaker}: ${text}`);
            recentGroupMessages.set(groupId, recent.slice(-12));
            scheduleQuietCheck(groupId);

            const explicitAudioRequest = isExplicitAudioReplyRequest(text);
            const randomEligible = senderJid
                && Date.now() - (lastAuthorResponses.get(senderJid) || 0) >= authorCooldown
                && Math.random() < randomChance;
            if (!triggered && !randomEligible && !explicitAudioRequest) {
                diagnostics.groupIgnored += 1;
                diagnostics.lastStage = 'group_not_triggered';
                continue;
            }

            if (triggered) {
                try {
                    if (await handleAdminIntent(celia, message, text, [...botJids][0])) continue;
                } catch (error) {
                    console.error('[Célia groupe] Vérification de commande impossible:', error.message);
                    await celia.sendMessage(groupId, { text: 'Je n’ai pas pu vérifier les droits ou faire cette action.' }, { quoted: message });
                    continue;
                }
            }

            const now = Date.now();
            const responseCooldown = config.RANDOM_GROUP_REPLY_COOLDOWN_MS ?? 90000;
            if (!triggered && !explicitAudioRequest && now - (lastResponses.get(groupId) || 0) < responseCooldown) continue;
            lastResponses.set(groupId, now);
            if (senderJid) lastAuthorResponses.set(senderJid, now);

            await enqueueReply(groupId, async () => {
            try {
                diagnostics.aiAttempts += 1;
                diagnostics.lastStage = 'group_ai_generation';
                promptPromise ||= readFile(promptPath, 'utf8');
                const prompt = await promptPromise;
                const history = await loadConversationHistory(groupId);
                const ownReference = await ownMessageReference(message, text, history, celia);
                // Keep messages that did not directly trigger Célia in context too.
                // Without this, she sees only the messages she answered and loses
                // the subject the group was discussing between her replies.
                const recentContext = (recentGroupMessages.get(groupId) || [])
                    .slice(0, -1)
                    .slice(-10)
                    .map(line => String(line).slice(0, 400));
                const groupContext = recentContext.length
                    ? `CONTEXTE RÉCENT DU GROUPE (ordre chronologique; ces messages ne te sont pas tous adressés) :\n${recentContext.join('\n')}\n\n`
                    : '';
                const messageForModel = triggered
                    ? `${groupContext}MESSAGE ACTUEL ADRESSÉ À CÉLIA : ${text}${ownReference}`
                    : `${groupContext}MESSAGE ACTUEL : ${text}${ownReference}\n\nTu n’es pas obligée de répondre à ce message. Réponds seulement si une intervention courte et naturelle convient; sinon réponds exactement [SKIP].`;
                const wantsAudio = explicitAudioRequest || Math.random() < (config.AUDIO_REPLY_CHANCE ?? 0.32);
                await celia.sendPresenceUpdate(wantsAudio ? 'recording' : 'composing', groupId);
                const answer = await generateReply(prompt, history, speaker, messageForModel, config);
                if (!answer || (!triggered && !explicitAudioRequest && /^\[SKIP\]$/i.test(answer.trim()))) {
                    diagnostics.lastStage = 'group_ai_skipped';
                    await celia.sendPresenceUpdate('paused', groupId);
                    return;
                }
                const trimmedAnswer = limitReplyLength(answer, config.MAX_REPLY_CHARACTERS);
                const sendAsAudio = explicitAudioRequest || (trimmedAnswer.length >= 18 && wantsAudio);
                const audio = sendAsAudio ? await generateVoice(trimmedAnswer, config) : null;
                if (audio) {
                    const opusAudio = await toOpusVoiceNote(audio);
                    await celia.sendPresenceUpdate('recording', groupId);
                    await celia.sendMessage(groupId, opusAudio
                        ? { audio: opusAudio, mimetype: 'audio/ogg; codecs=opus', ptt: true }
                        : { audio, mimetype: 'audio/wav', ptt: false }, { quoted: message });
                } else {
                    await celia.sendPresenceUpdate('composing', groupId);
                    const fallbackText = explicitAudioRequest
                        ? `${trimmedAnswer}\n\nJe n’ai pas réussi à joindre l’audio cette fois.`
                        : trimmedAnswer;
                    await celia.sendMessage(groupId, { text: fallbackText }, { quoted: message });
                }
                diagnostics.repliesSent += 1;
                diagnostics.lastStage = 'group_reply_sent';
                rememberOwnMessage(trimmedAnswer).catch(error => console.warn('[Célia] Mémorisation locale impossible:', error.message));

                if (Math.random() < (config.STICKER_REPLY_CHANCE ?? 0.33)) {
                    const sticker = await makeSticker();
                    if (sticker) await celia.sendMessage(groupId, { sticker });
                }
                await celia.sendPresenceUpdate('paused', groupId);

                const nextHistory = [
                    ...history,
                    { role: 'user', parts: [{ text: `${speaker}: ${text}` }] },
                    { role: 'model', parts: [{ text: trimmedAnswer }] },
                ].slice(-MAX_HISTORY);
                await saveConversationHistory(groupId, nextHistory);
            } catch (error) {
                diagnostics.aiErrors += 1;
                diagnostics.lastErrorAt = new Date().toISOString();
                diagnostics.lastErrorName = error?.name || 'Error';
                diagnostics.lastStage = 'group_reply_error';
                await celia.sendPresenceUpdate('paused', groupId).catch(() => {});
                console.error('[Célia IA] Erreur de réponse:', error.message);
                if (triggered) {
                    await celia.sendMessage(groupId, { text: 'Je n’arrive pas à répondre pour le moment. Réessaie dans un instant.' }, { quoted: message }).catch(() => {});
                }
            }
            });
        }
    });
}

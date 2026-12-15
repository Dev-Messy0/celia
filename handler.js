import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const promptPath = fileURLToPath(new URL('./system/celia-prompt.txt', import.meta.url));
const histories = new Map();
const lastResponses = new Map();
const seenMessages = new Set();
const MAX_HISTORY = 8;
const GROUP_COOLDOWN_MS = 2500;

function unwrapMessage(message = {}) {
    let current = message;
    for (let i = 0; i < 5; i++) {
        const wrapped = current.ephemeralMessage?.message
            || current.viewOnceMessage?.message
            || current.viewOnceMessageV2?.message
            || current.documentWithCaptionMessage?.message;
        if (!wrapped) break;
        current = wrapped;
    }
    return current;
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
    return jid.replace(/:\d+(?=@)/, '');
}

function isTriggered(message, text, botJid) {
    const context = unwrapMessage(message.message).extendedTextMessage?.contextInfo
        || unwrapMessage(message.message).imageMessage?.contextInfo
        || unwrapMessage(message.message).videoMessage?.contextInfo
        || {};
    const bot = normalizeJid(botJid);
    const mentionsBot = (context.mentionedJid || []).some(jid => normalizeJid(jid) === bot);
    const repliedToBot = normalizeJid(context.participant || '') === bot;
    return mentionsBot || repliedToBot || /\bc[eé]lia\b/i.test(text);
}

async function generateReply(prompt, history, speaker, messageText) {
    const apiKey = process.env.CELIA_GEMINI_API_KEY;
    if (!apiKey) {
        console.warn('[Célia IA] CELIA_GEMINI_API_KEY manquante.');
        return null;
    }

    const model = process.env.CELIA_GEMINI_MODEL || 'gemini-2.5-flash';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
        const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-goog-api-key': apiKey,
                },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: prompt }] },
                    contents: [
                        ...history,
                        { role: 'user', parts: [{ text: `${speaker}: ${messageText}` }] },
                    ],
                    generationConfig: { maxOutputTokens: 220, temperature: 0.9 },
                }),
                signal: controller.signal,
            },
        );
        if (!response.ok) {
            console.error(`[Célia IA] Gemini HTTP ${response.status}`);
            return null;
        }
        const result = await response.json();
        return result.candidates?.[0]?.content?.parts
            ?.map(part => part.text || '')
            .join('')
            .trim() || null;
    } finally {
        clearTimeout(timeout);
    }
}

export default function setupCeliaAIHandler(sock) {
    let promptPromise;
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const message of messages || []) {
            const groupId = message.key?.remoteJid;
            const messageId = message.key?.id;
            if (!groupId?.endsWith('@g.us') || !messageId || message.key.fromMe) continue;
            if (seenMessages.has(messageId)) continue;
            seenMessages.add(messageId);
            if (seenMessages.size > 5000) seenMessages.clear();

            const text = getMessageText(message.message);
            if (!text.trim()) continue;
            const botJid = sock.user?.id;
            if (!botJid || !isTriggered(message, text, botJid)) continue;

            const now = Date.now();
            if (now - (lastResponses.get(groupId) || 0) < GROUP_COOLDOWN_MS) continue;
            lastResponses.set(groupId, now);

            try {
                promptPromise ||= readFile(promptPath, 'utf8');
                const prompt = await promptPromise;
                const history = histories.get(groupId) || [];
                const speaker = message.pushName || message.key.participant?.split('@')[0] || 'Membre';
                const answer = await generateReply(prompt, history, speaker, text);
                if (!answer) continue;

                const trimmedAnswer = answer.slice(0, 1800);
                await sock.sendPresenceUpdate('composing', groupId);
                await sock.sendMessage(groupId, { text: trimmedAnswer }, { quoted: message });
                await sock.sendPresenceUpdate('paused', groupId);

                const nextHistory = [
                    ...history,
                    { role: 'user', parts: [{ text: `${speaker}: ${text}` }] },
                    { role: 'model', parts: [{ text: trimmedAnswer }] },
                ].slice(-MAX_HISTORY);
                histories.set(groupId, nextHistory);
            } catch (error) {
                await sock.sendPresenceUpdate('paused', groupId).catch(() => {});
                console.error('[Célia IA] Erreur de réponse:', error.message);
            }
        }
    });
}

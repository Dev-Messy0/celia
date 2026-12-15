import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { checkIsOwner, getGroupInfo, getUserPermissions } from './Utils/messageUtils.js';

const promptPath = fileURLToPath(new URL('./system/celia-prompt.txt', import.meta.url));
const histories = new Map();
const lastResponses = new Map();
const lastAuthorResponses = new Map();
const groupIdleTimers = new Map();
const recentGroupMessages = new Map();
const seenMessages = new Set();
const MAX_HISTORY = 8;
const GROUP_COOLDOWN_MS = 2500;
let stickerCache;

const stickerDesigns = [
    '<circle cx="256" cy="256" r="190" fill="#ffd447"/><ellipse cx="185" cy="220" rx="22" ry="32" fill="#34241b"/><ellipse cx="327" cy="220" rx="22" ry="32" fill="#34241b"/><path d="M160 290 Q256 410 352 290 Q340 390 256 390 Q172 390 160 290Z" fill="#54201f"/><path d="M202 333 Q256 356 310 333" fill="none" stroke="#fff" stroke-width="17" stroke-linecap="round"/>',
    '<circle cx="256" cy="256" r="190" fill="#ffd447"/><path d="M150 220 Q190 175 230 220 M282 220 Q322 175 362 220" fill="none" stroke="#34241b" stroke-width="19" stroke-linecap="round"/><path d="M172 300 Q256 390 340 300" fill="none" stroke="#54201f" stroke-width="24" stroke-linecap="round"/><path d="M125 255 C95 295 105 333 140 337 C171 337 174 302 125 255Z M387 255 C417 295 407 333 372 337 C341 337 338 302 387 255Z" fill="#52b9f5" stroke="#fff" stroke-width="8"/>',
    '<circle cx="256" cy="256" r="190" fill="#ffd447"/><path d="M155 220 Q190 190 225 220" fill="none" stroke="#34241b" stroke-width="18" stroke-linecap="round"/><circle cx="320" cy="216" r="17" fill="#34241b"/><path d="M185 300 Q256 370 327 300" fill="none" stroke="#54201f" stroke-width="23" stroke-linecap="round"/><path d="M256 422 C211 385 174 357 174 321 C174 286 220 272 256 315 C292 272 338 286 338 321 C338 357 301 385 256 422Z" fill="#f45c83" stroke="#fff" stroke-width="10"/>',
    '<circle cx="256" cy="256" r="190" fill="#ffd447"/><circle cx="185" cy="220" r="18" fill="#34241b"/><circle cx="327" cy="220" r="18" fill="#34241b"/><path d="M166 305 Q256 260 346 305 Q320 385 256 385 Q192 385 166 305Z" fill="#54201f"/><path d="M206 330 Q256 350 306 330" fill="none" stroke="#fff" stroke-width="16" stroke-linecap="round"/><path d="M124 250 C96 289 107 325 139 328 C167 328 171 294 124 250Z M388 250 C416 289 405 325 373 328 C345 328 341 294 388 250Z" fill="#52b9f5" stroke="#fff" stroke-width="8"/>',
];

function unwrapMessage(message = {}) {
    let current = message;
    for (let i = 0; i < 5; i++) {
        const wrapped = current.ephemeralMessage?.message
            || current.documentWithCaptionMessage?.message;
        if (!wrapped) break;
        current = wrapped;
    }
    return current;
}

function isViewOnce(message = {}) {
    let current = message;
    for (let i = 0; i < 5; i++) {
        if (current.viewOnceMessage || current.viewOnceMessageV2 || current.viewOnceMessageV2Extension) return true;
        const wrapped = current.ephemeralMessage?.message || current.documentWithCaptionMessage?.message;
        if (!wrapped) return false;
        current = wrapped;
    }
    return false;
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

function getContext(message) {
    const content = unwrapMessage(message.message);
    return content.extendedTextMessage?.contextInfo
        || content.imageMessage?.contextInfo
        || content.videoMessage?.contextInfo
        || content.audioMessage?.contextInfo
        || {};
}

function isTriggered(message, text, botJid) {
    const context = getContext(message);
    const bot = normalizeJid(botJid);
    const mentionsBot = (context.mentionedJid || []).some(jid => normalizeJid(jid) === bot);
    const repliedToBot = normalizeJid(context.participant || '') === bot;
    return mentionsBot || repliedToBot || /\bc[eé]lia\b/i.test(text);
}

async function generateReply(prompt, history, speaker, messageText, config) {
    const apiKey = config.GEMINI_API_KEY;
    if (!apiKey) {
        console.warn('[Célia IA] CELIA_GEMINI_API_KEY manquante.');
        return null;
    }

    const model = config.GEMINI_MODEL;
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

async function transcribeAudio(audio, mimeType, config) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
        const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-goog-api-key': config.GEMINI_API_KEY,
            },
            body: JSON.stringify({
                model: config.GEMINI_TRANSCRIBE_MODEL,
                input: [
                    { type: 'text', text: 'Transcris exactement les paroles de cet audio. Réponds uniquement avec la transcription, sans commentaire.' },
                    { type: 'audio', data: audio.toString('base64'), mime_type: mimeType },
                ],
            }),
            signal: controller.signal,
        });
        if (!response.ok) {
            console.error(`[Célia transcription] Gemini HTTP ${response.status}`);
            return '';
        }
        const result = await response.json();
        return (result.output_text || result.steps?.flatMap(step => step.content || [])
            .filter(item => item.type === 'text')
            .map(item => item.text || '')
            .join(' ') || '').trim();
    } finally {
        clearTimeout(timeout);
    }
}

async function describeImage(image, mimeType, caption, config) {
    const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent`,
        {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': config.GEMINI_API_KEY },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [
                    { text: `Décris cette image en français pour que Célia comprenne le contexte du groupe. Lis le texte visible si possible. Légende éventuelle : ${caption || '(aucune)'}` },
                    { inline_data: { mime_type: mimeType, data: image.toString('base64') } },
                ] }],
                generationConfig: { maxOutputTokens: 180, temperature: 0.3 },
            }),
        },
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

function requestedTargets(message, botJid) {
    const context = getContext(message);
    const sender = normalizeJid(message.key?.participant || '');
    const mentions = (context.mentionedJid || []).map(normalizeJid);
    const quoted = context.participant && normalizeJid(context.participant);
    return [...new Set([...mentions, ...(quoted ? [quoted] : [])])]
        .filter(jid => jid && jid !== sender && jid !== normalizeJid(botJid || ''));
}

async function handleAdminIntent(sock, message, text, botJid) {
    const action = adminIntent(text);
    if (!action) return false;
    const groupId = message.key.remoteJid;
    const sender = normalizeJid(message.key.participant || '');
    const groupInfo = await getGroupInfo(message, sock);
    const isOwner = checkIsOwner(sender, sender.split('@')[0], message, sock);
    const permissions = getUserPermissions(sender, isOwner, Boolean(groupInfo.isAdmin));
    if (!permissions.canUseAdminCommands) {
        await sock.sendMessage(groupId, {
            text: "t'es pas admin toi 😌 j'écoute que les admins pour ça",
            ...(sender ? { mentions: [sender] } : {}),
        }, { quoted: message });
        return true;
    }
    if (!groupInfo.isBotAdmin) {
        await sock.sendMessage(groupId, { text: 'Il faut me mettre administratrice pour que je puisse gérer le groupe.' }, { quoted: message });
        return true;
    }

    if (action === 'invite') {
        const code = await sock.groupInviteCode(groupId);
        await sock.sendMessage(groupId, { text: `Voici le lien du groupe : https://chat.whatsapp.com/${code}\nPartagez-le avec les personnes que vous souhaitez inviter.` }, { quoted: message });
        return true;
    }

    const targets = requestedTargets(message, botJid);
    if (!targets.length) {
        await sock.sendMessage(groupId, { text: 'Mentionne la personne ou réponds directement à son message pour que je sache qui tu désignes.' }, { quoted: message });
        return true;
    }
    const operation = action === 'promote' ? 'promote' : action === 'demote' ? 'demote' : 'remove';
    try {
        await sock.groupParticipantsUpdate(groupId, targets, operation);
        const labels = {
            promote: 'D’accord, je lui ai donné les droits administrateur.',
            demote: 'D’accord, je lui ai retiré les droits administrateur.',
            remove: 'D’accord, la personne a été exclue du groupe.',
        };
        await sock.sendMessage(groupId, { text: labels[operation], mentions: targets }, { quoted: message });
    } catch (error) {
        console.error(`[Célia groupe] Action ${operation} impossible:`, error.message);
        await sock.sendMessage(groupId, { text: 'Je n’ai pas pu faire ça. Vérifie que je suis administratrice du groupe.' }, { quoted: message });
    }
    return true;
}

async function generateVoice(text, config) {
    const apiKey = config.GEMINI_API_KEY;
    if (!apiKey) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
        const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-goog-api-key': apiKey,
            },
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
        });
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

async function makeSticker() {
    stickerCache ||= Promise.all(stickerDesigns.map((design, index) => {
        const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><defs><filter id="s" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur in="SourceAlpha" stdDeviation="5"/><feOffset dy="7"/><feComponentTransfer><feFuncA type="linear" slope=".25"/></feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs><g filter="url(#s)">${design}</g></svg>`);
        return sharp(svg).webp({ quality: 88 }).toBuffer();
    }));
    const stickers = await stickerCache;
    return stickers[Math.floor(Math.random() * stickers.length)];
}

export default function setupCeliaAIHandler(sock, config) {
    let promptPromise;
    const scheduleQuietCheck = groupId => {
        clearTimeout(groupIdleTimers.get(groupId));
        const timer = setTimeout(async () => {
            if (Math.random() >= (config.QUIET_GROUP_REPLY_CHANCE ?? 0.25)) return;
            if (Date.now() - (lastResponses.get(groupId) || 0) < (config.RANDOM_GROUP_REPLY_COOLDOWN_MS ?? 90000)) return;
            try {
                promptPromise ||= readFile(promptPath, 'utf8');
                const prompt = await promptPromise;
                const history = histories.get(groupId) || [];
                const recent = recentGroupMessages.get(groupId) || [];
                if (!history.length && !recent.length) return;
                const answer = await generateReply(prompt, history, 'Le groupe',
                    `Le groupe est calme depuis un moment. Voici les derniers messages :\n${recent.slice(-8).join('\n')}\nSi cela semble naturel, lance une petite relance liée à la conversation, en un message court. Sinon réponds exactement [SKIP].`, config);
                if (!answer || /^\[SKIP\]$/i.test(answer.trim())) return;
                await sock.sendMessage(groupId, { text: answer.slice(0, 700) });
                lastResponses.set(groupId, Date.now());
            } catch (error) {
                console.error('[Célia] Relance du groupe impossible:', error.message);
            }
        }, config.QUIET_GROUP_REPLY_DELAY_MS ?? 30 * 60 * 1000);
        timer.unref?.();
        groupIdleTimers.set(groupId, timer);
    };

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const message of messages || []) {
            const groupId = message.key?.remoteJid;
            const messageId = message.key?.id;
            if (!groupId?.endsWith('@g.us') || !messageId || message.key.fromMe) continue;
            if (seenMessages.has(messageId)) continue;
            seenMessages.add(messageId);
            if (seenMessages.size > 5000) seenMessages.clear();

            if (isViewOnce(message.message)) continue;
            if (config.AUTO_READ_GROUP_MESSAGES !== false && typeof sock.readMessages === 'function') {
                sock.readMessages([message.key]).catch(error => console.error('[Célia] Lecture auto impossible:', error.message));
            }
            let text = getMessageText(message.message).trim();
            if (!text) {
                const audioMessage = unwrapMessage(message.message).audioMessage;
                if (audioMessage && config.GEMINI_API_KEY) {
                    const fileLength = Number(audioMessage.fileLength || 0);
                    if (fileLength > 15 * 1024 * 1024) continue;
                    try {
                        const audio = await downloadMediaMessage(message, 'buffer', {}, {
                            logger: console,
                            reuploadRequest: sock.updateMediaMessage,
                        });
                        const mimeType = String(audioMessage.mimetype || 'audio/ogg').split(';')[0].trim();
                        text = await transcribeAudio(audio, mimeType, config);
                    } catch (error) {
                        console.error('[Célia transcription] Erreur de lecture audio:', error.message);
                        continue;
                    }
                }
            }
            const imageMessage = unwrapMessage(message.message).imageMessage;
            const botJid = sock.user?.id;
            if (!botJid) continue;

            const triggered = isTriggered(message, text, botJid);
            const senderJid = normalizeJid(message.key.participant || '');
            const randomChance = config.RANDOM_GROUP_REPLY_CHANCE ?? 0.035;
            const authorCooldown = config.RANDOM_GROUP_REPLY_COOLDOWN_MS ?? 90000;
            if (imageMessage && config.GEMINI_API_KEY) {
                try {
                    const image = await downloadMediaMessage(message, 'buffer', {}, {
                        logger: console,
                        reuploadRequest: sock.updateMediaMessage,
                    });
                    const mimeType = String(imageMessage.mimetype || 'image/jpeg').split(';')[0].trim();
                    const description = await describeImage(image, mimeType, imageMessage.caption || text, config);
                    if (description) text = `${text ? `Légende du message : ${text}\n` : ''}Description de l’image : ${description}`;
                } catch (error) {
                    console.error('[Célia vision] Erreur de lecture image:', error.message);
                }
            }
            if (!text) text = 'Un membre a partagé une image dans le groupe.';
            const speaker = message.pushName || message.key.participant?.split('@')[0] || 'Membre';
            const recent = recentGroupMessages.get(groupId) || [];
            recent.push(`${speaker}: ${text}`);
            recentGroupMessages.set(groupId, recent.slice(-12));
            scheduleQuietCheck(groupId);

            const randomEligible = senderJid
                && Date.now() - (lastAuthorResponses.get(senderJid) || 0) >= authorCooldown
                && Math.random() < randomChance;
            if (!triggered && !randomEligible) continue;

            if (triggered) {
                try {
                    if (await handleAdminIntent(sock, message, text, botJid)) continue;
                } catch (error) {
                    console.error('[Célia groupe] Vérification de commande impossible:', error.message);
                    await sock.sendMessage(groupId, { text: 'Je n’ai pas pu vérifier les droits ou faire cette action.' }, { quoted: message });
                    continue;
                }
            }

            const now = Date.now();
            const responseCooldown = triggered ? GROUP_COOLDOWN_MS : (config.RANDOM_GROUP_REPLY_COOLDOWN_MS ?? 90000);
            if (now - (lastResponses.get(groupId) || 0) < responseCooldown) continue;
            lastResponses.set(groupId, now);
            if (senderJid) lastAuthorResponses.set(senderJid, now);

            try {
                promptPromise ||= readFile(promptPath, 'utf8');
                const prompt = await promptPromise;
                const history = histories.get(groupId) || [];
                const messageForModel = triggered
                    ? text
                    : `${text}\n\nTu n’es pas obligée de répondre à ce message. Réponds seulement si une intervention courte et naturelle convient; sinon réponds exactement [SKIP].`;
                const answer = await generateReply(prompt, history, speaker, messageForModel, config);
                if (!answer || (!triggered && /^\[SKIP\]$/i.test(answer.trim()))) continue;

                const trimmedAnswer = answer.slice(0, 1800);
                await sock.sendPresenceUpdate('composing', groupId);
                const sendAsAudio = trimmedAnswer.length >= 18 && Math.random() < config.AUDIO_REPLY_CHANCE;
                const audio = sendAsAudio ? await generateVoice(trimmedAnswer, config) : null;
                if (audio) {
                    const opusAudio = await toOpusVoiceNote(audio);
                    await sock.sendPresenceUpdate('recording', groupId);
                    await sock.sendMessage(groupId, opusAudio
                        ? { audio: opusAudio, mimetype: 'audio/ogg; codecs=opus', ptt: true }
                        : { audio, mimetype: 'audio/wav', ptt: false }, { quoted: message });
                } else {
                    await sock.sendMessage(groupId, { text: trimmedAnswer }, { quoted: message });
                }

                if (Math.random() < config.STICKER_REPLY_CHANCE) {
                    await sock.sendMessage(groupId, { sticker: await makeSticker() }, { quoted: message });
                }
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

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { downloadMediaMessage } from '@whiskeysockets/baileys';

const promptPath = fileURLToPath(new URL('./system/celia-prompt.txt', import.meta.url));
const histories = new Map();
const lastResponses = new Map();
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
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const message of messages || []) {
            const groupId = message.key?.remoteJid;
            const messageId = message.key?.id;
            if (!groupId?.endsWith('@g.us') || !messageId || message.key.fromMe) continue;
            if (seenMessages.has(messageId)) continue;
            seenMessages.add(messageId);
            if (seenMessages.size > 5000) seenMessages.clear();

            let text = getMessageText(message.message).trim();
            if (!text) {
                const audioMessage = unwrapMessage(message.message).audioMessage;
                if (!audioMessage || !config.GEMINI_API_KEY) continue;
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
            if (!text) continue;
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
                const answer = await generateReply(prompt, history, speaker, text, config);
                if (!answer) continue;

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

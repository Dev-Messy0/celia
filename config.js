const prefixes = [".", "!", "/", "$", "#", "?"];

const config = {
  PREFIXES: prefixes,
  PREFIX: ".",
  DEFAULT_PREFIX: ".",
  BOT_NAME: "Célia",
  OWNER_NUMBER: "",
  OWNERS: [],
  WA_CHANELL: "",
  HOST: "127.0.0.1",
  PORT: 3777,
  GEMINI_API_KEY: "AIzaSyCUT_16OIwK7_i1HB1qm9pyZfgqKg5QXhU",
  GEMINI_MODEL: "gemini-2.5-flash",
  GEMINI_TRANSCRIBE_MODEL: "gemini-3.8-flash",
  GEMINI_TTS_MODEL: "gemini-3.8-flash-tts",
  GEMINI_TTS_VOICE: "Leda",
  AUDIO_REPLY_CHANCE: 0.32,
  STICKER_REPLY_CHANCE: 0.72,
  getPrefixAndCommand(text) {
    if (!text || typeof text !== "string") return null;
    for (const prefix of this.PREFIXES) {
      if (!text.startsWith(prefix)) continue;
      const args = text.slice(prefix.length).trim().split(/ +/);
      const command = args.shift()?.toLowerCase() || "";
      return { prefix, command, args };
    }
    return null;
  },
  hasValidPrefix(text) {
    return typeof text === "string" && this.PREFIXES.some(prefix => text.startsWith(prefix));
  },
  getCommandFromText(text) {
    const result = this.getPrefixAndCommand(text);
    if (result) return result;
    if (text && text.trim() && !text.startsWith(" ")) {
      const args = text.trim().split(/ +/);
      const command = args.shift()?.toLowerCase() || "";
      return { prefix: this.DEFAULT_PREFIX, command, args };
    }
    return null;
  }
};

export default config;


const prefixes = [".", "!", "/", "$", "#", "?"];

const config = {
  PREFIXES: prefixes,
  PREFIX: ".",
  DEFAULT_PREFIX: ".",
  BOT_NAME: "Célia",
  OWNER_NUMBER: String(process.env.CELIA_OWNER_NUMBER || "").replace(/\D/g, ""),
  OWNERS: String(process.env.CELIA_OWNER_NUMBER || "")
    .replace(/\D/g, "")
    .split(",")
    .filter(Boolean)
    .map(number => `${number}@s.whatsapp.net`),
  WA_CHANELL: "",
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


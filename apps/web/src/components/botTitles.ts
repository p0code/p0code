export const BOT_AVATARS = ["🤖", "🦊", "🦉", "🐙"];
export const botTitlePrefix = (avatar: string) => `${avatar} Bot · `;

// Keep bots created before profile registration discoverable until saved or renamed.
const legacyPrefixes = BOT_AVATARS.map(botTitlePrefix);
export const legacyBotPrefix = (title: string) =>
  legacyPrefixes.find((marker) => title.startsWith(marker));

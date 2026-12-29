export const BOT_AVATARS = ["🤖", "🦊", "🦉", "🐙"];
export const botTitlePrefix = (avatar: string) => `${avatar} Bot · `;

// Earlier clients identify bots by this prefix, including after a rename.
const legacyPrefixes = BOT_AVATARS.map(botTitlePrefix);
export const legacyBotPrefix = (title: string) =>
  legacyPrefixes.find((marker) => title.startsWith(marker));

export function botIdentity(title: string) {
  const prefix = legacyBotPrefix(title);
  return {
    avatar: prefix?.split(" ")[0] ?? "🤖",
    name: prefix ? title.slice(prefix.length).trim() || title : title,
  };
}

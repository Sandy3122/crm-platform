// The common emoji of the composer's picker (M15-IX-7), in the lazy chunk of the picker only. They are the system's own
// characters: no image, font or other file is fetched for them (no third-party request). Only emoji up to Unicode 12 are
// listed, so every supported system draws them; no skin-tone or joined sequences.
//
// Each line is "<emoji> <search words>". The search words are English keywords for the search box and are never shown or
// read out: a screen reader names each emoji from the character itself, in the person's own language.

export type EmojiGroup = 'smileys' | 'gestures' | 'symbols' | 'objects' | 'nature';

const RAW: Record<EmojiGroup, string> = {
  smileys:
    '😀 grinning smile happy|😃 smiley happy|😄 smile happy|😁 grin beaming|😆 laughing|😅 sweat smile relief|😂 joy tears laughing|🤣 rolling laughing|😊 blush smiling|😇 halo innocent|🙂 slightly smiling|🙃 upside down|😉 wink|😌 relieved|😍 heart eyes love|🥰 hearts love|😘 kiss|😋 yum tasty|😛 tongue|😜 wink tongue|🤪 zany crazy|🤗 hug|🤩 star struck wow|🤔 thinking|🤨 raised eyebrow|😐 neutral|😑 expressionless|😶 no mouth speechless|🙄 eye roll|😏 smirk|😬 grimace|😮 open mouth surprised|😲 astonished shocked|😳 flushed|🥺 pleading|😢 crying tear sad|😭 sobbing sad|😤 huff|😠 angry|😡 pouting rage|🤯 mind blown|😱 scream fear|😨 fearful|😰 anxious|😞 disappointed|😔 pensive|😟 worried|🙁 frowning|😕 confused|😴 sleeping|🥱 yawning tired|😷 mask sick|🤒 thermometer ill|🤕 bandage hurt|🤧 sneezing|😎 sunglasses cool|🤓 nerd|🥳 party celebrate',
  gestures:
    '👍 thumbs up yes like ok|👎 thumbs down no|👌 ok hand|✌️ victory peace|🤞 fingers crossed luck|🤝 handshake deal|👏 clap applause|🙌 raised hands hooray|👐 open hands|🙏 folded hands please thanks|👋 wave hello bye|✋ raised hand stop|👉 point right|👈 point left|👆 point up|👇 point down|☝️ index up one|💪 strong biceps|✍️ writing|🤙 call me|👀 eyes look',
  symbols:
    '❤️ red heart love|🧡 orange heart|💛 yellow heart|💚 green heart|💙 blue heart|💜 purple heart|🖤 black heart|🤍 white heart|💔 broken heart|💕 two hearts|💯 hundred|✅ check done yes|✔️ check mark|❌ cross no wrong|❗ exclamation important|❓ question|⚠️ warning|🔥 fire hot|⭐ star|🌟 glowing star|✨ sparkles|💥 boom|💤 sleep zzz|🆕 new|🆓 free|🔔 bell notification|📌 pin|➡️ right arrow|⬅️ left arrow|⬆️ up arrow|⬇️ down arrow|🔄 repeat refresh',
  objects:
    '🎉 party popper celebrate|🎊 confetti|🎁 gift present|🎂 birthday cake|🎈 balloon|🏆 trophy win|🥇 gold medal first|📅 calendar date|⏰ alarm clock|⌛ hourglass time|📞 telephone call|📱 mobile phone|💻 laptop computer|📧 email|✉️ envelope letter|📝 memo note|📄 document page|📎 paperclip attachment|📍 location pin place|🏠 house home|🏢 office building|🏥 hospital|🦷 tooth dental|💊 pill medicine|🩺 stethoscope doctor|💉 syringe injection|🚗 car|🚕 taxi|💰 money bag|💳 card payment|🧾 receipt|🛒 shopping cart|📦 package delivery|🔑 key|🔒 lock|💡 light bulb idea',
  nature:
    '☀️ sun sunny|🌙 moon night|⛅ cloud sun|🌧️ rain|🌈 rainbow|🌸 blossom flower|🌹 rose flower|🌻 sunflower|🌿 herb leaf|🍀 clover luck|🐶 dog|🐱 cat|☕ coffee|🍵 tea|🍰 cake|🍕 pizza|🍔 burger|🍎 apple|🍫 chocolate|🥤 drink cup',
};

export interface Emoji {
  char: string;
  words: string;
}

export const GROUPS: readonly EmojiGroup[] = ['smileys', 'gestures', 'symbols', 'objects', 'nature'];

export const EMOJI: Record<EmojiGroup, Emoji[]> = Object.fromEntries(
  GROUPS.map((group) => [
    group,
    RAW[group].split('|').map((line) => {
      const space = line.indexOf(' ');
      return { char: line.slice(0, space), words: line.slice(space + 1) };
    }),
  ]),
) as Record<EmojiGroup, Emoji[]>;

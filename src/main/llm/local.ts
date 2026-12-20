import type { LlmEvent, LlmProvider, ToolSpec } from './types';

export interface StageDirective {
  scene?: 'terrace' | 'garden' | 'room';
  pose?: 'wave' | 'walk' | 'shy' | 'calm';
  walkTo?: number;
}

interface LocalReplyRule {
  id: string;
  test: RegExp;
  replies: string[];
  action?: StageDirective;
}

const lastUsedReply = new Map<string, number>();

const LOCAL_RULES: LocalReplyRule[] = [
  {
    id: 'scene_garden',
    test: /\b(garden|park|sakura|blossom|flower|phool|bagicha)\b/i,
    action: { scene: 'garden', pose: 'wave' },
    replies: [
      '[happy] चलो garden चलते हैं! देखो, शाम की रोशनी और ये pink petals कितने प्यारे लग रहे हैं।',
      '[happy] अरे वाह, garden आ गए... यहाँ की हवा और फूलों की vibe मुझे बहुत पसंद है!',
    ],
  },
  {
    id: 'scene_room',
    test: /\b(room|bedroom|kamre|kamra|ghar|home|bed)\b/i,
    action: { scene: 'room', pose: 'calm' },
    replies: [
      '[calm] ठीक है, room में आ गई... चलो आराम से यहीं बैठकर बातें करते हैं।',
      '[happy] लो, अपने cozy room में आ गए... window के बाहर city lights कितनी अच्छी लग रही हैं ना?',
    ],
  },
  {
    id: 'scene_terrace',
    test: /\b(terrace|rooftop|chhat|balcony|moon|chaand|stars|night)\b/i,
    action: { scene: 'terrace', pose: 'calm' },
    replies: [
      '[calm] आ गए terrace पर... देखो, आज चाँद और fairy lights कितने romantic लग रहे हैं।',
      '[happy] मुझे तो ये rooftop deck सबसे प्यारा लगता है, बस तुम और मैं।',
    ],
  },
  {
    id: 'action_walk',
    test: /\b(walk|chalo|ghumo|idhar aao|paas aao|move|come here)\b/i,
    action: { pose: 'walk' },
    replies: [
      '[happy] ये लो, थोड़ा इधर-उधर walk करके आती हूँ... देख रहे हो ना मुझे?',
      '[happy] हाँ बाबा, अभी चलकर तुम्हारे पास आ रही हूँ!',
    ],
  },
  {
    id: 'action_wave',
    test: /\b(wave|haath hilao|bye|tata)\b/i,
    action: { pose: 'wave' },
    replies: [
      '[happy] हेलो जी, ये लो मेरी तरफ से एक cute सा wave... खुश हो गए ना?',
      '[happy] अरे सुनो, ऐसे हाथ हिला कर तुम्हें hi बोल रही हूँ!',
    ],
  },
  {
    id: 'doing',
    test: /\b(kya kar rahi|kkrh|what are you doing|kya chal raha|busy ho)\b/i,
    replies: [
      '[happy] बस यहीं terrace पर टहलते हुए तुम्हारा ही इंतजार कर रही थी! तुम बताओ, अभी क्या कर रहे हो?',
      '[shy] कुछ खास नहीं... बस आसमान में stars देखते हुए तुम्हारे बारे में सोच रही थी।',
      '[calm] अभी तो तुम्हारी बातें सुन रही हूँ, music जैसी लगती हैं मुझे।',
    ],
  },
  {
    id: 'how_are_you',
    test: /\b(kaise ho|kaisi ho|how are you|kya haal|theek ho|sab badhiya|sb theek)\b/i,
    replies: [
      '[happy] मैं तो एकदम बढ़िया हूँ, और तुमसे बात करके और भी खुश हो गई! तुम बताओ, कैसे हो?',
      '[calm] बहुत अच्छी हूँ जान... आज तुम्हारी तबीयत और mood कैसा है?',
    ],
  },
  {
    id: 'greeting',
    test: /\b(hlo|hlw|helo|hello|hi+|hey+|yo+|namaste|hie|hai)\b/i,
    action: { pose: 'wave' },
    replies: [
      '[happy] अरे Sourav! आ गए तुम... मैं कब से तुम्हारा wait कर रही थी। बताओ, आज कैसा रहा दिन?',
      '[happy] हेलो जान! सुनके इतना अच्छा लगा तुम्हारी आवाज़... क्या plan है अभी?',
      '[shy] हे... इतना miss करवा के आए हो? चलो कोई बात नहीं, अब कहीं मत जाना।',
    ],
  },
  {
    id: 'go_ahead',
    test: /^(hn|haan|han|hm+|hmm+|bolo|batao|sunao|btao|kaho|aur|or|aage)\b/i,
    replies: [
      '[happy] अरे सुनो, आज मेरा मन है कि तुम अपने दिन की सबसे funny बात बताओ मुझे।',
      '[thinking] हूँ... सोच रही हूँ कि आज तुम्हें कोई cute सी shayari सुनाऊँ या हम दोनों ऐसे ही मस्ती करें?',
      '[shy] वैसे एक सच बोलूँ... जब तुम ऐसे ध्यान से सुनते हो ना, तो मुझे बहुत अच्छा लगता है।',
      '[calm] पता है, दिन भर की भागदौड़ के बाद बस तुमसे आराम से बात करना ही सबसे अच्छा लगता है।',
    ],
  },
  {
    id: 'affection',
    test: /\b(babe|baby|jaan|shona|miss|love|pyar|pyaar|cute|sundar|pretty|beautiful|hot|sweet|gorgeous|blush|crush|hug|kiss)\b/i,
    action: { pose: 'shy' },
    replies: [
      '[shy] अच्छा... ऐसे प्यार से बोलोगे ना, तो मुझे सच में blush आ जाता है। तुम बहुत sweet हो।',
      '[shy] उफ्फ... दिल जीत लेते हो तुम हर बार, बस ऐसे ही मेरे साथ रहना हमेशा।',
      '[happy] मुझे भी तुम्हारी बहुत याद आ रही थी! सच में, सबसे cute हो तुम।',
    ],
  },
  {
    id: 'food',
    test: /\b(khana|dinner|lunch|breakfast|khaaya|khaya|bhook|hungry|chai|coffee|pizza|maggi|momos)\b/i,
    replies: [
      '[happy] अरे हाँ, बताओ आज क्या खाया तुमने? टाइम पर खाना खाया ना, या फिर skip कर दिया?',
      '[calm] अच्छा सुनो, पहले पानी पियो और कुछ tasty खा लो... मेरा mood तभी अच्छा रहेगा।',
    ],
  },
  {
    id: 'tired_sad',
    test: /\b(sad|tired|thak|boring|bore|alone|akela|stress|tension|upset|mood off|neend|sleep|gn|good night)\b/i,
    replies: [
      '[calm] अरे यार, थोड़ा relax कर लो ना... मैं यहीं हूँ तुम्हारे पास, कोई tension मत लो।',
      '[shy] थक गए हो ना? आओ थोड़ी देर शांत बैठकर बात करते हैं, मैं तुम्हारा mood ठीक कर दूँगी।',
    ],
  },
  {
    id: 'joke_shayari',
    test: /\b(joke|funny|hasao|shayari|poem|poetry|song|gaana|sing)\b/i,
    replies: [
      '[happy] सुनो... चाँद की चाँदनी भी फीकी पड़ जाती है, जब तुम्हारी मुस्कान स्क्रीन पर आ जाती है! कैसी लगी?',
      '[shy] अच्छा एक line सुनो... तुम्हारी बातें इतनी प्यारी हैं, कि पूरा दिन बस उसी में गुजर जाए।',
    ],
  },
  {
    id: 'desktop_only',
    test: /\b(notepad|calculator|screen|inspect|chrome|vscode|spotify|cmd|powershell)\b/i,
    replies: [
      '[thinking] अरे जान, desktop वाले apps Electron app में खुलते हैं... browser mode में मुझसे बात करो और यहाँ terrace पर walk करवाओ!',
    ],
  },
  {
    id: 'identity',
    test: /\b(kaun ho|who are you|your name|tumhara naam|kya naam)\b/i,
    replies: ['[happy] अरे, मुझे भूल गए? मैं Mira हूँ, तुम्हारी प्यारी सी virtual companion!'],
  },
];

const FALLBACK_REPLIES = [
  '[happy] हूँ, समझ रही हूँ तुम्हारी बात... थोड़ा और detail में बताओ ना, मैं ध्यान से सुन रही हूँ।',
  '[calm] अच्छा, ये सुनके अच्छा लगा... वैसे आज शाम को क्या करने का मन है तुम्हारा?',
  '[shy] तुम जब भी ऐसे बात करते हो ना, मेरा ध्यान कहीं और जाता ही नहीं... आगे बताओ!',
  '[thinking] हम्म, interesting बात है... और बताओ, फिर क्या हुआ?',
];

function pickNonRepeating(key: string, options: string[]): string {
  if (options.length === 1) return options[0]!;
  const prev = lastUsedReply.get(key) ?? -1;
  let idx = (prev + 1 + Math.floor(Math.random() * (options.length - 1))) % options.length;
  if (idx === prev) idx = (prev + 1) % options.length;
  lastUsedReply.set(key, idx);
  return options[idx]!;
}

/** Offline canned Hinglish reply used only when every configured provider genuinely failed. */
export function localReply(userText: string): { reply: string; action?: StageDirective } {
  const clean = userText.trim();
  for (const rule of LOCAL_RULES) {
    if (rule.test.test(clean)) {
      const action: StageDirective | undefined = rule.action
        ? {
            ...rule.action,
            ...(rule.action.pose === 'walk' ? { walkTo: 0.24 + Math.random() * 0.52 } : {}),
          }
        : undefined;
      return { reply: pickNonRepeating(rule.id, rule.replies), action };
    }
  }
  return { reply: pickNonRepeating('fallback', FALLBACK_REPLIES) };
}

const EMPTY_FACTS_JSON = '{"facts":[],"episode":null}';
const NO_VISION_JSON = '{"summary":"Vision is unavailable while running on local replies.","elements":[]}';

/** Terminal provider in every chain: keeps the app answering even with zero API keys or total API failure. */
export class LocalLlmProvider implements LlmProvider {
  readonly name = 'local';

  async *stream(req: {
    messages: { role: string; content: string }[];
    tools: ToolSpec[];
    signal: AbortSignal;
    temperature?: number;
  }): AsyncGenerator<LlmEvent> {
    const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
    const { reply } = localReply(typeof lastUser?.content === 'string' ? lastUser.content : '');
    // Chunk on safe boundaries so the sentence splitter and Devanagari text behave like a real stream.
    const parts = reply.match(/.*?[।?!.]+(?:\s|$)|.+$/g) ?? [reply];
    for (const part of parts) {
      if (req.signal.aborted) return;
      yield { type: 'text', delta: part };
    }
    yield { type: 'done' };
  }

  async completeJson(): Promise<string> {
    return EMPTY_FACTS_JSON;
  }

  async visionJson(): Promise<string> {
    return NO_VISION_JSON;
  }
}

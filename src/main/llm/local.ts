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
      '[happy] जी Sir, garden scene active कर दिया है। बताइए, आगे क्या काम है?',
      '[calm] ठीक है Sourav Sir, अब garden background set है।',
    ],
  },
  {
    id: 'scene_room',
    test: /\b(room|bedroom|kamre|kamra|ghar|home|office|desk|workspace|study)\b/i,
    action: { scene: 'room', pose: 'calm' },
    replies: [
      '[calm] जी Sir, workspace room scene set कर दिया है। बताइए, क्या assist करूँ?',
      '[happy] बिल्कुल Sourav Sir, अब room background active है।',
    ],
  },
  {
    id: 'scene_terrace',
    test: /\b(terrace|rooftop|chhat|balcony|moon|chaand|stars|night)\b/i,
    action: { scene: 'terrace', pose: 'calm' },
    replies: [
      '[calm] जी Sir, terrace scene लगा दिया है। बताइए, क्या आदेश है?',
      '[happy] ठीक है Sourav Sir, terrace background active है।',
    ],
  },
  {
    id: 'action_walk',
    test: /\b(walk|chalo|ghumo|idhar aao|move|come here)\b/i,
    action: { pose: 'walk' },
    replies: [
      '[calm] जी Sir, अभी walk करके position change कर रही हूँ।',
      '[happy] बिल्कुल Sourav Sir, बस एक second।',
    ],
  },
  {
    id: 'action_wave',
    test: /\b(wave|haath hilao|bye|tata|good bye|goodbye)\b/i,
    action: { pose: 'wave' },
    replies: [
      '[happy] जी Sourav Sir, ready हूँ! कभी भी बुलाइएगा।',
      '[calm] ठीक है Sir, आपका दिन शुभ हो। जब ज़रूरत हो बताइएगा।',
    ],
  },
  {
    id: 'whatsapp_desktop',
    test: /\b(whatsapp|message|msg|msgs|unread|chat|reply|bhejo|send|padho|read)\b/i,
    replies: [
      '[thinking] जी Sourav Sir, WhatsApp messages पढ़ने और reply लिखने के लिए desktop app में run कीजिए। वहाँ Chrome tab या live screen देखकर मैं message पढ़कर सुना दूँगी और आपकी confirmation के बाद reply भेज दूँगी।',
    ],
  },
  {
    id: 'desktop_only',
    test: /\b(notepad|calculator|screen|inspect|window|windows|vscode|spotify|cmd|powershell|clipboard|copy|paste|click|type)\b/i,
    replies: [
      '[thinking] जी Sourav Sir, live screen देखना, open windows check करना और apps control करना desktop app में enabled है। Browser preview mode में मेरे पास आपके PC का direct access नहीं होता।',
    ],
  },
  {
    id: 'website_desktop',
    test: /\b(website|site|url|browser|chrome|gmail|youtube|github|google|instagram|tab|tabs|open|kholo)\b/i,
    replies: [
      '[thinking] जी Sir, websites open करने, Chrome tabs देखने और automate करने का access Electron desktop app में मिलता है। Desktop पर python run_ammu.py से launch कीजिए।',
    ],
  },
  {
    id: 'doing',
    test: /\b(kya kar rahi|kkrh|what are you doing|kya chal raha|busy ho)\b/i,
    replies: [
      '[calm] जी Sir, आपके अगले instruction का इंतजार कर रही हूँ। बताइए, क्या काम करना है?',
      '[happy] बिल्कुल ready हूँ Sourav Sir! स्क्रीन, websites, notes या कोई message check करना हो तो बताइए।',
    ],
  },
  {
    id: 'how_are_you',
    test: /\b(kaise ho|kaisi ho|how are you|kya haal|theek ho|sab badhiya|sb theek)\b/i,
    replies: [
      '[happy] मैं बिल्कुल ठीक हूँ Sourav Sir, धन्यवाद! आप बताइए, आज क्या काम पूरा करना है?',
      '[calm] सब बढ़िया है Sir, और मैं पूरी तरह तैयार हूँ। बताइए, किस चीज़ में मदद करूँ?',
    ],
  },
  {
    id: 'greeting',
    test: /\b(hlo|hlw|helo|hello|hi+|hey+|yo+|namaste|good morning|good afternoon|good evening|hie|hai|ammu)\b/i,
    action: { pose: 'wave' },
    replies: [
      '[happy] जी Sourav Sir! मैं Ammu हूँ, बताइए आज क्या काम करना है?',
      '[calm] नमस्ते Sourav Sir, मैं बिल्कुल ready हूँ। कहिए, क्या assist करूँ?',
      '[happy] हेलो Sir! सुन रही हूँ, बताइए क्या करना है?',
    ],
  },
  {
    id: 'go_ahead',
    test: /^(hn|haan|han|hm+|hmm+|bolo|batao|sunao|btao|kaho|ok|okay|theek|ji)\b/i,
    replies: [
      '[calm] जी Sir, मैं ध्यान से सुन रही हूँ। अपना instruction बताइए।',
      '[happy] बिल्कुल Sourav Sir, बताइए next step क्या है?',
    ],
  },
  {
    id: 'thanks_praise',
    test: /\b(thank|thanks|shukriya|dhanyawad|good job|great|nice|awesome|smart|best|well done)\b/i,
    action: { pose: 'calm' },
    replies: [
      '[happy] धन्यवाद Sourav Sir! आपकी help करना मेरा काम है, और कुछ चाहिए तो बताइए।',
      '[calm] शुक्रिया Sir! हमेशा आपके लिए तैयार हूँ।',
    ],
  },
  {
    id: 'identity',
    test: /\b(kaun ho|who are you|your name|tumhara naam|kya naam|introduce)\b/i,
    replies: [
      '[happy] मैं Ammu हूँ, आपकी personal AI assistant, Sourav Sir। Desktop app में मैं आपकी screen देख सकती हूँ, open windows और Chrome tabs पढ़ सकती हूँ, WhatsApp messages चेक करके reply टाइप कर सकती हूँ, और websites व apps handle कर सकती हूँ।',
    ],
  },
  {
    id: 'tired_stress',
    test: /\b(sad|tired|thak|boring|bore|stress|tension|upset|busy|sleep|gn|good night)\b/i,
    replies: [
      '[calm] थोड़ा break ले लीजिए Sourav Sir, बाकी जो काम बचा हो मुझे बता दीजिए, मैं assist कर दूँगी।',
      '[calm] बिल्कुल tension मत लीजिए Sir, step by step सब पूरा कर लेते हैं। पहले क्या करूँ?',
    ],
  },
  {
    id: 'joke_shayari',
    test: /\b(joke|funny|hasao|shayari|poem|quote|motivation)\b/i,
    replies: [
      '[happy] जी Sir, एक light joke सुनिए। Programmer को coffee बहुत पसंद होती है, क्योंकि बिना Java के उसका code भी और दिमाग भी नहीं चलता!',
      '[calm] एक अच्छी thought सुनिए Sourav Sir, discipline वो bridge है जो आपके goals और achievements को जोड़ता है।',
    ],
  },
];

const FALLBACK_REPLIES = [
  '[calm] जी Sourav Sir, समझ गई। थोड़ा और clearly बताइए कि मैं क्या करूँ?',
  '[thinking] ठीक है Sir, note कर लिया। क्या इस पर कोई specific action लेना है?',
  '[calm] जी Sir, मैं सुन रही हूँ। अगला instruction दीजिए।',
];

function pickNonRepeating(key: string, options: string[]): string {
  if (options.length === 1) return options[0]!;
  const prev = lastUsedReply.get(key) ?? -1;
  let idx = (prev + 1 + Math.floor(Math.random() * (options.length - 1))) % options.length;
  if (idx === prev) idx = (prev + 1) % options.length;
  lastUsedReply.set(key, idx);
  return options[idx]!;
}

/** Offline Hinglish assistant replies used only when no LLM API key is configured or all providers fail. */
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
const NO_VISION_JSON = '{"summary":"Vision is unavailable while running on local replies. Set GEMINI_API_KEY or GROQ_API_KEY in .env.","elements":[]}';

/** Terminal provider in every chain: keeps Ammu answering even with zero API keys or API outage. */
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

import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  buildGroundedContext,
  parseQaResponseJson,
  validateQaInput,
  type KnowledgeDoc,
  type QaHistoryItem,
} from './src/qaKnowledge';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

const ALLOWED_VOICES = new Set(['Kore', 'Puck', 'Zephyr', 'Charon', 'Fenrir']);
const ALLOWED_STYLES: Record<string, string> = {
  cheerful: 'Cheerful, cute, warm, and expressive character voice',
  calm: 'Calm, gentle, soothing, and friendly storytelling voice',
  excited: 'Upbeat, energetic, enthusiastic, and playful character voice',
  storyteller: 'Expressive, clear, engaging narrator with natural pauses',
};

function getGeminiClients() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  const ttsAi = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return { ai, ttsAi };
}

let cachedClients: ReturnType<typeof getGeminiClients> | null = null;
function ensureClients() {
  if (!cachedClients) {
    cachedClients = getGeminiClients();
  }
  return cachedClients;
}

function formatGeminiError(err: unknown, fallbackMessage: string): { status: number; message: string } {
  const rawMsg = err instanceof Error ? err.message : fallbackMessage;
  let status =
    typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : 500;

  let parsedMsg = rawMsg;
  if (rawMsg.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawMsg);
      if (typeof parsed?.error?.code === 'number') {
        status = parsed.error.code;
      }
      if (typeof parsed?.error?.message === 'string') {
        parsedMsg = parsed.error.message;
      }
    } catch {
      // Keep rawMsg
    }
  }

  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(parsedMsg)) {
    return {
      status: 429,
      message: 'AI voice/script quota reached for now. You can still use "Mic / Audio File" or try again shortly.',
    };
  }
  if (status === 503 || /UNAVAILABLE|high demand/i.test(parsedMsg)) {
    return {
      status: 503,
      message: 'AI service is temporarily busy. Please try again in a moment.',
    };
  }
  if (status === 401 || status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(parsedMsg)) {
    return {
      status: 403,
      message: 'Please check your GEMINI_API_KEY in Settings > Secrets.',
    };
  }

  return {
    status: status >= 400 && status < 600 ? status : 500,
    message: parsedMsg || fallbackMessage,
  };
}

async function withTransientRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : '';
      const status = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 0;
      const isTransient = status === 503 || status === 500 || /UNAVAILABLE|high demand/i.test(msg);
      if (!isTransient || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get(['/healthz', '/_ah/health', '/api/health'], (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.post('/api/tts', async (req: Request, res: Response) => {
    try {
      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!rawText) {
        res.status(400).json({ error: 'Please enter a script for Mochi-Puff to speak.' });
        return;
      }
      if (rawText.length > 600) {
        res.status(400).json({ error: 'Script must be 600 characters or fewer.' });
        return;
      }

      const rawVoice = typeof req.body?.voiceName === 'string' ? req.body.voiceName : 'Kore';
      const voiceName = ALLOWED_VOICES.has(rawVoice) ? rawVoice : 'Kore';

      const rawStyleKey = typeof req.body?.style === 'string' ? req.body.style : 'cheerful';
      const stylePrompt = ALLOWED_STYLES[rawStyleKey] || ALLOWED_STYLES.cheerful;

      const clients = ensureClients();
      if (!clients) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is not configured on the server. Please check Settings > Secrets.',
        });
        return;
      }

      const response = await withTransientRetry(() =>
        clients.ttsAi.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: rawText,
                  speechMetadata: {
                    style: stylePrompt,
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        })
      );

      const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      const base64Audio = part?.inlineData?.data;
      const mimeType = part?.inlineData?.mimeType || 'audio/wav';

      if (!base64Audio) {
        res.status(502).json({ error: 'Voice generator returned empty audio. Please try again.' });
        return;
      }

      res.json({
        audioBase64: base64Audio,
        mimeType,
        voiceName,
      });
    } catch (err: unknown) {
      const formatted = formatGeminiError(err, 'Failed to generate voice audio.');
      console.error('TTS error:', formatted.message);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/script', async (req: Request, res: Response) => {
    try {
      const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim() : '';
      const language = req.body?.language === 'en' ? 'English' : 'Thai';
      const tone = typeof req.body?.tone === 'string' ? req.body.tone.trim() : 'cute and friendly';

      if (!topic) {
        res.status(400).json({ error: 'Please provide a short topic to generate a script.' });
        return;
      }
      if (topic.length > 200) {
        res.status(400).json({ error: 'Topic must be 200 characters or fewer.' });
        return;
      }

      const clients = ensureClients();
      if (!clients) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is not configured on the server. Please check Settings > Secrets.',
        });
        return;
      }

      const response = await withTransientRetry(() =>
        clients.ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Write a short, natural spoken monologue (2 to 3 sentences, max 45 words, no emojis, no stage directions, no quotes) in ${language} for an adorable fluffy 3D creature named Mochi-Puff about: ${topic}`,
          config: {
            systemInstruction: `You write short spoken lines for a cute animated 3D plush creature named Mochi-Puff. Keep the tone ${tone}. Output ONLY the exact words to be spoken aloud, with no emojis, asterisks, markdown, or speaker labels.`,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
        })
      );

      const script = (response.text || '').trim().replace(/^["']|["']$/g, '');
      if (!script) {
        res.status(502).json({ error: 'Could not generate script. Please try again.' });
        return;
      }

      res.json({ script: script.slice(0, 500) });
    } catch (err: unknown) {
      const formatted = formatGeminiError(err, 'Failed to generate script.');
      console.error('Script generation error:', formatted.message);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/qa', async (req: Request, res: Response) => {
    try {
      const rawQuestion = typeof req.body?.question === 'string' ? req.body.question : '';
      const rawDocs = Array.isArray(req.body?.documents) ? req.body.documents : [];
      const docs: Array<Pick<KnowledgeDoc, 'title' | 'content'>> = rawDocs
        .slice(0, 20)
        .map((d: unknown, idx: number) => {
          const obj = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
          return {
            title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 120) : `เอกสาร ${idx + 1}`,
            content: typeof obj.content === 'string' ? obj.content.slice(0, 30000) : '',
          };
        });

      const validation = validateQaInput(rawQuestion, docs);
      if (!validation.valid) {
        res.status(400).json({ error: validation.error });
        return;
      }

      const clients = ensureClients();
      if (!clients) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is not configured on the server. Please check Settings > Secrets.',
        });
        return;
      }

      const contextText = buildGroundedContext(docs, validation.question, 24000);
      const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-6) : [];
      const historyLines = rawHistory
        .filter((h: unknown): h is QaHistoryItem => {
          const item = h as Record<string, unknown>;
          return Boolean(item && (item.role === 'user' || item.role === 'assistant') && typeof item.text === 'string');
        })
        .map((h) => `${h.role === 'user' ? 'Student' : 'Assistant'}: ${h.text.slice(0, 400)}`)
        .join('\n');

      const promptParts = [
        `=== ข้อมูลอ้างอิงที่ส่งให้ (REFERENCE DOCUMENTS) ===\n${contextText}`,
      ];
      if (historyLines) {
        promptParts.push(`=== ประวัติการสนทนาล่าสุด (RECENT CHAT) ===\n${historyLines}`);
      }
      promptParts.push(`=== คำถามจากนิสิต (STUDENT QUESTION) ===\n${validation.question}`);

      const response = await withTransientRetry(() =>
        clients.ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: promptParts.join('\n\n'),
          config: {
            systemInstruction: [
              'You are Mochi-Puff, a helpful, polite university teaching assistant answering student questions strictly based ONLY on the provided REFERENCE DOCUMENTS.',
              'STRICT GROUNDING RULES:',
              '1. Only state facts, dates, rules, numbers, emails, and procedures that are explicitly written in the REFERENCE DOCUMENTS.',
              '2. Do NOT use external knowledge, guess, extrapolate, or make up any missing details.',
              '3. If the answer cannot be found in the REFERENCE DOCUMENTS, set grounded=false and clearly state that the provided documents do not contain information about that question (in Thai if the question is in Thai, or English if in English).',
              '4. Reply in the same language as the student question (Thai polite particles such as ครับ/นะคะ are welcome when speaking Thai).',
              '5. Provide accurate short verbatim quotes and document titles in citations when grounded=true (empty citations array when grounded=false).',
              '6. spokenAnswer must be a natural 1-3 sentence summary suitable for text-to-speech with NO markdown, bullet symbols, URLs, or emojis.',
            ].join('\n'),
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                answer: {
                  type: Type.STRING,
                  description: 'Accurate written answer strictly grounded in the reference documents.',
                },
                spokenAnswer: {
                  type: Type.STRING,
                  description: 'Natural 1-3 sentence spoken summary without markdown or emojis for TTS playback.',
                },
                grounded: {
                  type: Type.BOOLEAN,
                  description: 'True only if the answer is directly supported by the reference documents.',
                },
                citations: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      docTitle: { type: Type.STRING },
                      quote: { type: Type.STRING },
                    },
                    required: ['docTitle', 'quote'],
                  },
                },
              },
              required: ['answer', 'spokenAnswer', 'grounded', 'citations'],
            },
          },
        })
      );

      const payload = parseQaResponseJson(response.text || '');
      res.json(payload);
    } catch (err: unknown) {
      const formatted = formatGeminiError(err, 'ไม่สามารถตอบคำถามได้ในขณะนี้');
      console.error('Q&A error:', formatted.message);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'mpa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    const rootDir = fs.existsSync(distDir) ? distDir : __dirname;
    app.use(express.static(rootDir));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.join(rootDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

export interface KnowledgeDoc {
  id: string;
  title: string;
  content: string;
  updatedAt: number;
}

export interface QaCitation {
  docTitle: string;
  quote: string;
}

export interface QaAnswerPayload {
  answer: string;
  spokenAnswer: string;
  grounded: boolean;
  citations: QaCitation[];
}

export interface QaHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

export const DEFAULT_KNOWLEDGE_DOCS: KnowledgeDoc[] = [
  {
    id: 'course-handbook-sample',
    title: 'คู่มือรายวิชา & การลงทะเบียน (ตัวอย่าง)',
    content: [
      'รายวิชา: 2301101 การเขียนโปรแกรมเบื้องต้น (ภาคการศึกษาต้น 2569)',
      'เวลาเรียน: วันจันทร์ และ วันพุธ เวลา 09:00 - 11:00 น. ห้อง MHMK 402',
      'อาจารย์ผู้สอน: อ.มานิดา (อีเมล manida.k@chula.ac.th) เวลาให้คำปรึกษา (Office Hours): วันพฤหัสบดี 13:00 - 15:00 น. ห้องพักอาจารย์ชั้น 12',
      'การประเมินผล: งานมอบหมาย 30%, สอบกลางภาค 30%, สอบปลายภาค 40%',
      'กำหนดส่งงาน: ส่งผ่านระบบ LMS ก่อน 23:59 น. ของวันอาทิตย์ หากส่งช้าหักคะแนนวันละ 10% (ไม่รับงานที่ช้าเกิน 3 วัน)',
      'วันสอบกลางภาค: วันเสาร์ที่ 10 ตุลาคม 2569 เวลา 09:00 - 12:00 น.',
      'วันสอบปลายภาค: วันจันทร์ที่ 14 ธันวาคม 2569 เวลา 13:00 - 16:00 น.',
      'การลาป่วย/ลากิจ: นิสิตต้องส่งใบรับรองแพทย์หรือหลักฐานภายใน 3 วันทำการหลังวันสอบหรือวันส่งงาน',
    ].join('\n'),
    updatedAt: 1,
  },
];

export function validateQaInput(
  question: string,
  docs: Array<Pick<KnowledgeDoc, 'title' | 'content'>>
): { valid: boolean; question: string; error?: string } {
  const cleanQ = typeof question === 'string' ? question.trim().replace(/\s+/g, ' ') : '';
  if (!cleanQ) {
    return { valid: false, question: '', error: 'กรุณาพิมพ์คำถามที่ต้องการสอบถาม' };
  }
  if (cleanQ.length > 500) {
    return {
      valid: false,
      question: cleanQ.slice(0, 500),
      error: 'คำถามต้องไม่เกิน 500 ตัวอักษร',
    };
  }
  const hasContent = Array.isArray(docs) && docs.some((d) => typeof d?.content === 'string' && d.content.trim().length > 0);
  if (!hasContent) {
    return {
      valid: false,
      question: cleanQ,
      error: 'กรุณาเพิ่มหรืออัปโหลดข้อมูลอ้างอิงก่อนเริ่มถาม-ตอบ',
    };
  }
  return { valid: true, question: cleanQ };
}

/**
 * Extracts searchable tokens (Thai character n-grams + whitespace-delimited words) for lightweight relevance ranking.
 */
function extractTokens(text: string): string[] {
  const normalized = (text || '').toLowerCase().trim();
  if (!normalized) return [];
  const words = normalized.split(/[\s,.:;!?()[\]{}"'\/\\-]+/).filter((w) => w.length >= 2);
  const tokens = new Set<string>(words);
  // Add 3-char sliding chunks for Thai text without spaces
  for (const w of words) {
    if (/[\u0E00-\u0E7F]/.test(w) && w.length >= 3) {
      for (let i = 0; i <= w.length - 3; i++) {
        tokens.add(w.slice(i, i + 3));
      }
    }
  }
  return Array.from(tokens);
}

/**
 * Ranks and formats the user's provided documents into a bounded context string for grounded Q&A.
 */
export function buildGroundedContext(
  docs: Array<Pick<KnowledgeDoc, 'title' | 'content'>>,
  question: string,
  maxTotalChars = 24000
): string {
  const nonEmpty = docs
    .map((d, idx) => ({
      title: (d.title || `เอกสารอ้างอิง ${idx + 1}`).trim(),
      content: (d.content || '').trim(),
    }))
    .filter((d) => d.content.length > 0);

  if (nonEmpty.length === 0) return '';

  const totalLen = nonEmpty.reduce((acc, d) => acc + d.title.length + d.content.length + 32, 0);
  if (totalLen <= maxTotalChars) {
    return nonEmpty
      .map((d, i) => `### [เอกสาร ${i + 1}: ${d.title}]\n${d.content}`)
      .join('\n\n');
  }

  // If documents exceed maxTotalChars, rank lines/paragraphs by token overlap with the question
  const qTokens = extractTokens(question);
  const scoredChunks: Array<{ docTitle: string; text: string; score: number; order: number }> = [];
  let order = 0;

  for (const doc of nonEmpty) {
    const paragraphs = doc.content.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    for (const para of paragraphs) {
      const lower = para.toLowerCase();
      let score = 0;
      for (const tok of qTokens) {
        if (lower.includes(tok)) {
          score += tok.length >= 4 ? 2 : 1;
        }
      }
      scoredChunks.push({ docTitle: doc.title, text: para, score, order: order++ });
    }
  }

  scoredChunks.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));

  const selected: typeof scoredChunks = [];
  let usedChars = 0;
  for (const chunk of scoredChunks) {
    const addition = chunk.docTitle.length + chunk.text.length + 24;
    if (usedChars + addition > maxTotalChars && selected.length > 0) {
      continue;
    }
    selected.push(chunk);
    usedChars += addition;
    if (usedChars >= maxTotalChars) break;
  }

  selected.sort((a, b) => a.order - b.order);

  const grouped = new Map<string, string[]>();
  for (const ch of selected) {
    const list = grouped.get(ch.docTitle) || [];
    list.push(ch.text);
    grouped.set(ch.docTitle, list);
  }

  let idx = 1;
  const sections: string[] = [];
  for (const [title, lines] of grouped.entries()) {
    sections.push(`### [เอกสาร ${idx++}: ${title}]\n${lines.join('\n')}`);
  }
  return sections.join('\n\n');
}

export function parseQaResponseJson(rawText: string): QaAnswerPayload {
  const cleaned = (rawText || '').trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  if (!cleaned) {
    return {
      answer: 'ขออภัยครับ ไม่สามารถประมวลผลคำตอบได้ในขณะนี้',
      spokenAnswer: 'ขออภัยครับ ไม่สามารถประมวลผลคำตอบได้ในขณะนี้',
      grounded: false,
      citations: [],
    };
  }

  try {
    const parsed = JSON.parse(cleaned) as Partial<QaAnswerPayload>;
    const answer = typeof parsed.answer === 'string' && parsed.answer.trim()
      ? parsed.answer.trim()
      : cleaned;
    const spokenAnswer = typeof parsed.spokenAnswer === 'string' && parsed.spokenAnswer.trim()
      ? parsed.spokenAnswer.trim()
      : answer.slice(0, 260);
    const grounded = Boolean(parsed.grounded);
    const citations: QaCitation[] = Array.isArray(parsed.citations)
      ? parsed.citations
          .filter((c): c is QaCitation => Boolean(c && typeof c.docTitle === 'string' && typeof c.quote === 'string'))
          .map((c) => ({
            docTitle: c.docTitle.trim().slice(0, 120),
            quote: c.quote.trim().slice(0, 240),
          }))
          .filter((c) => c.docTitle && c.quote)
      : [];

    return {
      answer,
      spokenAnswer,
      grounded,
      citations,
    };
  } catch {
    return {
      answer: cleaned,
      spokenAnswer: cleaned.slice(0, 260),
      grounded: true,
      citations: [],
    };
  }
}

import { SpeakingMood, VideoAspectId, validateTalkingScript } from './lipSync';
import {
  DEFAULT_KNOWLEDGE_DOCS,
  KnowledgeDoc,
  QaAnswerPayload,
  QaHistoryItem,
  validateQaInput,
} from './qaKnowledge';
import { TalkingVideoResult } from './talkingVideo';

export interface TalkingStudioCallbacks {
  onPreviewSpeak: (opts: {
    useCustomAudio: boolean;
    text: string;
    voiceName: string;
    style: SpeakingMood;
  }) => Promise<void>;
  onRecordVideo: (opts: {
    useCustomAudio: boolean;
    text: string;
    voiceName: string;
    style: SpeakingMood;
    aspect: VideoAspectId;
    includeSubtitles: boolean;
  }) => Promise<TalkingVideoResult>;
  onStop: () => void;
  onGenerateScript: (topic: string, language: 'th' | 'en', tone: string) => Promise<string>;
  onAskQuestion: (opts: {
    question: string;
    documents: KnowledgeDoc[];
    history: QaHistoryItem[];
  }) => Promise<QaAnswerPayload>;
  onStartMic: () => Promise<void>;
  onStopMic: () => Promise<number>;
  onUploadAudio: (file: File) => Promise<number>;
  onAspectChange?: (aspect: VideoAspectId) => void;
}

const SAMPLE_SCRIPTS = [
  {
    label: 'ทักทาย (TH)',
    text: 'สวัสดีครับ! ผมชื่อโมจิพัฟ ขนนุ่มฟูพร้อมคุยกับทุกคนแล้วนะครับ',
    mood: 'cheerful' as SpeakingMood,
  },
  {
    label: 'อวยพร (TH)',
    text: 'ขอให้วันนี้เป็นวันที่สดใส ยิ้มเยอะๆ และมีความสุขมากๆ เลยนะครับ!',
    mood: 'excited' as SpeakingMood,
  },
  {
    label: 'Hello (EN)',
    text: 'Hi there! I am Mochi-Puff, and I can now speak and star in your videos!',
    mood: 'cheerful' as SpeakingMood,
  },
];

const SAMPLE_QA_QUESTIONS = [
  'สอบกลางภาควันไหน เวลาอะไร?',
  'ส่งงานช้าหักคะแนนยังไง?',
  'ติดต่ออาจารย์ได้ที่ไหน?',
];

const STORAGE_DOCS_KEY = 'mochi_qa_docs_v1';

function loadSavedDocs(): KnowledgeDoc[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_DOCS_KEY);
    if (!raw) return DEFAULT_KNOWLEDGE_DOCS.map((d) => ({ ...d }));
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const cleaned = parsed
        .filter((d) => d && typeof d.content === 'string')
        .map((d, idx) => ({
          id: typeof d.id === 'string' && d.id ? d.id : `doc-${idx}-${Date.now()}`,
          title: typeof d.title === 'string' && d.title.trim() ? d.title.trim() : `ข้อมูลอ้างอิง ${idx + 1}`,
          content: String(d.content),
          updatedAt: Number(d.updatedAt) || Date.now(),
        }));
      return cleaned;
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_KNOWLEDGE_DOCS.map((d) => ({ ...d }));
}

function saveDocs(docs: KnowledgeDoc[]) {
  try {
    window.localStorage.setItem(STORAGE_DOCS_KEY, JSON.stringify(docs));
  } catch {
    // Ignore quota/storage errors
  }
}

export function createTalkingStudioUI(callbacks: TalkingStudioCallbacks) {
  let root = document.getElementById('talking-studio');
  if (!root) {
    root = document.createElement('aside');
    root.id = 'talking-studio';
    root.setAttribute('aria-label', 'Mochi-Puff Q&A and Talking Studio');
    document.body.appendChild(root);
  }
  root.replaceChildren();

  let mobileTalkBtn = document.getElementById('mobile-talk-btn') as HTMLButtonElement | null;
  if (!mobileTalkBtn) {
    mobileTalkBtn = document.createElement('button');
    mobileTalkBtn.id = 'mobile-talk-btn';
    mobileTalkBtn.type = 'button';
    mobileTalkBtn.className = 'mobile-controls-btn mobile-talk-btn';
    mobileTalkBtn.setAttribute('aria-label', 'Open Student Q&A and Talking Video Studio');
    mobileTalkBtn.setAttribute('aria-expanded', 'false');
    document.body.appendChild(mobileTalkBtn);
  }
  mobileTalkBtn.textContent = 'Q&A & Video';

  let mobileTalkBackdrop = document.getElementById('mobile-talk-backdrop');
  if (!mobileTalkBackdrop) {
    mobileTalkBackdrop = document.createElement('div');
    mobileTalkBackdrop.id = 'mobile-talk-backdrop';
    mobileTalkBackdrop.className = 'mobile-sheet-backdrop';
    mobileTalkBackdrop.setAttribute('aria-hidden', 'true');
    document.body.appendChild(mobileTalkBackdrop);
  }

  let activeStudioMode: 'qa' | 'video' = 'qa';
  let useCustomAudio = false;
  let currentAspect: VideoAspectId = '16:9';
  let currentVideoUrl: string | null = null;
  let isMicRecording = false;
  let isBusy = false;

  let knowledgeDocs: KnowledgeDoc[] = loadSavedDocs();
  const qaHistory: QaHistoryItem[] = [];

  const isMobileViewport = () => window.matchMedia('(max-width: 768px)').matches;

  // Header
  const header = document.createElement('div');
  header.className = 'ui-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'ui-title-wrap';
  const dot = document.createElement('span');
  dot.className = 'ui-dot talk-dot';
  const title = document.createElement('span');
  title.className = 'ui-title';
  title.textContent = 'Mochi-Puff Studio';
  titleWrap.appendChild(dot);
  titleWrap.appendChild(title);

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'ui-toggle-btn';
  toggleBtn.textContent = 'Collapse';
  toggleBtn.setAttribute('aria-label', 'Toggle Mochi-Puff Studio');
  toggleBtn.setAttribute('aria-expanded', 'true');

  header.appendChild(titleWrap);
  header.appendChild(toggleBtn);
  root.appendChild(header);

  function setMobileOpen(open: boolean) {
    root?.classList.toggle('mobile-sheet-open', open);
    mobileTalkBackdrop?.classList.toggle('active', open);
    document.body.classList.toggle('mobile-talk-active', open);
    mobileTalkBtn?.setAttribute('aria-expanded', String(open));
    if (isMobileViewport()) {
      toggleBtn.textContent = open ? 'Done' : 'Q&A & Video';
      toggleBtn.setAttribute('aria-expanded', String(open));
    }
  }

  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isMobileViewport()) {
      setMobileOpen(!root?.classList.contains('mobile-sheet-open'));
      return;
    }
    const collapsed = root?.classList.toggle('collapsed');
    toggleBtn.textContent = collapsed ? 'Expand' : 'Collapse';
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
  });

  header.addEventListener('click', () => {
    if (!isMobileViewport() && root?.classList.contains('collapsed')) {
      root.classList.remove('collapsed');
      toggleBtn.textContent = 'Collapse';
      toggleBtn.setAttribute('aria-expanded', 'true');
    }
  });

  mobileTalkBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setMobileOpen(true);
  });

  mobileTalkBackdrop.addEventListener('click', (e) => {
    e.stopPropagation();
    setMobileOpen(false);
  });

  window.addEventListener('resize', () => {
    if (!isMobileViewport() && root?.classList.contains('mobile-sheet-open')) {
      setMobileOpen(false);
    }
    if (!isMobileViewport()) {
      const collapsed = root?.classList.contains('collapsed');
      toggleBtn.textContent = collapsed ? 'Expand' : 'Collapse';
    }
  });

  const body = document.createElement('div');
  body.className = 'ui-body talk-body';
  root.appendChild(body);

  // Top-level Studio Mode Switcher: Student Q&A vs Talking Video
  const studioModeRow = document.createElement('div');
  studioModeRow.className = 'dpr-selector-row studio-mode-row';
  const qaModeBtn = document.createElement('button');
  qaModeBtn.type = 'button';
  qaModeBtn.className = 'dpr-pill-btn engine-mode-btn active';
  qaModeBtn.textContent = 'Student Q&A (ถาม-ตอบ)';
  qaModeBtn.setAttribute('aria-pressed', 'true');

  const videoModeBtn = document.createElement('button');
  videoModeBtn.type = 'button';
  videoModeBtn.className = 'dpr-pill-btn engine-mode-btn';
  videoModeBtn.textContent = 'Talking Video';
  videoModeBtn.setAttribute('aria-pressed', 'false');

  studioModeRow.appendChild(qaModeBtn);
  studioModeRow.appendChild(videoModeBtn);
  body.appendChild(studioModeRow);

  // =========================================================================
  // VIEW A: STUDENT Q&A (ถาม-ตอบนิสิต อ้างอิงจากข้อมูลที่ส่งให้)
  // =========================================================================
  const qaView = document.createElement('div');
  qaView.className = 'qa-view';
  body.appendChild(qaView);

  // A1. Reference Knowledge Base Card
  const kbSection = document.createElement('section');
  kbSection.className = 'ui-section talk-section';

  const kbHeaderRow = document.createElement('div');
  kbHeaderRow.className = 'qa-kb-header';

  const kbSummaryWrap = document.createElement('div');
  kbSummaryWrap.className = 'qa-kb-summary';
  const kbTitle = document.createElement('div');
  kbTitle.className = 'ui-section-title qa-kb-title';
  kbTitle.textContent = 'ข้อมูลอ้างอิงที่ส่งให้ (Source Data)';
  const kbMeta = document.createElement('div');
  kbMeta.className = 'qa-kb-meta';
  kbSummaryWrap.appendChild(kbTitle);
  kbSummaryWrap.appendChild(kbMeta);

  const kbToggleBtn = document.createElement('button');
  kbToggleBtn.type = 'button';
  kbToggleBtn.className = 'ui-toggle-btn';
  kbToggleBtn.textContent = 'Edit / Add';
  kbToggleBtn.setAttribute('aria-expanded', 'false');
  kbToggleBtn.setAttribute('aria-label', 'Edit or add reference data for Q&A');

  kbHeaderRow.appendChild(kbSummaryWrap);
  kbHeaderRow.appendChild(kbToggleBtn);
  kbSection.appendChild(kbHeaderRow);

  const kbDrawer = document.createElement('div');
  kbDrawer.className = 'qa-kb-drawer';
  kbDrawer.style.display = 'none';

  const kbDocList = document.createElement('div');
  kbDocList.className = 'qa-doc-list';
  kbDrawer.appendChild(kbDocList);

  const kbForm = document.createElement('div');
  kbForm.className = 'qa-kb-form';

  const kbTitleInput = document.createElement('input');
  kbTitleInput.type = 'text';
  kbTitleInput.className = 'talk-text-input';
  kbTitleInput.placeholder = 'ชื่อเอกสาร / หัวข้อข้อมูล (เช่น ประกาศสอบ)';
  kbTitleInput.setAttribute('aria-label', 'Reference document title');

  const kbContentInput = document.createElement('textarea');
  kbContentInput.className = 'talk-textarea qa-kb-textarea';
  kbContentInput.rows = 4;
  kbContentInput.placeholder = 'วางข้อความ ข้อมูลรายวิชา ประกาศ หรือระเบียบการที่ต้องการให้อ้างอิง...';
  kbContentInput.setAttribute('aria-label', 'Reference document content');

  const kbFormActions = document.createElement('div');
  kbFormActions.className = 'action-row';

  const kbAddBtn = document.createElement('button');
  kbAddBtn.type = 'button';
  kbAddBtn.className = 'action-btn active';
  kbAddBtn.textContent = 'Save Info';

  const kbUploadLabel = document.createElement('label');
  kbUploadLabel.className = 'action-btn talk-upload-label';
  kbUploadLabel.textContent = 'Upload File';
  const kbFileInput = document.createElement('input');
  kbFileInput.type = 'file';
  kbFileInput.accept = '.txt,.md,.csv,.json,.log,text/*';
  kbFileInput.className = 'sr-only-input';
  kbFileInput.setAttribute('aria-label', 'Upload reference text file');
  kbUploadLabel.appendChild(kbFileInput);

  kbFormActions.appendChild(kbAddBtn);
  kbFormActions.appendChild(kbUploadLabel);

  const kbUtilRow = document.createElement('div');
  kbUtilRow.className = 'action-row';

  const kbSampleBtn = document.createElement('button');
  kbSampleBtn.type = 'button';
  kbSampleBtn.className = 'action-btn';
  kbSampleBtn.textContent = 'Load Sample';

  const kbClearBtn = document.createElement('button');
  kbClearBtn.type = 'button';
  kbClearBtn.className = 'action-btn';
  kbClearBtn.textContent = 'Clear All';

  kbUtilRow.appendChild(kbSampleBtn);
  kbUtilRow.appendChild(kbClearBtn);

  kbForm.appendChild(kbTitleInput);
  kbForm.appendChild(kbContentInput);
  kbForm.appendChild(kbFormActions);
  kbForm.appendChild(kbUtilRow);
  kbDrawer.appendChild(kbForm);
  kbSection.appendChild(kbDrawer);
  qaView.appendChild(kbSection);

  function renderKnowledgeBase() {
    const totalChars = knowledgeDocs.reduce((sum, d) => sum + d.content.trim().length, 0);
    kbMeta.textContent =
      knowledgeDocs.length > 0
        ? `${knowledgeDocs.length} ชุดข้อมูล · ${totalChars.toLocaleString()} ตัวอักษร`
        : 'ยังไม่มีข้อมูลอ้างอิง — กด Edit / Add เพื่อใส่ข้อมูล';
    document.body.setAttribute('data-qa-docs-count', String(knowledgeDocs.length));

    kbDocList.replaceChildren();
    if (knowledgeDocs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'qa-doc-empty';
      empty.textContent = 'กรุณาเพิ่มข้อมูลหรืออัปโหลดไฟล์ .txt / .md / .csv ด้านล่าง';
      kbDocList.appendChild(empty);
      return;
    }

    for (const doc of knowledgeDocs) {
      const item = document.createElement('div');
      item.className = 'qa-doc-item';

      const info = document.createElement('div');
      info.className = 'qa-doc-info';
      const nameEl = document.createElement('div');
      nameEl.className = 'qa-doc-name';
      nameEl.textContent = doc.title;
      const previewEl = document.createElement('div');
      previewEl.className = 'qa-doc-preview';
      previewEl.textContent = `${doc.content.trim().slice(0, 68)}${doc.content.trim().length > 68 ? '…' : ''} (${doc.content.trim().length} chars)`;
      info.appendChild(nameEl);
      info.appendChild(previewEl);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'qa-doc-del-btn';
      delBtn.textContent = 'Delete';
      delBtn.setAttribute('aria-label', `Remove reference document ${doc.title}`);
      delBtn.addEventListener('click', () => {
        knowledgeDocs = knowledgeDocs.filter((d) => d.id !== doc.id);
        saveDocs(knowledgeDocs);
        renderKnowledgeBase();
      });

      item.appendChild(info);
      item.appendChild(delBtn);
      kbDocList.appendChild(item);
    }
  }

  kbToggleBtn.addEventListener('click', () => {
    const isOpen = kbDrawer.style.display !== 'none';
    kbDrawer.style.display = isOpen ? 'none' : 'block';
    kbToggleBtn.textContent = isOpen ? 'Edit / Add' : 'Close';
    kbToggleBtn.setAttribute('aria-expanded', String(!isOpen));
  });

  kbAddBtn.addEventListener('click', () => {
    const content = kbContentInput.value.trim();
    if (!content) {
      setQaStatus('กรุณาวางข้อความข้อมูลอ้างอิงก่อนกดบันทึก', 'error');
      return;
    }
    const docTitle = kbTitleInput.value.trim() || `ข้อมูลอ้างอิง ${knowledgeDocs.length + 1}`;
    knowledgeDocs.push({
      id: `doc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: docTitle,
      content,
      updatedAt: Date.now(),
    });
    saveDocs(knowledgeDocs);
    kbTitleInput.value = '';
    kbContentInput.value = '';
    renderKnowledgeBase();
    setQaStatus(`บันทึก "${docTitle}" แล้ว พร้อมตอบคำถามจากข้อมูลนี้!`, 'success');
  });

  kbFileInput.addEventListener('change', async () => {
    const file = kbFileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (!text.trim()) {
        setQaStatus('ไฟล์ที่อัปโหลดไม่มีข้อความ', 'error');
        return;
      }
      knowledgeDocs.push({
        id: `file-${Date.now()}`,
        title: file.name,
        content: text.slice(0, 30000),
        updatedAt: Date.now(),
      });
      saveDocs(knowledgeDocs);
      renderKnowledgeBase();
      setQaStatus(`เพิ่มข้อมูลจากไฟล์ ${file.name} เรียบร้อยแล้ว`, 'success');
    } catch {
      setQaStatus('ไม่สามารถอ่านไฟล์ข้อความนี้ได้', 'error');
    } finally {
      kbFileInput.value = '';
    }
  });

  kbSampleBtn.addEventListener('click', () => {
    knowledgeDocs = DEFAULT_KNOWLEDGE_DOCS.map((d) => ({ ...d }));
    saveDocs(knowledgeDocs);
    renderKnowledgeBase();
    setQaStatus('โหลดข้อมูลตัวอย่างคู่มือรายวิชาเรียบร้อยแล้ว', 'info');
  });

  kbClearBtn.addEventListener('click', () => {
    knowledgeDocs = [];
    saveDocs(knowledgeDocs);
    renderKnowledgeBase();
    setQaStatus('ล้างข้อมูลอ้างอิงแล้ว กรุณาเพิ่มข้อมูลใหม่ก่อนถามคำถาม', 'info');
  });

  renderKnowledgeBase();

  // A2. Student Q&A Conversation Section
  const qaChatSection = document.createElement('section');
  qaChatSection.className = 'ui-section talk-section';

  const qaPromptTitle = document.createElement('div');
  qaPromptTitle.className = 'ui-section-title';
  qaPromptTitle.textContent = 'ถาม-ตอบนิสิต (Grounded Q&A)';
  qaChatSection.appendChild(qaPromptTitle);

  const qaChipRow = document.createElement('div');
  qaChipRow.className = 'talk-chip-row';
  for (const sampleQ of SAMPLE_QA_QUESTIONS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'talk-chip';
    chip.textContent = sampleQ;
    chip.addEventListener('click', () => {
      qaQuestionInput.value = sampleQ;
      void submitQaQuestion();
    });
    qaChipRow.appendChild(chip);
  }
  qaChatSection.appendChild(qaChipRow);

  const qaThread = document.createElement('div');
  qaThread.className = 'qa-thread';
  qaThread.setAttribute('role', 'log');
  qaThread.setAttribute('aria-live', 'polite');

  const qaEmptyMsg = document.createElement('div');
  qaEmptyMsg.className = 'qa-empty-state';
  qaEmptyMsg.textContent = 'พิมพ์คำถามของนิสิตด้านล่าง โมจิพัฟจะตอบโดยอ้างอิงจากข้อมูลที่ส่งให้เท่านั้นครับ';
  qaThread.appendChild(qaEmptyMsg);
  qaChatSection.appendChild(qaThread);

  const qaInputRow = document.createElement('div');
  qaInputRow.className = 'qa-input-row';

  const qaQuestionInput = document.createElement('input');
  qaQuestionInput.type = 'text';
  qaQuestionInput.id = 'qa-question-input';
  qaQuestionInput.className = 'talk-text-input';
  qaQuestionInput.maxLength = 500;
  qaQuestionInput.placeholder = 'นิสิตพิมพ์คำถามที่นี่ (เช่น วันสอบกลางภาค?)...';
  qaQuestionInput.setAttribute('aria-label', 'Student question input');

  const qaAskBtn = document.createElement('button');
  qaAskBtn.type = 'button';
  qaAskBtn.className = 'action-btn talk-record-btn qa-ask-btn';
  qaAskBtn.textContent = 'Ask Mochi';
  qaAskBtn.setAttribute('aria-label', 'Ask question based on reference data');

  qaInputRow.appendChild(qaQuestionInput);
  qaInputRow.appendChild(qaAskBtn);
  qaChatSection.appendChild(qaInputRow);

  const qaAutoSpeakLabel = document.createElement('label');
  qaAutoSpeakLabel.className = 'talk-checkbox-row';
  const qaAutoSpeakCheck = document.createElement('input');
  qaAutoSpeakCheck.type = 'checkbox';
  qaAutoSpeakCheck.checked = false;
  const qaAutoSpeakText = document.createElement('span');
  qaAutoSpeakText.textContent = 'Auto-speak Mochi-Puff voice on answer';
  qaAutoSpeakLabel.appendChild(qaAutoSpeakCheck);
  qaAutoSpeakLabel.appendChild(qaAutoSpeakText);
  qaChatSection.appendChild(qaAutoSpeakLabel);

  const qaStatusBox = document.createElement('div');
  qaStatusBox.className = 'talk-status-box';
  qaStatusBox.setAttribute('role', 'status');
  qaStatusBox.setAttribute('aria-live', 'polite');
  qaStatusBox.style.display = 'none';
  qaChatSection.appendChild(qaStatusBox);

  qaView.appendChild(qaChatSection);

  function setQaStatus(msg: string, type: 'info' | 'error' | 'success' = 'info') {
    if (!msg) {
      qaStatusBox.style.display = 'none';
      qaStatusBox.textContent = '';
      return;
    }
    qaStatusBox.style.display = 'block';
    qaStatusBox.textContent = msg;
    qaStatusBox.className = `talk-status-box is-${type}`;
  }

  function appendQaBubble(role: 'user' | 'assistant', text: string, meta?: QaAnswerPayload) {
    if (qaEmptyMsg.parentElement === qaThread) {
      qaThread.removeChild(qaEmptyMsg);
    }

    const msgCard = document.createElement('div');
    msgCard.className = role === 'user' ? 'qa-msg qa-msg-user' : 'qa-msg qa-msg-bot';

    if (role === 'assistant' && meta) {
      const badge = document.createElement('div');
      badge.className = meta.grounded ? 'qa-ground-badge is-grounded' : 'qa-ground-badge is-ungrounded';
      badge.textContent = meta.grounded ? 'อ้างอิงจากข้อมูลที่ส่งให้' : 'ไม่พบในข้อมูลที่ส่งให้';
      msgCard.appendChild(badge);
    }

    const textEl = document.createElement('div');
    textEl.className = 'qa-msg-text';
    textEl.textContent = text;
    msgCard.appendChild(textEl);

    if (role === 'assistant' && meta) {
      if (meta.citations.length > 0) {
        const citeWrap = document.createElement('div');
        citeWrap.className = 'qa-citations';
        for (const c of meta.citations) {
          const citeItem = document.createElement('div');
          citeItem.className = 'qa-citation-item';
          const docSpan = document.createElement('strong');
          docSpan.textContent = `[${c.docTitle}] `;
          const quoteSpan = document.createElement('span');
          quoteSpan.textContent = `"${c.quote}"`;
          citeItem.appendChild(docSpan);
          citeItem.appendChild(quoteSpan);
          citeWrap.appendChild(citeItem);
        }
        msgCard.appendChild(citeWrap);
      }

      const botActions = document.createElement('div');
      botActions.className = 'qa-msg-actions';

      const speakAnsBtn = document.createElement('button');
      speakAnsBtn.type = 'button';
      speakAnsBtn.className = 'qa-mini-btn';
      speakAnsBtn.textContent = 'Speak Answer';
      speakAnsBtn.addEventListener('click', () => {
        void speakAnswerText(meta.spokenAnswer || meta.answer);
      });

      const toVideoBtn = document.createElement('button');
      toVideoBtn.type = 'button';
      toVideoBtn.className = 'qa-mini-btn';
      toVideoBtn.textContent = 'Make Video';
      toVideoBtn.addEventListener('click', () => {
        scriptTextarea.value = (meta.spokenAnswer || meta.answer).slice(0, 600);
        updateCharCount();
        setVoiceSource(false);
        setStudioMode('video');
      });

      botActions.appendChild(speakAnsBtn);
      botActions.appendChild(toVideoBtn);
      msgCard.appendChild(botActions);
    }

    qaThread.appendChild(msgCard);
    qaThread.scrollTop = qaThread.scrollHeight;
  }

  async function speakAnswerText(text: string) {
    const clean = text.trim().slice(0, 600);
    if (!clean) return;
    setQaStatus('Generating Mochi-Puff voice...', 'info');
    try {
      await callbacks.onPreviewSpeak({
        useCustomAudio: false,
        text: clean,
        voiceName: voiceSelect.value,
        style: moodSelect.value as SpeakingMood,
      });
      setQaStatus('Mochi-Puff is speaking the answer!', 'success');
    } catch (err) {
      setQaStatus(err instanceof Error ? err.message : 'Could not speak answer.', 'error');
    }
  }

  async function submitQaQuestion() {
    const check = validateQaInput(qaQuestionInput.value, knowledgeDocs);
    if (!check.valid) {
      setQaStatus(check.error || 'กรุณาตรวจสอบคำถามและข้อมูลอ้างอิง', 'error');
      return;
    }

    qaQuestionInput.value = '';
    qaAskBtn.disabled = true;
    qaQuestionInput.disabled = true;
    setQaStatus('กำลังค้นหาคำตอบจากข้อมูลที่ส่งให้...', 'info');
    appendQaBubble('user', check.question);

    try {
      const payload = await callbacks.onAskQuestion({
        question: check.question,
        documents: knowledgeDocs,
        history: qaHistory,
      });
      qaHistory.push({ role: 'user', text: check.question });
      qaHistory.push({ role: 'assistant', text: payload.answer });
      if (qaHistory.length > 10) {
        qaHistory.splice(0, qaHistory.length - 10);
      }

      appendQaBubble('assistant', payload.answer, payload);
      document.body.setAttribute('data-qa-count', String(Math.floor(qaHistory.length / 2)));
      setQaStatus('', 'info');

      if (qaAutoSpeakCheck.checked) {
        await speakAnswerText(payload.spokenAnswer || payload.answer);
      }
    } catch (err) {
      setQaStatus(err instanceof Error ? err.message : 'ไม่สามารถตอบคำถามได้ในขณะนี้', 'error');
    } finally {
      qaAskBtn.disabled = false;
      qaQuestionInput.disabled = false;
      qaQuestionInput.focus();
    }
  }

  qaAskBtn.addEventListener('click', () => {
    void submitQaQuestion();
  });

  qaQuestionInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitQaQuestion();
    }
  });

  // =========================================================================
  // VIEW B: TALKING VIDEO STUDIO (AI VOICE / MIC / VIDEO EXPORT)
  // =========================================================================
  const videoView = document.createElement('div');
  videoView.className = 'video-studio-view';
  videoView.style.display = 'none';
  body.appendChild(videoView);

  // 1. Source Switch (AI Voice vs Mic / Upload)
  const sourceRow = document.createElement('div');
  sourceRow.className = 'dpr-selector-row talk-mode-row';
  const aiVoiceTab = document.createElement('button');
  aiVoiceTab.type = 'button';
  aiVoiceTab.className = 'dpr-pill-btn engine-mode-btn active';
  aiVoiceTab.textContent = 'AI Voice (TH / EN)';
  const customAudioTab = document.createElement('button');
  customAudioTab.type = 'button';
  customAudioTab.className = 'dpr-pill-btn engine-mode-btn';
  customAudioTab.textContent = 'Mic / Audio File';
  sourceRow.appendChild(aiVoiceTab);
  sourceRow.appendChild(customAudioTab);
  videoView.appendChild(sourceRow);

  // 2. Script Section
  const scriptSection = document.createElement('section');
  scriptSection.className = 'ui-section talk-section';

  const scriptHeader = document.createElement('div');
  scriptHeader.className = 'control-label-row';
  const scriptLabel = document.createElement('label');
  scriptLabel.className = 'ui-section-title';
  scriptLabel.htmlFor = 'talk-script-input';
  scriptLabel.style.marginBottom = '0';
  scriptLabel.textContent = 'Spoken Script / Subtitle';
  const charCount = document.createElement('span');
  charCount.className = 'control-val';
  scriptHeader.appendChild(scriptLabel);
  scriptHeader.appendChild(charCount);
  scriptSection.appendChild(scriptHeader);

  const sampleRow = document.createElement('div');
  sampleRow.className = 'talk-chip-row';
  for (const s of SAMPLE_SCRIPTS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'talk-chip';
    chip.textContent = s.label;
    chip.addEventListener('click', () => {
      scriptTextarea.value = s.text;
      moodSelect.value = s.mood;
      updateCharCount();
    });
    sampleRow.appendChild(chip);
  }
  scriptSection.appendChild(sampleRow);

  const scriptTextarea = document.createElement('textarea');
  scriptTextarea.id = 'talk-script-input';
  scriptTextarea.className = 'talk-textarea';
  scriptTextarea.rows = 3;
  scriptTextarea.maxLength = 600;
  scriptTextarea.placeholder = 'พิมพ์ข้อความภาษาไทยหรือภาษาอังกฤษให้ Mochi-Puff พูด...';
  scriptTextarea.value = SAMPLE_SCRIPTS[0].text;
  scriptSection.appendChild(scriptTextarea);

  function updateCharCount() {
    charCount.textContent = `${scriptTextarea.value.length}/600`;
  }
  updateCharCount();
  scriptTextarea.addEventListener('input', updateCharCount);

  // AI Topic Auto-Writer
  const aiWriteRow = document.createElement('div');
  aiWriteRow.className = 'talk-ai-write-row';
  const topicInput = document.createElement('input');
  topicInput.type = 'text';
  topicInput.className = 'talk-text-input';
  topicInput.placeholder = 'หัวข้อให้ AI แต่งบท (เช่น แนะนำตัว)';
  topicInput.setAttribute('aria-label', 'Topic for AI script writer');
  const aiWriteBtn = document.createElement('button');
  aiWriteBtn.type = 'button';
  aiWriteBtn.className = 'action-btn talk-small-btn';
  aiWriteBtn.textContent = 'AI Write';
  aiWriteBtn.setAttribute('aria-label', 'Generate talking script with AI');
  aiWriteRow.appendChild(topicInput);
  aiWriteRow.appendChild(aiWriteBtn);
  scriptSection.appendChild(aiWriteRow);

  videoView.appendChild(scriptSection);

  // 3. AI Voice & Mood Options
  const aiVoiceSection = document.createElement('section');
  aiVoiceSection.className = 'ui-section talk-section';

  const voiceGrid = document.createElement('div');
  voiceGrid.className = 'talk-select-grid';

  const voiceWrap = document.createElement('div');
  voiceWrap.className = 'talk-field';
  const voiceLbl = document.createElement('label');
  voiceLbl.className = 'control-label';
  voiceLbl.htmlFor = 'talk-voice-select';
  voiceLbl.textContent = 'Voice';
  const voiceSelect = document.createElement('select');
  voiceSelect.id = 'talk-voice-select';
  voiceSelect.className = 'talk-select';
  [
    { id: 'Kore', label: 'Kore · Warm' },
    { id: 'Puck', label: 'Puck · Playful' },
    { id: 'Zephyr', label: 'Zephyr · Soft' },
    { id: 'Charon', label: 'Charon · Deep' },
    { id: 'Fenrir', label: 'Fenrir · Bold' },
  ].forEach((v) => {
    const opt = document.createElement('option');
    opt.value = v.id;
    opt.textContent = v.label;
    voiceSelect.appendChild(opt);
  });
  voiceWrap.appendChild(voiceLbl);
  voiceWrap.appendChild(voiceSelect);

  const moodWrap = document.createElement('div');
  moodWrap.className = 'talk-field';
  const moodLbl = document.createElement('label');
  moodLbl.className = 'control-label';
  moodLbl.htmlFor = 'talk-mood-select';
  moodLbl.textContent = 'Style';
  const moodSelect = document.createElement('select');
  moodSelect.id = 'talk-mood-select';
  moodSelect.className = 'talk-select';
  [
    { id: 'cheerful', label: 'Cheerful' },
    { id: 'excited', label: 'Excited' },
    { id: 'calm', label: 'Calm' },
    { id: 'storyteller', label: 'Storyteller' },
  ].forEach((m) => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label;
    moodSelect.appendChild(opt);
  });
  moodWrap.appendChild(moodLbl);
  moodWrap.appendChild(moodSelect);

  voiceGrid.appendChild(voiceWrap);
  voiceGrid.appendChild(moodWrap);
  aiVoiceSection.appendChild(voiceGrid);
  videoView.appendChild(aiVoiceSection);

  // 4. Custom Mic / Audio Upload Section (shown when customAudioTab is active)
  const customSection = document.createElement('section');
  customSection.className = 'ui-section talk-section';
  customSection.style.display = 'none';

  const customBtnRow = document.createElement('div');
  customBtnRow.className = 'action-row';

  const micBtn = document.createElement('button');
  micBtn.type = 'button';
  micBtn.className = 'action-btn';
  micBtn.textContent = 'Record Mic';

  const uploadLabel = document.createElement('label');
  uploadLabel.className = 'action-btn talk-upload-label';
  uploadLabel.textContent = 'Upload Audio';
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'audio/*';
  fileInput.className = 'sr-only-input';
  fileInput.setAttribute('aria-label', 'Upload audio file');
  uploadLabel.appendChild(fileInput);

  customBtnRow.appendChild(micBtn);
  customBtnRow.appendChild(uploadLabel);
  customSection.appendChild(customBtnRow);

  const customAudioBadge = document.createElement('div');
  customAudioBadge.className = 'talk-custom-badge';
  customAudioBadge.textContent = 'No audio recorded or uploaded yet.';
  customSection.appendChild(customAudioBadge);

  videoView.appendChild(customSection);

  function setVoiceSource(custom: boolean) {
    useCustomAudio = custom;
    aiVoiceTab.classList.toggle('active', !custom);
    customAudioTab.classList.toggle('active', custom);
    aiVoiceSection.style.display = custom ? 'none' : 'block';
    customSection.style.display = custom ? 'block' : 'none';
  }
  aiVoiceTab.addEventListener('click', () => setVoiceSource(false));
  customAudioTab.addEventListener('click', () => setVoiceSource(true));

  function setStudioMode(mode: 'qa' | 'video') {
    activeStudioMode = mode;
    qaModeBtn.classList.toggle('active', mode === 'qa');
    qaModeBtn.setAttribute('aria-pressed', String(mode === 'qa'));
    videoModeBtn.classList.toggle('active', mode === 'video');
    videoModeBtn.setAttribute('aria-pressed', String(mode === 'video'));
    qaView.style.display = mode === 'qa' ? 'block' : 'none';
    videoView.style.display = mode === 'video' ? 'block' : 'none';
  }
  qaModeBtn.addEventListener('click', () => setStudioMode('qa'));
  videoModeBtn.addEventListener('click', () => setStudioMode('video'));

  // 5. Video Aspect & Subtitles
  const videoSection = document.createElement('section');
  videoSection.className = 'ui-section talk-section';

  const aspectRow = document.createElement('div');
  aspectRow.className = 'dpr-selector-row';
  const aspectButtons: Record<string, HTMLButtonElement> = {};
  (
    [
      { id: '16:9', label: '16:9 Wide' },
      { id: '9:16', label: '9:16 Reels' },
      { id: '1:1', label: '1:1 Square' },
    ] as const
  ).forEach((a) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dpr-pill-btn' + (a.id === currentAspect ? ' active' : '');
    btn.textContent = a.label;
    btn.setAttribute('aria-label', `Video aspect ratio ${a.label}`);
    btn.addEventListener('click', () => {
      currentAspect = a.id;
      Object.values(aspectButtons).forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      callbacks.onAspectChange?.(a.id);
    });
    aspectButtons[a.id] = btn;
    aspectRow.appendChild(btn);
  });
  videoSection.appendChild(aspectRow);

  const subToggleLabel = document.createElement('label');
  subToggleLabel.className = 'talk-checkbox-row';
  const subCheckbox = document.createElement('input');
  subCheckbox.type = 'checkbox';
  subCheckbox.checked = true;
  const subText = document.createElement('span');
  subText.textContent = 'Burn subtitles into exported video';
  subToggleLabel.appendChild(subCheckbox);
  subToggleLabel.appendChild(subText);
  videoSection.appendChild(subToggleLabel);

  videoView.appendChild(videoSection);

  // 6. Primary Actions
  const actionSection = document.createElement('section');
  actionSection.className = 'ui-section talk-section';

  const primaryRow = document.createElement('div');
  primaryRow.className = 'talk-primary-actions';

  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'action-btn talk-preview-btn';
  previewBtn.textContent = 'Speak Preview';

  const recordBtn = document.createElement('button');
  recordBtn.type = 'button';
  recordBtn.className = 'action-btn talk-record-btn';
  recordBtn.textContent = 'Create Talking Video';

  primaryRow.appendChild(previewBtn);
  primaryRow.appendChild(recordBtn);
  actionSection.appendChild(primaryRow);

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'action-btn talk-stop-btn';
  stopBtn.textContent = 'Stop';
  stopBtn.style.display = 'none';
  actionSection.appendChild(stopBtn);

  const statusBox = document.createElement('div');
  statusBox.className = 'talk-status-box';
  statusBox.setAttribute('role', 'status');
  statusBox.setAttribute('aria-live', 'polite');
  statusBox.style.display = 'none';
  actionSection.appendChild(statusBox);

  videoView.appendChild(actionSection);

  // 7. Video Result Preview & Download Card
  const resultCard = document.createElement('section');
  resultCard.className = 'ui-section talk-result-card';
  resultCard.style.display = 'none';

  const resultTitle = document.createElement('div');
  resultTitle.className = 'ui-section-title';
  resultTitle.textContent = 'Talking Video Ready';
  resultCard.appendChild(resultTitle);

  const videoPlayer = document.createElement('video');
  videoPlayer.className = 'talk-video-player';
  videoPlayer.controls = true;
  videoPlayer.playsInline = true;
  videoPlayer.preload = 'metadata';
  videoPlayer.setAttribute('aria-label', 'Recorded talking video preview');
  resultCard.appendChild(videoPlayer);

  const resultActions = document.createElement('div');
  resultActions.className = 'action-row';

  const downloadLink = document.createElement('a');
  downloadLink.className = 'action-btn talk-download-btn';
  downloadLink.textContent = 'Download Video';
  downloadLink.download = 'mochi-puff-talking.webm';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'action-btn';
  clearBtn.textContent = 'Clear';
  clearBtn.addEventListener('click', () => {
    if (currentVideoUrl) {
      URL.revokeObjectURL(currentVideoUrl);
      currentVideoUrl = null;
    }
    videoPlayer.removeAttribute('src');
    videoPlayer.load();
    resultCard.style.display = 'none';
    document.body.setAttribute('data-video-ready', 'false');
  });

  resultActions.appendChild(downloadLink);
  resultActions.appendChild(clearBtn);
  resultCard.appendChild(resultActions);

  videoView.appendChild(resultCard);

  function setStatus(msg: string, type: 'info' | 'error' | 'success' = 'info') {
    if (!msg) {
      statusBox.style.display = 'none';
      statusBox.textContent = '';
      return;
    }
    statusBox.style.display = 'block';
    statusBox.textContent = msg;
    statusBox.className = `talk-status-box is-${type}`;
  }

  function setBusyState(busy: boolean, canStop = false) {
    isBusy = busy;
    previewBtn.disabled = busy;
    recordBtn.disabled = busy;
    aiWriteBtn.disabled = busy;
    stopBtn.style.display = canStop ? 'block' : 'none';
  }

  // Event Handlers (Talking Video)
  aiWriteBtn.addEventListener('click', async () => {
    const topic = topicInput.value.trim() || 'แนะนำตัวแบบน่ารักๆ';
    const hasThai = /[\u0E00-\u0E7F]/.test(topic);
    setStatus('Writing script with AI...', 'info');
    setBusyState(true, false);
    try {
      const script = await callbacks.onGenerateScript(topic, hasThai ? 'th' : 'en', 'cute and cheerful');
      scriptTextarea.value = script;
      updateCharCount();
      setStatus('Script ready! Click Speak Preview or Create Talking Video.', 'success');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to write script.', 'error');
    } finally {
      setBusyState(false, false);
    }
  });

  micBtn.addEventListener('click', async () => {
    if (!isMicRecording) {
      try {
        await callbacks.onStartMic();
        isMicRecording = true;
        micBtn.textContent = 'Stop Mic';
        micBtn.classList.add('active');
        setStatus('Recording microphone... Speak now.', 'info');
      } catch (err) {
        setStatus(err instanceof Error ? err.message : 'Microphone access denied.', 'error');
      }
    } else {
      try {
        const dur = await callbacks.onStopMic();
        isMicRecording = false;
        micBtn.textContent = 'Record Mic';
        micBtn.classList.remove('active');
        customAudioBadge.textContent = `Mic clip ready (${dur.toFixed(1)}s)`;
        setStatus('Voice clip recorded! Ready to preview or export video.', 'success');
      } catch (err) {
        isMicRecording = false;
        micBtn.textContent = 'Record Mic';
        micBtn.classList.remove('active');
        setStatus(err instanceof Error ? err.message : 'Could not save microphone audio.', 'error');
      }
    }
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    setStatus('Decoding uploaded audio...', 'info');
    try {
      const dur = await callbacks.onUploadAudio(file);
      customAudioBadge.textContent = `${file.name} (${dur.toFixed(1)}s)`;
      setStatus('Audio loaded! Ready to preview or export video.', 'success');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Unsupported audio file.', 'error');
    }
  });

  previewBtn.addEventListener('click', async () => {
    const check = validateTalkingScript(scriptTextarea.value);
    if (!useCustomAudio && !check.valid) {
      setStatus(check.error || 'Please enter a script.', 'error');
      return;
    }
    setBusyState(true, true);
    setStatus(useCustomAudio ? 'Playing voice preview...' : 'Generating AI voice...', 'info');
    try {
      await callbacks.onPreviewSpeak({
        useCustomAudio,
        text: check.text || scriptTextarea.value.trim(),
        voiceName: voiceSelect.value,
        style: moodSelect.value as SpeakingMood,
      });
      setStatus('Mochi-Puff is speaking!', 'success');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Could not play speech.', 'error');
      setBusyState(false, false);
    }
  });

  recordBtn.addEventListener('click', async () => {
    const check = validateTalkingScript(scriptTextarea.value);
    if (!useCustomAudio && !check.valid) {
      setStatus(check.error || 'Please enter a script.', 'error');
      return;
    }
    setBusyState(true, true);
    document.body.setAttribute('data-recording', 'true');
    setStatus(useCustomAudio ? 'Recording talking video...' : 'Generating AI voice & recording video...', 'info');
    try {
      const result = await callbacks.onRecordVideo({
        useCustomAudio,
        text: check.text || scriptTextarea.value.trim(),
        voiceName: voiceSelect.value,
        style: moodSelect.value as SpeakingMood,
        aspect: currentAspect,
        includeSubtitles: subCheckbox.checked,
      });

      if (currentVideoUrl) {
        URL.revokeObjectURL(currentVideoUrl);
      }
      currentVideoUrl = result.url;
      videoPlayer.preload = 'auto';
      videoPlayer.src = result.url;
      videoPlayer.load();
      downloadLink.href = result.url;
      downloadLink.download = `mochi-puff-talking-${currentAspect.replace(':', 'x')}.${result.extension}`;
      resultCard.style.display = 'block';
      document.body.setAttribute('data-video-ready', 'true');
      setStatus(`Video ready (${result.durationSec}s)! Preview or download below.`, 'success');
      resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Video recording failed.', 'error');
    } finally {
      document.body.setAttribute('data-recording', 'false');
      setBusyState(false, false);
    }
  });

  stopBtn.addEventListener('click', () => {
    callbacks.onStop();
    document.body.setAttribute('data-recording', 'false');
    setBusyState(false, false);
    setStatus('Stopped.', 'info');
  });

  document.body.setAttribute('data-speaking', 'false');
  document.body.setAttribute('data-recording', 'false');
  document.body.setAttribute('data-video-ready', 'false');
  document.body.setAttribute('data-qa-count', '0');

  return {
    notifyPlaybackFinished() {
      if (activeStudioMode === 'qa') {
        setQaStatus('Finished speaking.', 'info');
      }
      if (isBusy && document.body.getAttribute('data-recording') !== 'true') {
        setBusyState(false, false);
        setStatus('Preview finished.', 'info');
      }
    },
    setRecordingProgress(elapsedSec: number, totalSec: number) {
      if (document.body.getAttribute('data-recording') === 'true') {
        setStatus(`Recording talking video... ${elapsedSec.toFixed(1)}s / ${totalSec.toFixed(1)}s`, 'info');
      }
    },
  };
}

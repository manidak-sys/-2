import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_KNOWLEDGE_DOCS,
  buildGroundedContext,
  parseQaResponseJson,
  validateQaInput,
} from './qaKnowledge';

test('validateQaInput rejects empty questions or missing reference docs', () => {
  assert.equal(validateQaInput('', DEFAULT_KNOWLEDGE_DOCS).valid, false);
  assert.equal(validateQaInput('สอบวันไหน?', []).valid, false);
  assert.equal(
    validateQaInput('สอบวันไหน?', [{ title: 'Empty', content: '   ' }]).valid,
    false
  );

  const ok = validateQaInput('  สอบกลางภาควันไหนครับ?  ', DEFAULT_KNOWLEDGE_DOCS);
  assert.equal(ok.valid, true);
  assert.equal(ok.question, 'สอบกลางภาควันไหนครับ?');
});

test('buildGroundedContext formats docs and prioritizes matching sections when truncated', () => {
  const full = buildGroundedContext(DEFAULT_KNOWLEDGE_DOCS, 'สอบกลางภาค');
  assert.ok(full.includes('คู่มือรายวิชา'));
  assert.ok(full.includes('10 ตุลาคม 2569'));

  const largeDocs = [
    {
      title: 'Doc A',
      content: [
        'ข้อมูลทั่วไปเกี่ยวกับห้องสมุดเปิดให้บริการเวลา 08:00 - 20:00 น. ทุกวันจันทร์ถึงศุกร์',
        'ข้อมูลอื่นๆ ' + 'ก'.repeat(400),
        'กำหนดการส่งโปรเจกต์ปลายภาค: วันที่ 20 ธันวาคม 2569 ก่อนเวลา 17:00 น.',
      ].join('\n'),
    },
  ];
  const compact = buildGroundedContext(largeDocs, 'ส่งโปรเจกต์วันไหน', 260);
  assert.ok(compact.includes('20 ธันวาคม 2569'));
});

test('parseQaResponseJson parses structured JSON and handles fallback cleanly', () => {
  const jsonPayload = JSON.stringify({
    answer: 'สอบกลางภาควันเสาร์ที่ 10 ตุลาคม 2569 เวลา 09:00 - 12:00 น.',
    spokenAnswer: 'สอบกลางภาควันเสาร์ที่ 10 ตุลาคม เวลาเก้าโมงถึงเที่ยงครับ',
    grounded: true,
    citations: [
      {
        docTitle: 'คู่มือรายวิชา',
        quote: 'วันสอบกลางภาค: วันเสาร์ที่ 10 ตุลาคม 2569 เวลา 09:00 - 12:00 น.',
      },
    ],
  });
  const parsed = parseQaResponseJson(jsonPayload);
  assert.equal(parsed.grounded, true);
  assert.equal(parsed.citations.length, 1);
  assert.ok(parsed.spokenAnswer.includes('10 ตุลาคม'));

  const plain = parseQaResponseJson('ไม่พบข้อมูลนี้ในเอกสารที่ส่งให้ครับ');
  assert.equal(plain.answer, 'ไม่พบข้อมูลนี้ในเอกสารที่ส่งให้ครับ');
});

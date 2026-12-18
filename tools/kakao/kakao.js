#!/usr/bin/env node
// 카카오톡 대화 내보내기 → PMPia 회의록(구분: 카카오톡) 등록 도구. 외부 패키지 없음 (Node 22+)
//
//   node kakao.js parse   <내보내기.txt|csv> [--from 2026-11-01] [--to 2026-11-30] [--out 메시지.txt]
//   node kakao.js context [--project 이름] [--n 5]        PMPia 기존 회의록 · 투입인력 (작성 스타일 참고용)
//   node kakao.js push    <초안.json> [--dry]             회의록 등록 (같은 id 는 갱신)
//
// 접속 정보: 이 폴더의 .env (PMPIA_URL, PMPIA_USER, PMPIA_PASSWORD) — 커밋 금지
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KAKAO_TYPE = '카카오톡';
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : def; };
const pos = args.filter((a, i) => i > 0 && !a.startsWith('--') && !(args[i - 1] || '').startsWith('--'));
const die = msg => { console.error('오류: ' + msg); process.exit(1); };
const pad = n => String(n).padStart(2, '0');

// ------------------------------------------------------------
// 1. 내보내기 파일 읽기
// ------------------------------------------------------------
// 지원 형식
//  PC(Windows) :  --------------- 2026년 11월 20일 금요일 ---------------
//                 [홍길동] [오후 3:12] 메시지
//  모바일      :  2026년 11월 20일 오후 3:12, 홍길동 : 메시지   /  2026. 11. 20. 오후 3:12, 홍길동 : 메시지
//  CSV(Mac 등) :  Date,User,Message  →  2026-11-20 15:12:00,"홍길동","메시지"
function to24(ampm, h, m) {
  h = Number(h);
  if (ampm === '오후' && h < 12) h += 12;
  if (ampm === '오전' && h === 12) h = 0;
  return `${pad(h)}:${pad(m)}`;
}
function parseCsvLine(text) {   // 따옴표 안 줄바꿈까지 처리
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
function parseExport(file) {
  let text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const msgs = [];
  let room = '';
  const head = text.split('\n', 3);
  const rm = /^(.+?) 님과 카카오톡 대화$/.exec(head[0] || '') || /^(.+?) 카카오톡 대화$/.exec(head[0] || '');
  if (rm) room = rm[1].trim();

  if (/^Date,User,Message/i.test(text)) {
    parseCsvLine(text).slice(1).forEach(r => {
      const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(r[0] || '');
      if (m) msgs.push({ date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}`, sender: (r[1] || '').trim(), text: r.slice(2).join(',') });
    });
    return { room, msgs };
  }

  const PC_DAY = /^-{3,}\s*(\d{4})년 (\d{1,2})월 (\d{1,2})일.*-{3,}\s*$/;
  const PC_MSG = /^\[(.+?)\] \[(오전|오후) (\d{1,2}):(\d{2})\] ?(.*)$/;
  const MO_MSG = /^(\d{4})(?:년 |\. )(\d{1,2})(?:월 |\. )(\d{1,2})(?:일|\.)\s+(오전|오후) (\d{1,2}):(\d{2}),? (.+?) : (.*)$/;
  const MO_SYS = /^(\d{4})(?:년 |\. )(\d{1,2})(?:월 |\. )(\d{1,2})(?:일|\.)\s+(오전|오후) (\d{1,2}):(\d{2}),? (.*)$/;
  const MO_DAY = /^(\d{4})(?:년 |\. )(\d{1,2})(?:월 |\. )(\d{1,2})(?:일|\.)\s*(?:[월화수목금토일]요일)?\s*$/;
  let day = '', last = null;
  for (const line of text.split('\n')) {
    let m;
    if ((m = PC_DAY.exec(line))) { day = `${m[1]}-${pad(m[2])}-${pad(m[3])}`; last = null; continue; }
    if ((m = PC_MSG.exec(line)) && day) { last = { date: day, time: to24(m[2], m[3], m[4]), sender: m[1].trim(), text: m[5] }; msgs.push(last); continue; }
    if ((m = MO_MSG.exec(line))) { last = { date: `${m[1]}-${pad(m[2])}-${pad(m[3])}`, time: to24(m[4], m[5], m[6]), sender: m[7].trim(), text: m[8] }; msgs.push(last); continue; }
    if ((m = MO_DAY.exec(line))) { last = null; continue; }
    if ((m = MO_SYS.exec(line))) { last = null; continue; }   // 입장 · 퇴장 등 시스템 메시지
    if (/님이 (들어왔습니다|나갔습니다|.*초대했습니다|.*내보냈습니다)\.?$|^채팅방 관리자가 /.test(line)) { last = null; continue; }
    if (last) last.text += '\n' + line;   // 여러 줄 메시지
  }
  msgs.forEach(x => { x.text = x.text.replace(/\s+$/, ''); });
  return { room, msgs };
}
const MEDIA = /^(사진|동영상|이모티콘|파일: .+|사진 \d+장|삭제된 메시지입니다\.?)$/;

function cmdParse() {
  const file = pos[0];
  if (!file || !fs.existsSync(file)) die('내보내기 파일 경로를 주세요.');
  const { room, msgs } = parseExport(file);
  if (!msgs.length) die('메시지를 읽지 못했습니다. 카카오톡 내보내기 원본(.txt/.csv)인지 확인하세요.');
  const from = opt('from', ''), to = opt('to', '');
  const sel = msgs.filter(x => (!from || x.date >= from) && (!to || x.date <= to));
  const byDay = new Map();
  sel.forEach(x => { if (!byDay.has(x.date)) byDay.set(x.date, []); byDay.get(x.date).push(x); });
  const out = [];
  out.push(`# 대화방: ${room || '(이름 없음)'} · 파일 ${path.basename(file)}`);
  out.push(`# 전체 ${msgs.length}건 (${msgs[0].date} ~ ${msgs[msgs.length - 1].date}) · 선택 ${sel.length}건 · ${byDay.size}일`);
  for (const [d, list] of byDay) {
    const senders = [...new Set(list.map(x => x.sender))];
    out.push('', `## ${d} · ${list[0].time}~${list[list.length - 1].time} · ${list.length}건 · 참여: ${senders.join(', ')}`);
    list.forEach(x => out.push(`${x.time} ${x.sender}: ${MEDIA.test(x.text.trim()) ? '[' + x.text.trim() + ']' : x.text.replace(/\n/g, '\n      ')}`));
  }
  const res = out.join('\n') + '\n';
  const o = opt('out', '');
  if (o) { fs.writeFileSync(o, res, 'utf8'); console.log(`${o} 저장 · ${sel.length}건 · ${byDay.size}일`); }
  else process.stdout.write(res);
}

// ------------------------------------------------------------
// 2. PMPia API
// ------------------------------------------------------------
function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (fs.existsSync(f)) process.loadEnvFile(f);
  const base = (process.env.PMPIA_URL || '').replace(/\/+$/, '');
  if (!base || !process.env.PMPIA_USER || !process.env.PMPIA_PASSWORD) die(`접속 정보가 없습니다. ${f} 에 PMPIA_URL, PMPIA_USER, PMPIA_PASSWORD 를 적어 주세요. (.env.example 참고)`);
  return base;
}
let BASE = '', COOKIE = '';
async function api(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-PMPIA': '1', ...(COOKIE ? { Cookie: COOKIE } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const sc = r.headers.get('set-cookie');
  if (sc) { const m = /(pmpia_sid|__session)=([^;]*)/.exec(sc); if (m) COOKIE = m[1] + '=' + m[2]; }   // __session = Firebase Hosting 판
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch (e) { /* 본문이 JSON 이 아님 */ }
  if (!r.ok) die(`${method} ${p} → ${r.status} ${(j && (j.error || j.message)) || t.slice(0, 200)}`);
  return j;
}
async function login() {
  BASE = loadEnv();
  await api('POST', '/api/login', { username: process.env.PMPIA_USER, password: process.env.PMPIA_PASSWORD });
}
async function logout() { try { await api('POST', '/api/logout'); } catch (e) { /* 무시 */ } }
async function loadAll() {
  const d = await api('GET', '/api/data');
  return d.records.filter(r => !r.deleted && r.data);
}
function pickProject(recs, name) {
  const ps = recs.filter(r => r.kind === 'project');
  const label = p => p.data.name || p.data.title || p.id;
  name = name || process.env.PMPIA_PROJECT || '';
  if (!name) die('프로젝트를 정해 주세요 (--project 이름 또는 .env 의 PMPIA_PROJECT). 목록: ' + ps.map(label).join(' / '));
  const hit = ps.filter(p => p.id === name || label(p) === name);
  const part = hit.length ? hit : ps.filter(p => label(p).includes(name));
  if (part.length !== 1) die(`프로젝트 "${name}" ${part.length ? '가 여러 개입니다: ' + part.map(label).join(' / ') : '를 찾지 못했습니다. 목록: ' + ps.map(label).join(' / ')}`);
  return { id: part[0].id, name: label(part[0]) };
}

async function cmdContext() {
  await login();
  try {
    const recs = await loadAll();
    const proj = pickProject(recs, opt('project', ''));
    const inP = k => recs.filter(r => r.kind === k && r.projectId === proj.id).map(r => r.data);
    const meetings = inP('meeting').sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const members = inP('member');
    const n = Number(opt('n', 5)) || 5;
    const kakao = meetings.filter(m => m.type === KAKAO_TYPE);
    const normal = meetings.filter(m => m.type !== KAKAO_TYPE);
    const show = m => JSON.stringify({ id: m.id, date: m.date, startTime: m.startTime, endTime: m.endTime, type: m.type, title: m.title, place: m.place,
      externalAttendees: m.externalAttendees, attendees: m.attendees, agenda: m.agenda, decisions: m.decisions, content: m.content,
      actions: (m.actions || []).map(a => ({ text: a.text, detail: a.detail, owner: a.owner, requester: a.requester, reqDate: a.reqDate, due: a.due, status: a.status })) }, null, 1);
    console.log(`# 프로젝트: ${proj.name} (${proj.id})`);
    console.log(`# 회의록 ${meetings.length}건 (카카오톡 ${kakao.length}건)`);
    console.log(`# 투입인력: ${members.map(m => [m.name, m.role || m.position, m.company || m.org].filter(Boolean).join('/')).join(', ') || '-'}`);
    console.log(`# 등록된 카카오톡 회의록 날짜: ${kakao.map(m => m.date).join(', ') || '-'}`);
    console.log(`\n## 최근 회의록 ${Math.min(n, normal.length)}건 (작성 스타일 참고)`);
    normal.slice(0, n).forEach(m => console.log(show(m)));
    if (kakao.length) { console.log(`\n## 최근 카카오톡 회의록 ${Math.min(n, kakao.length)}건`); kakao.slice(0, n).forEach(m => console.log(show(m))); }
  } finally { await logout(); }
}

// ------------------------------------------------------------
// 3. 등록
// ------------------------------------------------------------
// 초안 형식: { "project": "프로젝트명", "meetings": [ { date, startTime, endTime, title, place, externalAttendees, attendees,
//              agenda, decisions, content, actions: [ { text, detail, owner, requester, reqDate, due, status } ] } ] }
// id 를 비우면 kakao_<프로젝트>_<날짜>[_n] 로 정해서, 같은 날짜를 다시 올리면 새로 만들지 않고 갱신
// "weekOf": "YYYY-MM-DD"(월요일) 를 주면 주간 1건(kakao_<프로젝트>_w<월요일>)으로 올리고, 그 주의 일별 카톡 회의록은 합친 뒤 삭제
const FIELDS = ['date', 'startTime', 'endTime', 'title', 'place', 'externalAttendees', 'attendees', 'agenda', 'decisions', 'content'];
const uid = () => 'id_' + crypto.randomBytes(5).toString('hex') + Date.now().toString(36);
function mergeActions(next, prev) {
  const old = new Map((prev || []).map(a => [String(a.text || '').trim(), a]));
  return (next || []).filter(a => String(a.text || '').trim()).map(a => {
    const o = old.get(String(a.text).trim());
    const status = o ? o.status : (a.status || '대기');   // 사람이 바꾼 상태 · 완료일 · 연결 이슈는 유지
    return {
      id: o ? o.id : uid(), text: String(a.text).trim(), detail: a.detail || '', owner: a.owner || '', requester: a.requester || '',
      reqDate: a.reqDate || '', due: a.due || '', status, done: status === '완료', doneDate: o ? (o.doneDate || '') : '', issueId: o ? (o.issueId || '') : ''
    };
  });
}
async function cmdPush() {
  const file = pos[0];
  if (!file || !fs.existsSync(file)) die('초안 JSON 파일 경로를 주세요.');
  const draft = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const list = Array.isArray(draft) ? draft : draft.meetings;
  if (!Array.isArray(list) || !list.length) die('초안에 meetings 가 없습니다.');
  list.forEach((m, i) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(m.date || '')) die(`${i + 1}번째 회의록: date(YYYY-MM-DD)가 없습니다.`);
    if (!String(m.title || '').trim()) die(`${i + 1}번째 회의록: title 이 없습니다.`);
  });
  const dry = !!opt('dry', false);
  await login();
  try {
    const recs = await loadAll();
    const proj = pickProject(recs, opt('project', '') || draft.project);
    const pkey = proj.id.replace(/[^A-Za-z0-9]/g, '').slice(-12);
    const byId = new Map(recs.filter(r => r.kind === 'meeting').map(r => [r.id, r]));
    const used = new Map();
    const ops = [], lines = [];
    const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
    for (const m of list) {
      // 주간 정리: weekOf(그 주 월요일) → id kakao_<프로젝트>_w<월요일>, 같은 주의 일별 카톡 회의록은 합치고 삭제
      if (m.weekOf && !/^\d{4}-\d{2}-\d{2}$/.test(m.weekOf)) die(`weekOf 는 YYYY-MM-DD (월요일) 형식이어야 합니다: ${m.weekOf}`);
      let id = m.id || (m.weekOf ? `kakao_${pkey}_w${m.weekOf.replace(/-/g, '')}` : '');
      if (!id) {
        const n = (used.get(m.date) || 0) + 1; used.set(m.date, n);
        id = `kakao_${pkey}_${m.date.replace(/-/g, '')}${n > 1 ? '_' + n : ''}`;
      }
      const cur = byId.get(id);
      if (cur && cur.projectId !== proj.id) die(`${id} 는 다른 프로젝트의 회의록입니다.`);
      const daily = new RegExp(`^kakao_${pkey}_\\d{8}(_\\d+)?$`);
      const replaced = m.weekOf ? [...byId.values()].filter(r => r.projectId === proj.id && r.id !== id && daily.test(r.id)
        && r.data.date >= m.weekOf && r.data.date <= addDays(m.weekOf, 6)) : [];
      const prev = cur ? cur.data : {};
      const data = { ...prev, id, type: KAKAO_TYPE };
      FIELDS.forEach(k => { if (m[k] !== undefined) data[k] = String(m[k] ?? ''); });
      if (!data.place) data.place = '카카오톡 단톡방';
      // 합치는 일별 회의록의 조치사항 상태 · 완료일도 같은 조치명이면 이어받음
      data.actions = mergeActions(m.actions, [...replaced.flatMap(r => r.data.actions || []), ...(prev.actions || [])]);
      ops.push({ op: 'put', kind: 'meeting', id, projectId: proj.id, baseVersion: cur ? cur.version : 0, data });
      lines.push(`${cur ? '갱신' : '신규'}  ${data.date} ${data.startTime || ''}~${data.endTime || ''}  ${data.title}  · 조치사항 ${data.actions.length}건  (${id})`);
      replaced.forEach(r => {
        ops.push({ op: 'del', kind: 'meeting', id: r.id, baseVersion: r.version });
        lines.push(`  └ 합치고 삭제  ${r.data.date}  ${r.data.title}  (${r.id})`);
      });
    }
    console.log(`# 프로젝트: ${proj.name}`);
    lines.forEach(l => console.log(l));
    if (dry) { console.log('\n(--dry: 등록하지 않음)'); return; }
    const res = await api('POST', '/api/sync', { ops });
    const bad = (res.results || []).filter(r => !r || !r.ok);
    if (bad.length) die('일부 저장 실패: ' + bad.map(b => `${b && b.id}: ${b && b.error}`).join(', '));
    console.log(`\n${ops.length}건 저장 완료 → ${BASE}`);
  } finally { await logout(); }
}

(async () => {
  if (cmd === 'parse') return cmdParse();
  if (cmd === 'context') return cmdContext();
  if (cmd === 'push') return cmdPush();
  console.log('사용법: node kakao.js parse <파일> [--from 날짜] [--to 날짜] [--out 파일] | context [--project 이름] | push <초안.json> [--dry]');
})().catch(e => die(e && e.message || String(e)));

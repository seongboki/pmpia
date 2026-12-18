#!/usr/bin/env node
// PMPia 데이터 내보내기 (지금 운영 서버 → Firebase · Cloud Run 이전용). 외부 패키지 없음 (Node 22.13+)
//
//   node tools/firebase/export-data.js [--data <data 폴더>] [--out <내보낼 폴더>] [--public-url https://새주소] [--no-mail]
//
//  - 서버가 켜진 채로 돌려도 됨: DB 는 VACUUM INTO 로 일관된 한 파일(seed/pmpia.db)로 뜸 (로그인 세션은 지움)
//  - 첨부 파일(data/files)은 복사하지 않고 개수 · 크기만 셈 → gcloud storage rsync 로 버킷에 바로 올림 (docs/firebase-이전.md 4절)
//  - --public-url: 사본 DB 의 메일 설정 '접속 주소'(비밀번호 찾기 메일 링크)를 새 주소로 바꿈. 원본 DB 는 건드리지 않음
//  - --no-mail: 사본에서 메일(SMTP) 설정을 비움 (서버 · 계정 · 비밀번호 · 보내는 주소). 접속 주소만 남김 → 새 환경 관리자가 화면에서 넣음
//  - inventory.json: 사용자 · 프로젝트 · 레코드 · 첨부 · 설정 요약 (비밀번호 · 메일 비밀번호는 넣지 않음). 옮긴 뒤 같은 명령으로 비교
'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATA = path.resolve(opt('data', path.join(__dirname, '..', '..', 'data')));
const OUT = path.resolve(opt('out', path.join(process.cwd(), 'pmpia-export')));
const NEW_URL = opt('public-url', '');
const NO_MAIL = args.includes('--no-mail');
if (NEW_URL && !/^https?:\/\/[A-Za-z0-9.:-]+$/.test(NEW_URL)) { console.error('--public-url 은 https://pmpia.example.com 처럼 넣으세요 (끝에 / 없이).'); process.exit(1); }
const dbFile = path.join(DATA, 'pmpia.db');
if (!fs.existsSync(dbFile)) { console.error('DB 가 없습니다: ' + dbFile); process.exit(1); }

fs.mkdirSync(path.join(OUT, 'seed'), { recursive: true });
const seed = path.join(OUT, 'seed', 'pmpia.db');
try { fs.unlinkSync(seed); } catch (e) { /* 없음 */ }

const src = new DatabaseSync(dbFile);
src.exec('PRAGMA busy_timeout = 10000');
src.exec(`VACUUM INTO '${seed.replace(/'/g, "''")}'`);
src.close();

const db = new DatabaseSync(seed);
db.exec('DELETE FROM sessions');   // 로그인 세션은 옮기지 않음 (새 환경에서 다시 로그인)
try { db.exec('DELETE FROM password_resets'); } catch (e) { /* 표 없음 */ }   // 옛 주소로 나간 비밀번호 재설정 링크는 무효
let urlChange = null;
if (NO_MAIL) {
  try { const r = db.prepare("SELECT value FROM app_settings WHERE key = 'mail'").get(); if (r) { const m = JSON.parse(r.value); db.prepare("UPDATE app_settings SET value = ? WHERE key = 'mail'").run(JSON.stringify({ host: '', port: 587, user: '', pass: '', fromName: 'PMPia', fromAddr: '', publicUrl: m.publicUrl || '' })); } } catch (e) { /* 메일 설정 없음 */ }
}
if (NEW_URL) {
  let m = null; try { const r = db.prepare("SELECT value FROM app_settings WHERE key = 'mail'").get(); m = r ? JSON.parse(r.value) : null; } catch (e) { m = null; }
  urlChange = { from: m ? (m.publicUrl || '') : '(메일 설정 없음)', to: NEW_URL };
  if (m) { m.publicUrl = NEW_URL; db.prepare("UPDATE app_settings SET value = ? WHERE key = 'mail'").run(JSON.stringify(m)); }
  else db.prepare("INSERT INTO app_settings (key, value) VALUES ('mail', ?)").run(JSON.stringify({ host: '', port: 587, user: '', pass: '', fromName: 'PMPia', fromAddr: '', publicUrl: NEW_URL }));
}
const one = (sql, ...a) => { try { return db.prepare(sql).get(...a); } catch (e) { return null; } };
const all = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch (e) { return []; } };
const tables = all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(r => r.name);
const rowCounts = Object.fromEntries(tables.map(t => [t, (one(`SELECT COUNT(*) AS n FROM "${t}"`) || {}).n]));
const settings = all('SELECT key, value FROM app_settings').map(r => {
  if (r.key !== 'mail') return { key: r.key, bytes: r.value.length };
  let m = {}; try { m = JSON.parse(r.value); } catch (e) { /* 무시 */ }
  return { key: 'mail', host: m.host || '', port: m.port || '', user: m.user || '', fromAddr: m.fromAddr || '', publicUrl: m.publicUrl || '', hasPass: !!m.pass };
});
db.exec('VACUUM');
db.close();

let fileCount = 0, fileBytes = 0, partFiles = 0;
const fdir = path.join(DATA, 'files');
if (fs.existsSync(fdir)) for (const f of fs.readdirSync(fdir)) {
  const st = fs.statSync(path.join(fdir, f));
  if (!st.isFile()) continue;
  if (f.endsWith('.part')) { partFiles++; continue; }
  fileCount++; fileBytes += st.size;
}
const chk = new DatabaseSync(seed, { readOnly: true });
const dbFiles = (() => { try { return chk.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS s FROM files').get(); } catch (e) { return null; } })();
const kinds = (() => { try { return chk.prepare('SELECT kind, COUNT(*) AS n FROM records WHERE deleted = 0 GROUP BY kind ORDER BY kind').all(); } catch (e) { return []; } })();
const users = (() => { try { return chk.prepare('SELECT COUNT(*) AS n, SUM(active) AS active, SUM(pending) AS pending FROM users').get(); } catch (e) { return null; } })();
const integrity = chk.prepare('PRAGMA integrity_check').get();
chk.close();

const inv = {
  exportedAt: new Date().toISOString(),
  node: process.version,
  dataDir: DATA,
  seedDb: { path: seed, bytes: fs.statSync(seed).size, integrity: Object.values(integrity)[0] },
  tables: rowCounts,
  users,
  recordsByKind: kinds,
  attachments: { onDisk: { count: fileCount, bytes: fileBytes, leftoverPart: partFiles }, inDb: dbFiles },
  settings,
  publicUrlChange: urlChange,
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('PMPIA_') && !/PASSWORD/.test(k)))
};
fs.writeFileSync(path.join(OUT, 'inventory.json'), JSON.stringify(inv, null, 2));
console.log(JSON.stringify(inv, null, 2));
console.log(`\n완료: ${OUT}\n  seed/pmpia.db  → gs://<버킷>/seed/pmpia.db\n  ${fdir}  → gs://<버킷>/files/ (gcloud storage rsync)`);

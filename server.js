'use strict';
/* ============================================================
   PMPia Server
   - 의존성 없음: Node.js 22.13+ 내장 node:sqlite / node:http 사용
   - 프로그램: server.js + public/   |   DB: data/pmpia.db
   ============================================================ */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PMPIA_PORT || 8080);
const HOST = process.env.PMPIA_HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.PMPIA_DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_HOURS = Number(process.env.PMPIA_SESSION_HOURS || 12);
// [KISA 2026-11-26] 미사용 세션 만료 (분, 0 = 끔): 키보드 · 마우스 입력 없이 이 시간이 지나면 로그아웃
const IDLE_MINUTES = (v => (v == null || v === '' || !Number.isFinite(Number(v)) ? 30 : Math.max(0, Number(v))))(process.env.PMPIA_IDLE_MINUTES);
const SECURE_COOKIE = process.env.PMPIA_SECURE_COOKIE === '1';
const TRUST_PROXY = process.env.PMPIA_TRUST_PROXY === '1';   // Cloudflare Tunnel 등 같은 PC 의 프록시가 알려 주는 실제 접속자 IP 사용
// [Firebase · Cloud Run] 다른 기계의 프록시(Google 프런트엔드 · Firebase Hosting) 뒤에서 돌 때: X-Forwarded-For 의 오른쪽에서 N 번째 = 실제 접속자
//  0(기본) = 끔 (지금 운영과 같음). Cloud Run 직접 = 1, Firebase Hosting → Cloud Run = 배포 뒤 접속 이력 IP 로 확인해서 정함 (docs/firebase-이전.md)
const PROXY_HOPS = Math.max(0, Math.floor(Number(process.env.PMPIA_PROXY_HOPS) || 0));
// 로그인 쿠키 이름. Firebase Hosting 은 '__session' 이외의 쿠키를 서버로 넘기지 않으므로 그때는 __session 으로 바꿈
const COOKIE_NAME = /^[A-Za-z0-9_]{1,40}$/.test(process.env.PMPIA_COOKIE_NAME || '') ? process.env.PMPIA_COOKIE_NAME : 'pmpia_sid';
// [사용자 의견 2026-11-26] 관리자 '비밀번호 초기화' 때 쓰는 기본 비밀번호 (다음 로그인에서 바로 바꾸게 함)
const RESET_PASSWORD = process.env.PMPIA_RESET_PASSWORD || 'Pmpia#2026!';
const ALLOW_SIGNUP = process.env.PMPIA_ALLOW_SIGNUP !== '0';   // 가입 신청 받기 (0 이면 끔)
const LOG_KEEP_DAYS = Math.max(0, Number(process.env.PMPIA_LOG_KEEP_DAYS) || 0);   // 이력 보관 일수 (0 = 무제한)
const MAX_BODY = 20 * 1024 * 1024;
const SMALL_BODY = 64 * 1024;   // 로그인 · 가입 · 비밀번호 변경 요청 최대 크기
const MAX_RECORD = 1024 * 1024;

const PROJECT_KINDS = ['wbs', 'detail', 'issue', 'fault', 'member', 'product', 'holiday', 'deliverable', 'risk', 'meeting',
                       'comment', 'baseline', 'budget', 'billing', 'requirement', 'event', 'action', 'training'];   // action: 조치사항 탭에서 직접 등록한 조치사항
const FINANCE_KINDS = ['budget', 'billing'];   // 계약·예산·기성: 관리자 / 프로젝트 PM 만
const CONTRACT_FIELDS = ['contractAmount', 'contractDate'];   // project 레코드 안의 계약정보: 관리자 / 프로젝트 PM 만
const MAX_FILE = Math.max(1, Number(process.env.PMPIA_MAX_FILE_MB) || 50) * 1024 * 1024;   // 첨부 파일 1개 최대 크기
const MAX_TOTAL = (Number(process.env.PMPIA_MAX_TOTAL_GB) > 0 ? Number(process.env.PMPIA_MAX_TOTAL_GB) : 20) * 1024 ** 3;   // 첨부 파일 전체 최대 크기
const BACKUP_KEEP = (v => (v == null || v === '' || !Number.isFinite(Number(v)) ? 14 : Math.max(0, Math.floor(Number(v)))))(process.env.PMPIA_BACKUP_KEEP);   // 자동 백업 보관 개수 (0 = 끔)
const GLOBAL_KINDS = ['project', 'codeGroup', 'code'];
const ALL_KINDS = new Set([...PROJECT_KINDS, ...GLOBAL_KINDS]);
const ID_RE = /^[A-Za-z0-9_\-]{1,80}$/;
const USERNAME_RE = /^[A-Za-z0-9_.\-]{2,32}$/;
// [사용자 의견 2026-11-26] 계정 역할: admin(관리자) · pm(프로젝트 관리자: 첫 화면 현황판 · 프로젝트 목록, 새 프로젝트 만들기) · user(사용자)
const normRole = r => (r === 'admin' || r === 'pm' || r === 'viewer' ? r : 'user');   // [r44 2026-12-10] viewer = 읽기 전용 계정

// ------------------------------------------------------------
// DB
// ------------------------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'pmpia.db'));
// [Firebase · Cloud Run] Litestream 이 DB 를 Cloud Storage 로 실시간 복제할 때: 체크포인트는 Litestream 이 맡음 (앱이 끼어들면 전체 스냅숏을 다시 뜸)
const LITESTREAM = process.env.PMPIA_LITESTREAM === '1';
if (LITESTREAM) db.exec('PRAGMA wal_autocheckpoint = 0');
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    active INTEGER NOT NULL DEFAULT 1,
    must_change_pw INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_login TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS records (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    project_id TEXT,
    data TEXT,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
  );
  CREATE INDEX IF NOT EXISTS idx_records_seq ON records(seq);
  CREATE INDEX IF NOT EXISTS idx_records_project ON records(project_id);
  CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT OR IGNORE INTO counters (name, value) VALUES ('seq', 0);
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    username TEXT,
    action TEXT NOT NULL,
    detail TEXT
  );
`);

// 기존 DB 업그레이드: 가입 신청(승인 대기) 컬럼
const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
if (!userCols.includes('pending')) db.exec('ALTER TABLE users ADD COLUMN pending INTEGER NOT NULL DEFAULT 0');
if (!userCols.includes('request_note')) db.exec('ALTER TABLE users ADD COLUMN request_note TEXT');
// 관리자가 지정한 사용자별 접근 프로젝트 (NULL = 제한 없음, JSON 배열 = 그 프로젝트만)
if (!userCols.includes('project_scope')) db.exec('ALTER TABLE users ADD COLUMN project_scope TEXT');
if (!userCols.includes('expires_on')) db.exec('ALTER TABLE users ADD COLUMN expires_on TEXT');
if (!userCols.includes('company')) db.exec('ALTER TABLE users ADD COLUMN company TEXT');   // [사용자 의견 2026-11-30] 소속 회사 (예: 에스넷)
if (!userCols.includes('email')) db.exec('ALTER TABLE users ADD COLUMN email TEXT');   // [사용자 의견 2026-11-30] 비밀번호 찾기 메일
// [사용자 의견 2026-11-30] 비밀번호 찾기: 재설정 링크 (토큰은 SHA-256 으로만 저장 · 30분 · 한 번만)
db.exec('CREATE TABLE IF NOT EXISTS password_resets (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, ip TEXT)');   // [사용자 의견 2026-11-27] 계정 사용 종료일 (YYYY-MM-DD, 그날까지 사용)
// [사용자 의견 2026-11-25] 개인 설정 (즐겨찾기 · 왼쪽 메뉴 순서) — 본인만 읽고 씀
if (!userCols.includes('prefs')) db.exec('ALTER TABLE users ADD COLUMN prefs TEXT');
// [사용자 의견 2026-11-26] 사용자 그룹: 구성원을 한 번에 넣고 빼고, 프로젝트 권한을 그룹 단위로 줌
db.exec(`
  CREATE TABLE IF NOT EXISTS user_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    note TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_group_members (
    group_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_user_group_members_user ON user_group_members(user_id);
`);
// [사용자 의견 2026-11-27] 그룹 관리자 (자기 그룹 구성원만 넣고 뺌)
if (!db.prepare('PRAGMA table_info(user_group_members)').all().some(c => c.name === 'is_manager')) db.exec('ALTER TABLE user_group_members ADD COLUMN is_manager INTEGER NOT NULL DEFAULT 0');
// [r45 2026-12-10] 그룹 기본 권한 · 그룹 안 사람별 권한 ('' = 그룹 권한을 따름)
if (!db.prepare('PRAGMA table_info(user_groups)').all().some(c => c.name === 'default_role')) db.exec("ALTER TABLE user_groups ADD COLUMN default_role TEXT NOT NULL DEFAULT '고객'");
if (!db.prepare('PRAGMA table_info(user_group_members)').all().some(c => c.name === 'role')) db.exec("ALTER TABLE user_group_members ADD COLUMN role TEXT NOT NULL DEFAULT ''");

// 변경 이력: 누가 / 언제 / 무엇을 / 어떻게 (수정은 칸별 이전값→새값, 추가·삭제는 내용 전체)
db.exec(`
  CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    username TEXT,
    display_name TEXT,
    action TEXT NOT NULL,
    kind TEXT NOT NULL,
    rec_id TEXT NOT NULL,
    project_id TEXT,
    label TEXT,
    changes TEXT,
    snapshot TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_history_rec ON history(kind, rec_id);
  CREATE INDEX IF NOT EXISTS idx_history_project ON history(project_id);
  CREATE INDEX IF NOT EXISTS idx_history_at ON history(at);
  CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    owner_kind TEXT,
    owner_id TEXT,
    name TEXT NOT NULL,
    size INTEGER,
    mime TEXT,
    uploaded_by TEXT,
    uploaded_name TEXT,
    uploaded_at TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    deleted_by TEXT,
    deleted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner_kind, owner_id);
  CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id);
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    username TEXT NOT NULL COLLATE NOCASE,
    type TEXT,
    project_id TEXT,
    rec_kind TEXT,
    rec_id TEXT,
    text TEXT,
    by_name TEXT,
    read INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(username, read);
  CREATE INDEX IF NOT EXISTS idx_notif_user_id ON notifications(username, id);
  CREATE INDEX IF NOT EXISTS idx_records_proj_kind ON records(project_id, kind, deleted);
  CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_todos_user ON todos(username);
`);
// [사용자 의견 2026-11-30] 보안 운영 설정 (관리자 › 보안 적용사항에서 켜고 끔 · 처음 값은 환경변수)
db.exec('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
const SEC_DEFAULTS = { pwPolicy: true, loginLock: true, idleMinutes: IDLE_MINUTES, signup: ALLOW_SIGNUP };
function normSec(v, base) {
  v = v && typeof v === 'object' ? v : {};
  const b = k => (typeof v[k] === 'boolean' ? v[k] : base[k]);
  const n = Number(v.idleMinutes);
  return { pwPolicy: b('pwPolicy'), loginLock: b('loginLock'), signup: b('signup'),
    idleMinutes: v.idleMinutes != null && v.idleMinutes !== '' && Number.isFinite(n) ? Math.min(1440, Math.max(0, Math.round(n))) : base.idleMinutes };
}
const SEC = { ...SEC_DEFAULTS };
try { const r = db.prepare("SELECT value FROM app_settings WHERE key = 'security'").get(); if (r) Object.assign(SEC, normSec(JSON.parse(r.value), SEC_DEFAULTS)); } catch (e) { /* 기본값 */ }
// [KISA 2026-11-26] 세션 마지막 사용 시각 (미사용 만료)
const sessCols = db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name);
if (!sessCols.includes('last_seen')) db.exec('ALTER TABLE sessions ADD COLUMN last_seen TEXT');
// [R5-묶음B] N1: 이력에 그 변경 뒤의 항목 버전을 기록 (다른 기기에서 받은 양식도 '받을 때 값'을 이력으로 되살려 칸 단위 비교)
const histCols = db.prepare('PRAGMA table_info(history)').all().map(c => c.name);
if (!histCols.includes('ver')) db.exec('ALTER TABLE history ADD COLUMN ver INTEGER');
// 기존 DB 업그레이드: 항목 · 프로젝트 삭제로 함께 숨긴 첨부는 그 삭제의 seq 를 기록 (직접 지운 첨부는 NULL)
const fileCols = db.prepare('PRAGMA table_info(files)').all().map(c => c.name);
if (!fileCols.includes('deleted_seq')) {
  db.exec('ALTER TABLE files ADD COLUMN deleted_seq INTEGER');
  // 이전 버전에서 함께 숨긴 첨부: 주인 항목이 같은 시각에 삭제된 것으로 찾음
  db.exec(`UPDATE files SET deleted_seq = (SELECT r.seq FROM records r WHERE r.kind = files.owner_kind AND r.id = files.owner_id
             AND r.deleted = 1 AND r.updated_at = files.deleted_at) WHERE deleted = 1`);
}
// 댓글 연쇄 삭제(cmtDeleteOwner)용 부분 인덱스 — 식이 쿼리와 같아야 사용됨 (project_id 를 앞에 둬야 통계 없이도 선택됨)
try { db.exec("CREATE INDEX IF NOT EXISTS idx_cmt_owner ON records(project_id, json_extract(data, '$.ownerKind'), json_extract(data, '$.ownerId')) WHERE kind = 'comment'"); }
catch (e) { console.error('댓글 인덱스 생성 실패', e.message); }
// 첨부 파일 저장 폴더 (data/files) — 파일명은 무작위 id, 원래 이름은 DB 에 보관
const FILE_DIR = path.resolve(process.env.PMPIA_FILE_DIR || path.join(DATA_DIR, 'files'));   // [Firebase] Cloud Storage 버킷을 붙인 폴더로 바꿀 수 있음
fs.mkdirSync(FILE_DIR, { recursive: true });
const BACKUP_DIR = path.resolve(process.env.PMPIA_BACKUP_DIR || path.join(DATA_DIR, 'backups'));   // 자동 백업 폴더 ([Firebase] 버킷 폴더로 바꿀 수 있음)
// 지난번에 중단된 업로드 · 백업 임시 파일 정리
for (const [dir, re] of [[FILE_DIR, /\.part$/], [DATA_DIR, /^\.backup-[a-f0-9]+\.tmp(-journal)?$/], [BACKUP_DIR, /^pmpia-\d{8}-\d{4}\.db\.tmp$/]]) {
  try { fs.readdirSync(dir).filter(f => re.test(f)).forEach(f => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* 무시 */ } }); } catch (e) { /* 무시 */ }
}

const nowIso = () => new Date().toISOString();

const q = {
  userCount: db.prepare('SELECT COUNT(*) AS c FROM users'),
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  userList: db.prepare('SELECT id, username, display_name, role, active, must_change_pw, created_at, last_login, pending, request_note, project_scope, expires_on, company, email FROM users ORDER BY pending DESC, id'),
  userInsert: db.prepare('INSERT INTO users (username, display_name, pw_hash, role, active, must_change_pw, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)'),
  userInsertPending: db.prepare("INSERT INTO users (username, display_name, pw_hash, role, active, must_change_pw, created_at, pending, request_note) VALUES (?, ?, ?, 'user', 0, 0, ?, 1, ?)"),
  pendingCount: db.prepare('SELECT COUNT(*) AS c FROM users WHERE pending = 1'),
  activeAdmins: db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND active = 1"),
  sessInsert: db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at, last_seen) VALUES (?, ?, ?, ?, ?)'),
  sessGet: db.prepare('SELECT s.token, s.expires_at, s.last_seen AS sess_last_seen, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'),
  sessTouch: db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?'),
  sessDel: db.prepare('DELETE FROM sessions WHERE token = ?'),
  sessDelUser: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  sessDelUserExcept: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?'),
  sessCleanup: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  recGet: db.prepare('SELECT * FROM records WHERE kind = ? AND id = ?'),
  recAll: db.prepare('SELECT * FROM records WHERE deleted = 0 ORDER BY rowid'),
  recSince: db.prepare('SELECT * FROM records WHERE seq > ? ORDER BY seq, rowid LIMIT 5000'),
  recUpsert: db.prepare(`
    INSERT INTO records (kind, id, project_id, data, version, updated_at, updated_by, deleted, seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(kind, id) DO UPDATE SET
      project_id = excluded.project_id, data = excluded.data, version = excluded.version,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by, deleted = 0, seq = excluded.seq`),
  recDelete: db.prepare('UPDATE records SET deleted = 1, version = version + 1, updated_at = ?, updated_by = ?, seq = ? WHERE kind = ? AND id = ?'),
  recDeleteChildren: db.prepare('UPDATE records SET deleted = 1, version = version + 1, updated_at = ?, updated_by = ?, seq = ? WHERE project_id = ? AND deleted = 0'),
  projectAlive: db.prepare("SELECT 1 FROM records WHERE kind = 'project' AND id = ? AND deleted = 0"),
  seqGet: db.prepare("SELECT value FROM counters WHERE name = 'seq'"),
  seqBump: db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'seq'"),
  audit: db.prepare('INSERT INTO audit_log (at, username, action, detail) VALUES (?, ?, ?, ?)'),
  histInsert: db.prepare(`INSERT INTO history (at, username, display_name, action, kind, rec_id, project_id, label, changes, snapshot, ver)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  histSinceVer: db.prepare('SELECT action, changes, ver FROM history WHERE kind = ? AND rec_id = ? AND ver > ? ORDER BY id DESC'),
  histHasVerUpTo: db.prepare('SELECT 1 FROM history WHERE kind = ? AND rec_id = ? AND ver IS NOT NULL AND ver <= ? LIMIT 1'),
  childCount: db.prepare('SELECT COUNT(*) AS c FROM records WHERE project_id = ? AND deleted = 0'),
  fileInsert: db.prepare(`INSERT INTO files (id, project_id, owner_kind, owner_id, name, size, mime, uploaded_by, uploaded_name, uploaded_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  fileGet: db.prepare('SELECT * FROM files WHERE id = ?'),
  fileByOwner: db.prepare('SELECT * FROM files WHERE owner_kind = ? AND owner_id = ? AND deleted = 0 ORDER BY uploaded_at'),
  fileByProject: db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted = 0 ORDER BY uploaded_at'),
  fileDelete: db.prepare('UPDATE files SET deleted = 1, deleted_by = ?, deleted_at = ?, deleted_seq = NULL WHERE id = ?'),
  fileDeleteProject: db.prepare('UPDATE files SET deleted = 1, deleted_by = ?, deleted_at = ?, deleted_seq = ? WHERE project_id = ? AND deleted = 0'),
  fileDeleteOwner: db.prepare('UPDATE files SET deleted = 1, deleted_by = ?, deleted_at = ?, deleted_seq = ? WHERE project_id = ? AND owner_kind = ? AND owner_id = ? AND deleted = 0'),
  // 삭제와 함께 숨긴 첨부 되살리기 (그 삭제의 seq 인 것만, 직접 지운 첨부는 deleted_seq 가 NULL 이라 제외)
  // 프로젝트 복원: 주인 항목이 살아 있는 첨부만 (함께 지워진 하위 항목의 첨부는 그 항목이 복원될 때 fileRestoreOwner 로)
  fileRestoreProject: db.prepare('UPDATE files SET deleted = 0, deleted_by = NULL, deleted_at = NULL, deleted_seq = NULL WHERE project_id = ? AND deleted = 1 AND deleted_seq = ? AND EXISTS (SELECT 1 FROM records r WHERE r.kind = files.owner_kind AND r.id = files.owner_id AND r.deleted = 0)'),
  fileRestoreOwner: db.prepare('UPDATE files SET deleted = 0, deleted_by = NULL, deleted_at = NULL, deleted_seq = NULL WHERE project_id = ? AND owner_kind = ? AND owner_id = ? AND deleted = 1 AND deleted_seq = ?'),
  fileTotal: db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM files'),
  cmtDeleteOwner: db.prepare(`UPDATE records SET deleted = 1, version = version + 1, updated_at = ?, updated_by = ?, seq = ?
                              WHERE kind = 'comment' AND deleted = 0 AND project_id = ? AND json_extract(data, '$.ownerKind') = ? AND json_extract(data, '$.ownerId') = ?`),
  pendingExpire: db.prepare('DELETE FROM users WHERE pending = 1 AND created_at < ?')
};
const fileOut = f => ({
  id: f.id, projectId: f.project_id, ownerKind: f.owner_kind, ownerId: f.owner_id, name: f.name, size: f.size,
  mime: f.mime, uploadedBy: f.uploaded_by, uploadedName: f.uploaded_name, uploadedAt: f.uploaded_at
});
const fmtSize = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B');

function nextSeq() { q.seqBump.run(); return q.seqGet.get().value; }
function currentSeq() { return q.seqGet.get().value; }
function audit(username, action, detail) {
  try { q.audit.run(nowIso(), username ? String(username).slice(0, 64) : null, action, detail ? String(detail).slice(0, 500) : null); } catch (e) { console.error(e); }
}
// ------------------------------------------------------------
// 변경 이력
// ------------------------------------------------------------
function recordLabel(kind, d) {
  d = d || {};
  const j = (...xs) => xs.filter(x => x != null && String(x).trim() !== '').join(' ');
  let s = '';
  switch (kind) {
    case 'project': s = j(d.name); break;
    case 'wbs': s = j(d.wbsId, d.name); break;
    case 'detail': s = j(d.wbsId, d.plan || d.name); break;
    case 'issue': s = j(d.wbsId, d.content); break;
    case 'fault': s = j(d.product, d.content); break;
    case 'member': s = j(d.name, d.company ? `(${d.company})` : ''); break;
    case 'product': s = j(d.category, d.name); break;
    case 'training': s = j(d.date, d.category ? `[${d.category}]` : '', d.name); break;
    case 'holiday': s = j(d.date, d.name); break;
    case 'deliverable': s = j(d.phase ? `[${d.phase}]` : '', d.name, d.version); break;
    case 'risk': s = j(d.title); break;
    case 'meeting': s = j(d.date, d.title); break;
    case 'action': s = j(String(d.text || '').slice(0, 60)); break;
    case 'file': s = j(d.name); break;
    case 'comment': s = j(String(d.text || '').slice(0, 60)); break;
    case 'baseline': s = j(d.name, d.status ? `(${d.status})` : ''); break;
    case 'budget': s = j(d.category ? `[${d.category}]` : '', d.item); break;
    case 'billing': s = j(d.name); break;
    case 'requirement': s = j(d.reqId, d.title); break;
    case 'event': s = j(d.date, d.title); break;
    case 'codeGroup': s = j(d.key, d.label); break;
    case 'code': s = j(`${d.group || ''}/${d.code || ''}`, d.label); break;
  }
  return s.replace(/\s+/g, ' ').slice(0, 100);
}
const histVal = v => {
  const s = v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  return s.length > 2000 ? s.slice(0, 2000) + '…' : s;
};
function diffData(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const out = [];
  for (const k of keys) {
    if (k === 'id') continue;
    const a = histVal((before || {})[k]), b = histVal((after || {})[k]);
    if (a !== b) out.push({ f: k, from: a, to: b });
  }
  return out;
}
function addHistory(user, at, action, kind, id, projectId, data, opt) {
  opt = opt || {};
  let snapshot = null;
  if (opt.snapshot) {
    const snap = {};
    Object.keys(opt.snapshot).forEach(k => { if (k !== 'id') snap[k] = histVal(opt.snapshot[k]); });
    snapshot = JSON.stringify(snap);
  }
  q.histInsert.run(
    at, user.username, user.display_name, action, kind, id,
    kind === 'project' ? id : (projectId || null),
    (String(recordLabel(kind, data)).slice(0, Math.max(20, 140 - (opt.labelSuffix || '').length)) + (opt.labelSuffix || '')).slice(0, 140),
    opt.changes ? JSON.stringify(opt.changes) : null,
    snapshot,
    Number.isInteger(opt.ver) ? opt.ver : null
  );
}
// 날짜(YYYY-MM-DD, 서버 현지 시간 기준) 범위 조건
function addDateFilter(where, args, col, from, to) {
  const D = /^\d{4}-\d{2}-\d{2}$/;
  if (from && D.test(from)) { where.push(`${col} >= ?`); args.push(new Date(from + 'T00:00:00').toISOString()); }
  if (to && D.test(to)) {
    const end = new Date(to + 'T00:00:00');
    end.setDate(end.getDate() + 1);
    where.push(`${col} < ?`); args.push(end.toISOString());
  }
}
function purgeOldLogs() {
  db.prepare('DELETE FROM notifications WHERE read = 1 AND at < ?').run(new Date(Date.now() - 90 * 86400000).toISOString());   // 읽은 알림은 90일 뒤 정리
  if (!LOG_KEEP_DAYS) return;
  const cutoff = new Date(Date.now() - LOG_KEEP_DAYS * 86400000).toISOString();
  db.prepare('DELETE FROM history WHERE at < ?').run(cutoff);
  db.prepare('DELETE FROM audit_log WHERE at < ?').run(cutoff);
  db.prepare('DELETE FROM notifications WHERE at < ?').run(cutoff);
}

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}

// ------------------------------------------------------------
// 자동 백업: data/backups/pmpia-YYYYMMDD-HHMM.db (VACUUM INTO = 실행 중에도 일관된 DB 한 파일)
//  - 시작 직후와 매시간 확인해 마지막 백업이 20시간 넘었으면 백업, 최근 BACKUP_KEEP 개만 보관
// ------------------------------------------------------------
const BACKUP_RE = /^pmpia-\d{8}-\d{4}\.db$/;
function backupStamp(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
function vacuumInto(file) {
  try { fs.unlinkSync(file); } catch (e) { /* 없음 */ }
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
}
function autoBackup() {
  if (!BACKUP_KEEP) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const list = fs.readdirSync(BACKUP_DIR).filter(f => BACKUP_RE.test(f)).sort();   // 이름순 = 시간순
  const last = list.length ? fs.statSync(path.join(BACKUP_DIR, list[list.length - 1])).mtimeMs : 0;
  if (Date.now() - last < 20 * 3600 * 1000) return;
  const name = `pmpia-${backupStamp(new Date())}.db`;
  const file = path.join(BACKUP_DIR, name);
  const tmp = file + '.tmp';
  try { vacuumInto(tmp); fs.renameSync(tmp, file); }   // 다 쓴 뒤 이름을 바꿔 덜 쓴 백업이 남지 않게
  catch (e) { try { fs.unlinkSync(tmp); } catch (_) { /* 없음 */ } throw e; }   // 실패하면 임시 파일 삭제 (디스크 공간)
  if (!list.includes(name)) list.push(name);
  list.sort().slice(0, Math.max(0, list.length - BACKUP_KEEP)).forEach(f => { try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch (e) { /* 무시 */ } });
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* 사용 중이면 다음에 */ }
  console.log(`${nowIso()} 자동 백업: ${file}`);
}

// ------------------------------------------------------------
// 비밀번호
// ------------------------------------------------------------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  const actual = crypto.scryptSync(String(pw), salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}
// 로그인용: 계산을 별도 스레드에서 해서 그동안 다른 요청을 막지 않음
function verifyPasswordAsync(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return Promise.resolve(false);
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  return new Promise(resolve => crypto.scrypt(String(pw), salt, expected.length, (err, actual) => resolve(!err && crypto.timingSafeEqual(actual, expected))));
}
// 없는 아이디용 가짜 계산: 동시에 4개까지만 따로 계산하고, 넘거나(동시 대량 요청) 실패가 많은 IP 면 진행 중인 계산 하나를 함께 기다림
//  → CPU 는 묶이고, 응답 시간은 실제 계산(스레드 대기 포함)을 따라감
let dummyInFlight = 0, dummyShared = null;
function dummyVerify(pw, shareOnly) {
  if (shareOnly || dummyInFlight >= 4) {
    if (!dummyShared) dummyShared = verifyPasswordAsync('x', DUMMY_HASH).finally(() => { dummyShared = null; });
    return dummyShared;
  }
  dummyInFlight++;
  return verifyPasswordAsync(pw, DUMMY_HASH).finally(() => { dummyInFlight--; });
}
function validPassword(pw) { return typeof pw === 'string' && pw.length >= 8 && pw.length <= 128; }
// [KISA 2026-11-26] 비밀번호 규칙 (주요정보통신기반시설 가이드 · 약한 비밀번호 정책)
//  - 영문 대문자 · 소문자 · 숫자 · 특수문자 중 3종 이상 8자 이상, 또는 2종 이상 10자 이상
//  - 아이디가 들어간 비밀번호, 같은 문자 4번 이상 연속(aaaa), 연속된 4자(1234 · abcd · qwer) 금지
//  - 문제가 없으면 '' , 있으면 안내 문구 (화면 pwProblemR13 과 같은 규칙)
const PW_ROWS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
function passwordProblem(pw, username) {
  if (!SEC.pwPolicy) {   // [사용자 의견 2026-11-30] 규칙 꺼짐: 길이만 확인
    if (typeof pw !== 'string' || pw.length < 4) return '비밀번호는 4자 이상이어야 합니다.';
    return pw.length > 128 ? '비밀번호는 128자 이하여야 합니다.' : '';
  }
  if (typeof pw !== 'string' || pw.length < 8) return '비밀번호는 8자 이상이어야 합니다.';
  if (pw.length > 128) return '비밀번호는 128자 이하여야 합니다.';
  const kinds = [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(r => r.test(pw)).length;
  if (!(kinds >= 3 || (kinds >= 2 && pw.length >= 10))) return '비밀번호는 영문 대문자 · 소문자 · 숫자 · 특수문자 중 3종류 이상으로 8자 이상, 또는 2종류 이상으로 10자 이상이어야 합니다.';
  const low = pw.toLowerCase(), u = String(username || '').toLowerCase();
  if (u.length >= 3 && low.includes(u)) return '아이디가 들어간 비밀번호는 쓸 수 없습니다.';
  if (/(.)\1{3}/.test(low)) return '같은 문자를 4번 이상 이어 쓸 수 없습니다.';
  for (let i = 0; i + 4 <= low.length; i++) {
    const s4 = low.slice(i, i + 4), r4 = [...s4].reverse().join('');
    if (PW_ROWS.some(r => r.includes(s4) || r.includes(r4))) return `연속된 문자(${pw.slice(i, i + 4)})는 쓸 수 없습니다. (예: 1234 · abcd · qwer)`;
  }
  return '';
}
function checkNewPassword(pw, username) { const m = passwordProblem(pw, username); if (m) throw new HttpError(400, m); }
// 없는 아이디도 같은 시간이 걸리게 비교용 해시 (응답 시간으로 아이디 존재 여부를 알 수 없게)
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

// 최초 실행: 관리자 계정 생성
if (q.userCount.get().c === 0) {
  const initPw = process.env.PMPIA_ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  q.userInsert.run('admin', '관리자', hashPassword(initPw), 'admin', 1, nowIso());
  audit('system', 'init-admin', 'admin 계정 생성');
  console.log('============================================================');
  console.log(' 최초 관리자 계정이 생성되었습니다.');
  console.log('   아이디  : admin');
  console.log('   비밀번호: ' + initPw);
  console.log(' 첫 로그인 시 비밀번호를 변경해야 합니다.');
  console.log('============================================================');
}

// ------------------------------------------------------------
// HTTP 유틸
// ------------------------------------------------------------
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  // [KISA 2026-11-26] 쓰지 않는 브라우저 기능 끄기 · 다른 사이트 창과 분리
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Permitted-Cross-Domain-Policies': 'none'
};

function send(res, status, body, headers) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': isBuf ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(headers || {})
  });
  res.end(payload);
}
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, '요청이 너무 큽니다.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new HttpError(400, 'JSON 형식 오류')); }
    });
    req.on('error', reject);
  });
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i <= 0) return;
    const k = p.slice(0, i).trim(), v = p.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }   // 다른 서비스가 남긴 잘못된 % 인코딩 쿠키는 그대로 둠
  });
  return out;
}
const isLoopback = ra => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ra || '');
// HTTPS 로 들어온 요청인지: PMPIA_SECURE_COOKIE=1 이거나, 같은 PC 프록시(cloudflared)가 https 라고 알려 줄 때
function isHttps(req) {
  if (SECURE_COOKIE) return true;
  if (PROXY_HOPS) return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  if (!TRUST_PROXY || !isLoopback(req.socket.remoteAddress)) return false;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https' ||
    /"scheme"\s*:\s*"https"/.test(String(req.headers['cf-visitor'] || ''));
}
function sessionCookie(token, maxAgeSec, req) {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`;
}
function clientIp(req) {
  const ra = req.socket.remoteAddress || '';
  if (PROXY_HOPS) {   // 다른 기계의 프록시 뒤: 프록시가 덧붙인 X-Forwarded-For 의 오른쪽 N 번째만 믿음 (왼쪽은 접속자가 꾸밀 수 있음)
    const list = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
    const h = list.length >= PROXY_HOPS ? list[list.length - PROXY_HOPS] : '';
    if (/^[0-9A-Fa-f:.]{3,45}$/.test(h)) return h;
    return ra;
  }
  // 프록시 헤더는 같은 PC(cloudflared)에서 들어온 연결일 때만 믿음 (외부에서 헤더를 꾸며 보내도 무시)
  if (TRUST_PROXY && isLoopback(ra)) {
    const h = String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0]).trim();
    if (/^[0-9A-Fa-f:.]{3,45}$/.test(h)) return h;
  }
  return ra;
}

// ---- 사용자 그룹 ----
const GROUP_ID_RE = /^\d{1,9}$/;
const gq = {
  ofUser: db.prepare('SELECT group_id FROM user_group_members WHERE user_id = ? ORDER BY group_id'),
  rolesOf: db.prepare('SELECT m.group_id, m.role, g.default_role FROM user_group_members m JOIN user_groups g ON g.id = m.group_id WHERE m.user_id = ? ORDER BY m.group_id'),   // [r45]
  all: db.prepare('SELECT id, name, note, created_at, default_role FROM user_groups ORDER BY name COLLATE NOCASE'),
  byId: db.prepare('SELECT id, name, note, created_at, default_role FROM user_groups WHERE id = ?'),
  byName: db.prepare('SELECT id FROM user_groups WHERE name = ? COLLATE NOCASE'),
  members: db.prepare('SELECT m.group_id, m.is_manager, m.role, u.id, u.username, u.display_name FROM user_group_members m JOIN users u ON u.id = m.user_id ORDER BY m.is_manager DESC, u.display_name'),
  managerOf: db.prepare('SELECT 1 AS ok FROM user_group_members WHERE group_id = ? AND user_id = ? AND is_manager = 1'),
  managersOf: db.prepare('SELECT user_id FROM user_group_members WHERE group_id = ? AND is_manager = 1'),
  managedBy: db.prepare('SELECT group_id FROM user_group_members WHERE user_id = ? AND is_manager = 1 ORDER BY group_id'),
  membersOf: db.prepare('SELECT user_id, role FROM user_group_members WHERE group_id = ?'),
  insert: db.prepare('INSERT INTO user_groups (name, note, created_at, default_role) VALUES (?, ?, ?, ?)'),
  update: db.prepare('UPDATE user_groups SET name = ?, note = ?, default_role = ? WHERE id = ?'),
  del: db.prepare('DELETE FROM user_groups WHERE id = ?'),
  memDelAll: db.prepare('DELETE FROM user_group_members WHERE group_id = ?'),
  memAdd: db.prepare('INSERT OR IGNORE INTO user_group_members (group_id, user_id, is_manager, role) VALUES (?, ?, ?, ?)'),
  userById: db.prepare('SELECT id, username, display_name, role, pending FROM users WHERE id = ?'),
  userByName: db.prepare('SELECT id, username, display_name, role, pending FROM users WHERE username = ? COLLATE NOCASE')
};
const userGroupIds = uid => gq.ofUser.all(uid).map(r => String(r.group_id));
// 요청 하나 동안 사용자 객체에 소속 그룹을 기억 (세션 사용자는 요청마다 새로 읽음)
function groupRoles(user) {   // [r45] 그룹 id → { role: 그룹 안 사람별 권한('' = 따름), def: 그룹 기본 권한 }
  if (user.groupCache === undefined) user.groupCache = new Map(gq.rolesOf.all(user.id).map(r => [String(r.group_id), { role: r.role || '', def: r.default_role }]));
  return user.groupCache;
}
// [사용자 의견 2026-11-27] 이 그룹에 프로젝트 관리자(PM) 권한을 준 프로젝트가 있는지
const groupPmStmt = db.prepare("SELECT 1 AS ok FROM records WHERE kind = 'project' AND deleted = 0 AND json_extract(data, ?) = 'PM' LIMIT 1");
const groupGrantsPM = gid => !!groupPmStmt.get(`$.access.groups."${String(gid)}"`);
function groupList() {
  const mem = new Map();
  gq.members.all().forEach(r => { if (!mem.has(r.group_id)) mem.set(r.group_id, []); mem.get(r.group_id).push({ username: r.username, displayName: r.display_name, manager: !!r.is_manager, role: r.role || '' }); });
  return gq.all.all().map(g => ({ id: String(g.id), name: g.name, note: g.note || '', defaultRole: g.default_role, createdAt: g.created_at, members: mem.get(g.id) || [], grantsPM: groupGrantsPM(g.id) }));
}

// [사용자 의견 2026-11-27] 계정 사용 종료일: 서버 시각(한국) 기준 그날까지 사용, 다음 날부터 차단
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const userExpired = u => !!(u && u.expires_on && u.expires_on < localToday());
function normExpiresInput(v) {
  if (v == null || v === '') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
  const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  if (!d || d.getMonth() !== +m[2] - 1 || +m[1] < 2000 || +m[1] > 2100) throw new HttpError(400, '사용 종료일이 올바르지 않습니다. (YYYY-MM-DD)');
  return String(v);
}
function normEmail(v) {   // [사용자 의견 2026-11-30] 비밀번호 찾기용 이메일 (빈 값 = 없음)
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  if (s.length > 120 || !/^[^\s@<>()",;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(s)) throw new HttpError(400, '이메일 형식이 올바르지 않습니다.');
  return s;
}
function normCompany(v) {   // [사용자 의견 2026-11-30] 소속 회사명
  const s = String(v == null ? '' : v).trim();
  if (s.length > 60) throw new HttpError(400, '소속은 60자 이내로 입력하세요.');
  return s || null;
}
function publicUser(u) {
  return {
    id: u.id, username: u.username, displayName: u.display_name, role: u.role,
    active: !!u.active, mustChangePassword: !!u.must_change_pw,
    pending: !!u.pending, requestNote: u.request_note || '',
    createdAt: u.created_at, lastLogin: u.last_login,
    projectScope: parseScope(u.project_scope),
    expiresOn: u.expires_on || null,
    company: u.company || '',
    email: u.email || '',
    groups: u.id ? userGroupIds(u.id) : [],
    groupRoles: u.id ? Object.fromEntries(gq.rolesOf.all(u.id).map(r => [String(r.group_id), { role: r.role || '', def: r.default_role }])) : {},   // [r45]
    managedGroups: u.id ? gq.managedBy.all(u.id).map(x => String(x.group_id)) : []   // [사용자 의견 2026-11-27] 그룹 관리자인 그룹
  };
}
// 본인에게만 주는 사용자 정보 (개인 설정 포함 — 관리자 사용자 목록에는 넣지 않음)
function parsePrefs(t) { try { const v = JSON.parse(t || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (e) { return {}; } }
function selfUser(u) { return u ? { ...publicUser(u), prefs: parsePrefs(u.prefs) } : null; }
// 개인 설정 정리: 알려진 키만 · 문자열 배열 · 크기 제한
function cleanPrefs(p) {
  const out = {}, arr = (v, n) => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.length <= 40 && /^[A-Za-z0-9:_\-]+$/.test(x)).slice(0, n) : undefined);
  if (p && typeof p === 'object') { const f = arr(p.fav, 60), o = arr(p.navOrder, 40); if (f) out.fav = [...new Set(f)]; if (o) out.navOrder = [...new Set(o)]; }
  return out;
}
// 사용자별 접근 프로젝트: null = 제한 없음(공개 프로젝트 + 지정된 프로젝트), 배열 = 그 프로젝트만
function parseScope(t) {
  if (!t) return null;
  try { const a = JSON.parse(t); return Array.isArray(a) ? a.filter(x => typeof x === 'string' && ID_RE.test(x)) : null; } catch (e) { return null; }
}
function scopeSet(user) {
  if (user.role === 'admin') return null;
  if (user.scopeCache === undefined) { const a = parseScope(user.project_scope); user.scopeCache = a ? new Set(a) : null; }
  return user.scopeCache;
}
// 관리자가 보낸 값 검사: null(전체) 또는 프로젝트 id 배열
function normScopeInput(v) {
  if (v == null) return null;
  if (!Array.isArray(v) || v.length > 1000) throw new HttpError(400, '접근 프로젝트 목록이 올바르지 않습니다.');
  const ids = [...new Set(v.map(String))];
  if (ids.some(x => !ID_RE.test(x))) throw new HttpError(400, '접근 프로젝트 목록이 올바르지 않습니다.');
  return ids;
}
function getSession(req) {
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const s = q.sessGet.get(token);
  if (!s) return null;
  if (s.expires_at < nowIso() || !s.active || userExpired(s)) { q.sessDel.run(token); return null; }   // [사용자 의견 2026-11-27] 종료일 지난 계정은 접속 끊김
  // [KISA 2026-11-26] 미사용 만료: 화면이 '최근 1분 입력 없음'(X-PMPIA-Act: 0)이라고 알린 자동 요청은 사용으로 세지 않음
  {   // 마지막 사용 시각은 늘 기록 (설정을 껐다 켜도 그 사이 사용이 반영되게)
    const idle = SEC.idleMinutes, now = Date.now(), last = Date.parse(s.sess_last_seen || '') || now;
    if (idle > 0 && now - last > idle * 60000) {
      q.sessDel.run(token);
      audit(s.username, 'session-idle-expire', `${idle}분 미사용`);
      return null;
    }
    const active = req.method !== 'GET' || req.headers['x-pmpia-act'] !== '0';
    if ((active && now - last > 60000) || !s.sess_last_seen) { q.sessTouch.run(new Date(now).toISOString(), token); }
  }
  return { token, user: s };
}
function requireUser(req) {
  const s = getSession(req);
  if (!s) throw new HttpError(401, '로그인이 필요합니다.');
  return s;
}
// 임시 비밀번호 상태(비밀번호 변경 필요)에서는 /api/me · /api/me/password · /api/logout 외에는 막음
function requireReady(req) {
  const s = requireUser(req);
  if (s.user.must_change_pw) throw new HttpError(403, '비밀번호를 먼저 변경하세요.');
  return s;
}
function requireAdmin(req) {
  const s = requireReady(req);
  if (s.user.role !== 'admin') throw new HttpError(403, '관리자 권한이 필요합니다.');
  return s;
}

// 제한용 IP: IPv4 는 그대로, IPv6 는 /64 단위로 묶음 (주소를 바꿔 가며 제한을 피하지 못하게)
function limitIp(ip) {
  ip = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const g = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return g.slice(0, 4).map(x => (x || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}
// 메모리 보호: 항목이 너무 많으면 오래된 것부터 지움
function capMap(m, max) { for (const k of m.keys()) { if (m.size <= max) break; m.delete(k); } }

// 로그인 실패 제한 (같은 IP + 아이디 5회 실패 시 5분 잠금)
//  - 있는 아이디와 없는 아이디는 다른 Map 에 기록: 없는 아이디를 대량으로 보내 진짜 계정의 잠금 · 지연 기록을 밀어내지 못하게
//    (있는 아이디 Map 은 '계정 수 × IP 수' 만큼만 커짐)
const loginFails = new Map(), loginFailsUnknown = new Map();
function loginKey(req, username) { return limitIp(clientIp(req)) + '|' + String(username || '').toLowerCase(); }
function checkLoginLock(m, key) {
  const f = m.get(key);
  if (f && f.until && f.until > Date.now()) {
    throw new HttpError(429, '로그인 실패가 반복되어 잠시 잠겼습니다. 5분 후 다시 시도하세요.');
  }
}
function recordLoginFail(m, key) {
  const f = m.get(key) || { count: 0, until: 0 };
  f.count++;
  f.last = Date.now();
  if (f.count >= 5) { f.until = Date.now() + 5 * 60 * 1000; f.count = 0; }
  m.set(key, f);
  capMap(m, m === loginFailsUnknown ? 50000 : 10000);   // 없는 아이디 기록은 넉넉히 (밀어내기로 아이디 존재를 알아내기 어렵게)
}
// [사용자 의견 2026-11-26] 관리자가 비밀번호를 초기화하면 그 아이디의 로그인 잠금(5분) · 실패 기록을 바로 지움 (모든 IP)
function clearLoginLocks(username) {
  const u = String(username || '').toLowerCase();
  for (const k of [...loginFails.keys()]) if (k.slice(k.lastIndexOf('|') + 1) === u) loginFails.delete(k);
  userFails.delete(u);
}
// 아이디별 실패 횟수: 잠그지 않고(관리자 계정 일부러 잠그기 방지) 최근 15분 실패 수만큼 응답을 늦춤
const userFails = new Map(), userFailsUnknown = new Map();
function userFailCount(m, username) {
  const f = m.get(String(username).toLowerCase());
  return f && f.last > Date.now() - 15 * 60 * 1000 ? f.count : 0;
}
function recordUserFail(m, username) {
  const k = String(username).toLowerCase();
  const count = userFailCount(m, k) + 1;
  m.delete(k);
  m.set(k, { count, last: Date.now() });
  capMap(m, m === userFailsUnknown ? 50000 : 10000);
}
// IP 단위 로그인 실패 수: 최근 5분 실패가 30회를 넘은 IP 에서 온 '없는 아이디'는 scrypt 를 돌리지 않음 (CPU 보호)
//  - 있는 아이디는 막지 않음 (같은 IP · NAT 를 쓰는 정상 사용자가 남의 실패 때문에 못 들어오지 않게, IP|아이디 5회 잠금은 그대로)
const IP_FAIL_MAX = 30, IP_FAIL_WINDOW = 5 * 60 * 1000;
const ipFails = new Map();
function recentIpFails(ip) {
  const cutoff = Date.now() - IP_FAIL_WINDOW;
  return (ipFails.get(ip) || []).filter(t => t > cutoff);
}
function ipOverLimit(ip) { return recentIpFails(ip).length >= IP_FAIL_MAX; }
function recordIpFail(ip) {
  const list = recentIpFails(ip);
  list.push(Date.now());
  if (list.length > IP_FAIL_MAX) list.splice(0, list.length - IP_FAIL_MAX);   // 판정에는 최근 30개면 충분 (요청마다 배열이 커지지 않게)
  ipFails.set(ip, list);
  capMap(ipFails, 10000);
}
// 실패가 많은 IP 의 없는 아이디 실패는 감사 로그에 한 건씩 남기지 않고 IP 마다 5분에 한 번 요약 (DB 가 무한히 커지지 않게)
const floodAudited = new Map();
function auditLoginFlood(ip) {
  const t = floodAudited.get(ip) || 0;
  if (t > Date.now() - IP_FAIL_WINDOW) return;
  floodAudited.set(ip, Date.now());
  capMap(floodAudited, 10000);
  audit(null, 'login-fail-flood', `${ip} · 없는 아이디로 5분에 ${IP_FAIL_MAX}회 넘게 실패 (이후 5분간 개별 기록 생략)`);
}

// [KISA 2026-11-26] 비밀번호 변경 시 현재 비밀번호 틀림 기록 (사용자 id → 시각 목록)
const PWCHG_MAX = 5, PWCHG_WINDOW = 15 * 60 * 1000;
const pwChangeFails = new Map();
// 가입 신청 제한 (같은 IP 에서 1시간에 5건)
const signupLog = new Map();
function recentSignups(req) {
  const key = limitIp(clientIp(req));
  const cutoff = Date.now() - 3600 * 1000;
  const list = (signupLog.get(key) || []).filter(t => t > cutoff);
  signupLog.set(key, list);
  capMap(signupLog, 10000);
  return list;
}
function checkSignupLimit(req) {
  if (recentSignups(req).length >= 5) throw new HttpError(429, '가입 신청이 너무 많습니다. 잠시 후 다시 시도하세요.');
}
function recordSignup(req) { recentSignups(req).push(Date.now()); }
// 1시간마다: 지난 제한 기록 정리
function purgeLimits() {
  const now = Date.now(), old = now - 3600 * 1000;
  for (const m of [loginFails, loginFailsUnknown]) for (const [k, f] of m) if ((f.until || 0) < now && (f.last || 0) < old) m.delete(k);
  for (const m of [userFails, userFailsUnknown]) for (const [k, f] of m) if (f.last < old) m.delete(k);
  for (const [k, l] of ipFails) if (!l.some(t => t > now - IP_FAIL_WINDOW)) ipFails.delete(k);
  for (const [k, t] of floodAudited) if (t < now - IP_FAIL_WINDOW) floodAudited.delete(k);
  for (const [k, l] of signupLog) if (!l.some(t => t > old)) signupLog.delete(k);
  for (const [k, l] of pwChangeFails) if (!l.some(t => t > now - PWCHG_WINDOW)) pwChangeFails.delete(k);
}
// 승인 대기 가입 신청은 14일이 지나면 자동 삭제
function purgeOldSignups() { q.pendingExpire.run(new Date(Date.now() - 14 * 86400000).toISOString()); }

// ------------------------------------------------------------
// 레코드
// ------------------------------------------------------------
function toClient(r) {
  let data = null;
  if (!r.deleted && r.data) { try { data = JSON.parse(r.data); } catch (e) { data = null; } }
  return {
    kind: r.kind, id: r.id, projectId: r.project_id, data,
    version: r.version, updatedAt: r.updated_at, updatedBy: r.updated_by, deleted: !!r.deleted
  };
}

// ------------------------------------------------------------
// 프로젝트 접근 권한 (none < read < write < manage)
//  - 관리자: manage / 공개 프로젝트: write
//  - 지정 사용자만(restricted): PM=manage, 참여자=write, 고객=read, 그 외 none
//  - 사용자에게 접근 프로젝트가 지정돼 있으면(관리자 설정) 그 밖의 프로젝트는 none,
//    그 안의 프로젝트는 위 규칙을 따르되 지정 사용자 명단에 없으면 참여자(write)
// ------------------------------------------------------------
const ACCESS_RANK = { none: 0, read: 1, write: 2, manage: 3 };
const sq = {
  projGet: db.prepare("SELECT * FROM records WHERE kind = 'project' AND id = ?"),
  projAll: db.prepare("SELECT * FROM records WHERE kind = 'project' AND deleted = 0"),
  memberRows: db.prepare("SELECT data FROM records WHERE kind = 'member' AND project_id = ? AND deleted = 0"),
  usersActive: db.prepare('SELECT username, display_name, role FROM users WHERE active = 1 AND pending = 0'),
  userByDisplay: db.prepare('SELECT username FROM users WHERE display_name = ? AND active = 1 AND pending = 0'),
  notifInsert: db.prepare('INSERT INTO notifications (at, username, type, project_id, rec_kind, rec_id, text, by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  notifList: db.prepare('SELECT * FROM notifications WHERE username = ? ORDER BY id DESC LIMIT ?'),
  notifUnreadByProj: db.prepare('SELECT project_id, COUNT(*) AS c FROM notifications WHERE username = ? AND read = 0 GROUP BY project_id'),
  notifReadAll: db.prepare('UPDATE notifications SET read = 1 WHERE username = ?'),
  notifReadOne: db.prepare('UPDATE notifications SET read = 1 WHERE id = ? AND username = ?')
};
const safeJson = t => { try { return JSON.parse(t || '{}') || {}; } catch (e) { return {}; } };
// /api/sync 한 번(트랜잭션 안) 동안 프로젝트 · 투입인력 조회를 다시 하지 않도록 잠시 보관
let syncMemo = null;
function getProj(pid) {
  if (!syncMemo) return sq.projGet.get(pid);
  if (!syncMemo.proj.has(pid)) syncMemo.proj.set(pid, sq.projGet.get(pid));
  return syncMemo.proj.get(pid);
}
function membersOf(pid) {
  const load = () => sq.memberRows.all(pid).map(r => safeJson(r.data));
  if (!syncMemo) return load();
  if (!syncMemo.members.has(pid)) syncMemo.members.set(pid, load());
  return syncMemo.members.get(pid);
}
function normAccess(a) {
  a = a || {};
  const users = Object.create(null);   // '__proto__' 같은 키로 프로토타입이 바뀌지 않게
  const src = a.users && typeof a.users === 'object' ? a.users : {};
  Object.keys(src).sort().forEach(k => {
    const key = String(k).toLowerCase();
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !USERNAME_RE.test(key)) return;
    const v = src[k];
    if (v === 'PM' || v === '참여자' || v === '고객') users[key] = v;
  });
  // [사용자 의견 2026-11-26] 그룹별 권한: { 그룹id: 'PM' | '참여자' | '고객' }
  const groups = Object.create(null);
  const gsrc = a.groups && typeof a.groups === 'object' && !Array.isArray(a.groups) ? a.groups : {};
  Object.keys(gsrc).filter(k => GROUP_ID_RE.test(k)).sort((x, y) => Number(x) - Number(y)).forEach(k => {
    const v = gsrc[k];
    if (v === 'PM' || v === '참여자' || v === '고객' || v === '기본') groups[String(Number(k))] = v;   // [r45] '기본' = 그룹 기본 권한을 따름
  });
  return { mode: a.mode === 'restricted' ? 'restricted' : 'all', users, groups };
}
const ACC_ROLE_RANK = { PM: 3, '참여자': 2, '고객': 1 };
// [r45 2026-12-10] 개인 지정이 있으면 그것, 없으면 소속 그룹 권한(그룹 안 사람별 권한 > 프로젝트에서 그룹에 준 권한 · 그룹 기본값) 중 가장 높은 것
function bestProjectRole(user, acc) {
  const own = acc.users[String(user.username).toLowerCase()];
  if (own) return own;
  let best = '';
  for (const [g, info] of groupRoles(user)) {
    const v = acc.groups[g]; if (!v) continue;
    const r = info.role || (v === '기본' ? info.def : v);
    if ((ACC_ROLE_RANK[r] || 0) > (ACC_ROLE_RANK[best] || 0)) best = r;
  }
  return best;
}
// [r44 2026-12-10] 읽기 전용 계정(viewer): 볼 수 있는 프로젝트는 모두 읽기까지만 (개인 · 그룹 권한이 더 높아도)
function projectAccessOf(user, projRec) {
  const lv = projectAccessBase(user, projRec);
  return user.role === 'viewer' && lv !== 'none' ? 'read' : lv;
}
function projectAccessBase(user, projRec) {
  if (!projRec || projRec.deleted) return 'none';
  if (user.role === 'admin') return 'manage';
  const scope = scopeSet(user);
  if (scope && !scope.has(projRec.id)) return 'none';
  const acc = normAccess(safeJson(projRec.data).access);
  const role = bestProjectRole(user, acc);   // [사용자 의견 2026-11-26] 그룹 권한 포함
  if (acc.mode !== 'restricted') return role === 'PM' ? 'manage' : role === '고객' ? 'read' : 'write';   // [사용자 의견 2026-11-26] 공개 프로젝트의 PM · [r35 8차 H2] 공개여도 고객사 지정은 읽기 전용
  return role === 'PM' ? 'manage' : role === '참여자' ? 'write' : role === '고객' ? 'read' : scope ? 'write' : 'none';
}
const accessFor = (user, projectId) => projectAccessOf(user, projectId ? getProj(projectId) : null);
function accessMap(user) {
  const m = new Map();
  sq.projAll.all().forEach(r => m.set(r.id, projectAccessOf(user, r)));
  return m;
}
// 알림은 지금 볼 수 있는 프로젝트 것만 (권한이 회수된 프로젝트의 지난 알림은 숨김)
const notifVisible = (amap, pid) => !pid || ACCESS_RANK[amap.get(pid) || 'none'] >= 1;
function unreadCount(user, amap) {
  return sq.notifUnreadByProj.all(user.username).reduce((n, r) => n + (notifVisible(amap, r.project_id) ? r.c : 0), 0);
}
function visibleTo(amap, r) {
  if (r.kind === 'project') return ACCESS_RANK[amap.get(r.id) || 'none'] >= 1;
  if (!PROJECT_KINDS.includes(r.kind)) return true;
  return ACCESS_RANK[amap.get(r.project_id) || 'none'] >= (FINANCE_KINDS.includes(r.kind) ? 3 : 1);
}
// 레코드 하나를 볼 수 있는지 (visibleTo 와 같은 기준)
function canReadRec(user, r) {
  if (r.kind === 'project') return ACCESS_RANK[projectAccessOf(user, r)] >= 1;
  if (!PROJECT_KINDS.includes(r.kind)) return true;
  return ACCESS_RANK[accessFor(user, r.project_id)] >= (FINANCE_KINDS.includes(r.kind) ? 3 : 1);
}
// 계약금액 · 계약일은 manage(관리자 · PM) 에게만 보냄
function stripContract(rec, level) {
  if (!rec || rec.kind !== 'project' || !rec.data || ACCESS_RANK[level || 'none'] >= 3) return rec;
  const data = { ...rec.data };
  CONTRACT_FIELDS.forEach(k => { delete data[k]; });
  return { ...rec, data };
}
// 기존 데이터 정리: 접근 권한에 잘못된 항목('__proto__' 등)이 있으면 정규화해 다시 저장
function cleanProjectAccess() {
  const canon = o => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]));
  sq.projAll.all().forEach(r => {
    if (r.deleted) return;
    const d = safeJson(r.data);
    if (!d.access || typeof d.access !== 'object') return;
    const ou = d.access.users && typeof d.access.users === 'object' ? d.access.users : {};
    const nu = normAccess(d.access).users;
    if (canon(ou) === canon(nu)) return;
    d.access.users = nu;
    q.recUpsert.run('project', r.id, null, JSON.stringify(d), r.version + 1, nowIso(), 'system', nextSeq());
    console.log(`프로젝트 접근 권한 정리: ${r.id}`);
  });
}

// ------------------------------------------------------------
// 알림: 담당자 지정 · 내 항목 댓글 · @언급
// ------------------------------------------------------------
const COMMENTABLE = new Set(['wbs', 'deliverable', 'issue', 'fault', 'risk', 'meeting', 'requirement', 'event', 'action', 'training']);   // [R3-묶음A] 직접 등록 조치사항 추가   // 댓글을 달 수 있는 항목 (화면과 같게)
const OWNER_FIELDS = { wbs: ['owner'], issue: ['owner'], fault: ['owner', 'resolver'], risk: ['owner'], deliverable: ['owner', 'reviewer'], requirement: ['owner'], action: ['owner'] };
const KIND_KO = { wbs: 'WBS', issue: '이슈', fault: '장애', risk: '리스크', deliverable: '산출물', meeting: '회의록', requirement: '요구사항', detail: '작업상세', action: '조치사항', training: '교육' };
function accountsForName(projectId, name) {
  const out = new Set();
  const n = String(name || '').trim();
  if (!n) return out;
  membersOf(projectId).forEach(d => {
    if (String(d.name || '').trim() === n && d.account) out.add(String(d.account).toLowerCase());
  });
  if (!out.size) sq.userByDisplay.all(n).forEach(u => out.add(String(u.username).toLowerCase()));
  return out;
}
function projName(pid) { return safeJson((getProj(pid) || {}).data).name || ''; }
// /api/sync 한 번 동안의 담당자 지정 알림은 모았다가 받는 사람 · 프로젝트별로 정리 (엑셀 일괄 업로드 · 복원 시 알림 폭주 방지)
let notifBatch = null;
function notify(usernames, actor, type, projectId, recKind, recId, text) {
  const me = String(actor.username).toLowerCase();
  const at = nowIso();
  const by = actor.display_name || actor.username;
  usernames.forEach(u => {
    if (!u || u === me) return;
    const target = q.userByName.get(u);
    if (!target || !target.active || ACCESS_RANK[accessFor(target, projectId)] < 1) return;
    if (notifBatch && type === 'assign') {
      const k = `${u}|${projectId}`;
      if (!notifBatch.has(k)) notifBatch.set(k, { u, projectId, by, list: [] });
      notifBatch.get(k).list.push({ at, recKind, recId, text });
      return;
    }
    sq.notifInsert.run(at, u, type, projectId, recKind, recId, String(text).slice(0, 300), by);
  });
}
function flushNotifBatch() {
  for (const b of notifBatch.values()) {
    if (b.list.length <= 3) {
      b.list.forEach(n => sq.notifInsert.run(n.at, b.u, 'assign', b.projectId, n.recKind, n.recId, String(n.text).slice(0, 300), b.by));
    } else {
      const kinds = new Set(b.list.map(n => n.recKind));
      sq.notifInsert.run(nowIso(), b.u, 'assign', b.projectId, kinds.size === 1 ? b.list[0].recKind : null, null,
        `[${projName(b.projectId)}] 일괄 변경으로 ${b.list.length}건의 담당자로 지정되었습니다.`, b.by);
    }
  }
  notifBatch.clear();
}
function notifyOnPut(user, kind, id, projectId, prev, data) {
  const pn = projName(projectId);
  const roleKo = f => (f === 'reviewer' ? '검토자' : f === 'resolver' ? '처리자' : '담당자');
  (OWNER_FIELDS[kind] || []).forEach(f => {
    const nv = String(data[f] || '').trim(), ov = String((prev || {})[f] || '').trim();
    if (nv && nv !== ov) notify(accountsForName(projectId, nv), user, 'assign', projectId, kind, id, `[${pn}] ${KIND_KO[kind] || kind} "${recordLabel(kind, data)}" 의 ${roleKo(f)}로 지정되었습니다.`);
  });
  if (kind === 'meeting') {
    const old = new Map(((prev && prev.actions) || []).map(a => [a.id, a]));
    (Array.isArray(data.actions) ? data.actions : []).forEach(a => {
      const o = old.get(a.id), nv = String(a.owner || '').trim();
      if (nv && (!o || String(o.owner || '').trim() !== nv)) {
        notify(accountsForName(projectId, nv), user, 'assign', projectId, 'meeting', id, `[${pn}] 회의 "${data.title || ''}" 의 조치사항 "${String(a.text || '').slice(0, 60)}" 담당자로 지정되었습니다.`);
      }
    });
  }
  if (kind === 'comment' && !prev) {
    const tKind = data.ownerKind, tId = data.ownerId;
    const target = tKind && tId ? q.recGet.get(tKind, tId) : null;
    const td = target ? safeJson(target.data) : {};
    const lbl = recordLabel(tKind, td);
    const owners = new Set();
    (OWNER_FIELDS[tKind] || []).forEach(f => accountsForName(projectId, td[f]).forEach(u => owners.add(u)));
    const text = String(data.text || '');
    notify(owners, user, 'comment', projectId, tKind, tId, `[${pn}] ${user.display_name}님이 담당 항목 "${lbl}" 에 댓글을 남겼습니다: ${text.slice(0, 80)}`);
    const tokens = (text.match(/@([^\s@,.:;!?()]+)/g) || []).map(t => t.slice(1));
    if (tokens.length) {
      const mentioned = new Set();
      sq.usersActive.all().forEach(u => {
        if (tokens.some(t => t.toLowerCase() === String(u.username).toLowerCase() || t === u.display_name)) mentioned.add(String(u.username).toLowerCase());
      });
      owners.forEach(u => mentioned.delete(u));
      notify(mentioned, user, 'mention', projectId, tKind, tId, `[${pn}] ${user.display_name}님이 "${lbl}" 댓글에서 회원님을 언급했습니다: ${text.slice(0, 80)}`);
    }
  }
}

// [사용자 의견 2026-11-25] 조치사항 작성자 (삭제는 작성자 · 관리자만)
//  - 직접 등록 조치사항(kind 'action')과 회의록 조치사항(meeting.actions[]) 모두 서버가 작성자를 정함 (화면이 보낸 값은 새 항목 + 관리자 복원일 때만 인정)
//  - 작성자 기록이 없는 예전 조치사항은 관리자만 삭제
const mtgActKey = (a, i, mid) => (a && typeof a.id === 'string' && a.id ? a.id : `${mid}-a${i}`);   // 화면 normActions 와 같은 규칙 (id 없는 예전 기록)
function stampActAuthor(target, src, user) {
  if (src) { if (src.createdBy) { target.createdBy = src.createdBy; target.createdByName = src.createdByName || ''; } else { delete target.createdBy; delete target.createdByName; } return; }
  const keep = user.role === 'admin' && typeof target.createdBy === 'string' && target.createdBy && q.userByName.get(target.createdBy);
  if (!keep) { target.createdBy = user.username; target.createdByName = user.display_name; }
}
// 회의록 저장: 남의 조치사항을 지웠으면 true (거부)
function stampMeetingActs(prev, data, user, mid) {
  const pm = new Map();
  (prev && Array.isArray(prev.actions) ? prev.actions : []).forEach((a, i) => { if (a && typeof a === 'object') pm.set(mtgActKey(a, i, mid), a); });
  const nl = Array.isArray(data.actions) ? data.actions : [];
  const nk = new Set();
  nl.forEach((a, i) => { if (a && typeof a === 'object') nk.add(mtgActKey(a, i, mid)); });
  if (user.role !== 'admin') for (const [k, a] of pm) if (!nk.has(k) && a.createdBy !== user.username) return true;
  nl.forEach((a, i) => { if (a && typeof a === 'object') stampActAuthor(a, pm.get(mtgActKey(a, i, mid)) || null, user); });
  return false;
}

// [사용자 의견 2026-11-27] WBS 대량 삭제 제한: 관리자 아닌 사용자 · 프로젝트별 10분 창
const WBS_DEL_LIMIT = (v => (v == null || v === '' || !Number.isFinite(Number(v)) ? 30 : Math.max(0, Math.floor(Number(v)))))(process.env.PMPIA_WBS_DEL_LIMIT);
const WBS_DEL_WIN_MS = 10 * 60 * 1000;
const wbsDelLog = new Map();   // 'userId|projectId' → [시각 ms ...]
let wbsBulkBlockR36 = null;   // [r36 8차 H3] 이 요청에서 WBS 삭제를 통째로 막을 프로젝트 id 집합
// 요청 전체를 먼저 세어 한도를 넘으면 그 프로젝트의 WBS 삭제를 모두 막음 (반쪽 삭제 방지)
function wbsBulkPrecheckR36(user, ops) {
  if (!WBS_DEL_LIMIT || user.role === 'admin') return null;
  const per = new Map();
  for (const op of ops) {
    if (!op || op.op !== 'del' || op.kind !== 'wbs' || typeof op.id !== 'string') continue;
    const cur = q.recGet.get('wbs', op.id);
    if (!cur || cur.deleted) continue;
    per.set(cur.project_id, (per.get(cur.project_id) || 0) + 1);
  }
  const now = Date.now(), block = new Set();
  for (const [pid, n] of per) {
    const used = (wbsDelLog.get(user.id + '|' + pid) || []).filter(t => now - t < WBS_DEL_WIN_MS).length;
    if (used + n > WBS_DEL_LIMIT) { block.add(pid); audit(user.username, 'wbs-bulk-del-blocked', `프로젝트 ${pid} · 요청 ${n}건 (10분 안 이미 ${used}건) — 한 건도 지우지 않음`); }
  }
  return block.size ? block : null;
}
function wbsDelAllowed(user, projectId) {
  if (!WBS_DEL_LIMIT || user.role === 'admin') return true;
  const k = user.id + '|' + projectId, now = Date.now();
  const a = (wbsDelLog.get(k) || []).filter(t => now - t < WBS_DEL_WIN_MS);
  if (a.length >= WBS_DEL_LIMIT) {
    if (!a.blocked) audit(user.username, 'wbs-bulk-del-blocked', `프로젝트 ${projectId} · 10분 안 ${WBS_DEL_LIMIT}건 넘게 삭제 시도`);
    a.blocked = true; wbsDelLog.set(k, a); return false;
  }
  a.push(now); wbsDelLog.set(k, a); return true;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of wbsDelLog) if (!a.some(t => now - t < WBS_DEL_WIN_MS)) wbsDelLog.delete(k); }, WBS_DEL_WIN_MS).unref();
function applyOp(op, user) {
  const kind = op && op.kind;
  const id = op && op.id;
  if (!ALL_KINDS.has(kind)) return { ok: false, error: 'invalid-kind' };
  if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, error: 'invalid-id' };

  const cur = q.recGet.get(kind, id);
  const curVersion = cur && !cur.deleted ? cur.version : 0;
  const base = Number(op.baseVersion) || 0;
  // 응답에 담는 현재 값: 볼 권한이 있는 것만 (계약정보는 관리자 · PM 만)
  const safeCur = () => {
    if (!cur) return { kind, id, deleted: true, version: 0 };
    if (cur.deleted) return toClient(cur);
    if (!canReadRec(user, cur)) return { kind, id, deleted: true, version: curVersion };
    return stripContract(toClient(cur), kind === 'project' ? projectAccessOf(user, cur) : 'manage');
  };
  const conflict = () => ({ ok: false, error: 'conflict', kind, id, current: safeCur() });
  const who = user.display_name || user.username;
  const at = nowIso();
  const forbid = () => ({ ok: false, error: 'forbidden', kind, id, current: safeCur() });

  // 프로젝트별 권한
  let level = 'manage';
  if (kind === 'project') {
    if (op.op === 'put' && cur && cur.deleted && user.role !== 'admin') return forbid();   // 삭제된 프로젝트 되살리기는 관리자만
    if (op.op === 'put' && !cur && user.role !== 'admin' && user.role !== 'pm') return forbid();   // [사용자 의견 2026-11-26] 새 프로젝트는 관리자 · 프로젝트 관리자만
    if (cur && !cur.deleted) level = projectAccessOf(user, cur);
    if (op.op === 'put' && cur && !cur.deleted) {
      if (ACCESS_RANK[level] < 2) return forbid();
      const pa = normAccess(safeJson(cur.data).access), na = normAccess(op.data && op.data.access);
      if (JSON.stringify(pa) !== JSON.stringify(na) && level !== 'manage') return forbid();   // 접근 권한 변경은 관리자 · PM
    }
  } else if (PROJECT_KINDS.includes(kind)) {
    const pid = op.op === 'put' ? op.projectId : (cur ? cur.project_id : null);
    const pRec = pid ? getProj(pid) : null;
    const need = kind === 'comment' ? 1 : FINANCE_KINDS.includes(kind) ? 3 : 2;
    if (pRec && !pRec.deleted) {   // 없는 프로젝트는 아래에서 no-project 로 처리
      level = projectAccessOf(user, pRec);
      if (ACCESS_RANK[level] < need) return forbid();
    }
    // 기존 항목은 보낸 projectId 와 관계없이 원래 프로젝트 권한도 필요
    if (cur && !cur.deleted && cur.project_id && cur.project_id !== pid && ACCESS_RANK[accessFor(user, cur.project_id)] < need) return forbid();
  } else if ((kind === 'codeGroup' || kind === 'code') && user.role !== 'admin') {
    return forbid();   // 공통코드는 관리자만 변경
  }

  if (op.op === 'put') {
    if (curVersion !== base) return conflict();
    const data = op.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'invalid-data', kind, id };
    data.id = id;
    const prevData = cur && !cur.deleted ? safeJson(cur.data) : null;
    if (kind === 'comment') {
      if (prevData && prevData.author !== user.username && user.role !== 'admin') return forbid();
      if (!String(data.text || '').trim()) return { ok: false, error: 'invalid-data', kind, id };
      // 작성자는 로그인 계정으로 고정. 지워진 댓글 되살리기는 본인 · 관리자일 때 원래 작성자 유지, 관리자의 복원 · 가져오기는 있는 계정이면 그 작성자 유지
      const old = cur && cur.deleted ? safeJson(cur.data) : null;
      const isAdmin = user.role === 'admin';
      const orig = !prevData && isAdmin && !(old && old.author) && typeof data.author === 'string' && data.author ? q.userByName.get(data.author) : null;
      if (prevData) { data.author = prevData.author; data.authorName = prevData.authorName; }
      else if (old && old.author && (isAdmin || old.author === user.username)) { data.author = old.author; data.authorName = old.authorName; }
      else if (orig) { data.author = orig.username; data.authorName = orig.display_name; }
      else { data.author = user.username; data.authorName = user.display_name; }
    }
    if (kind === 'action') stampActAuthor(data, prevData || (cur && cur.deleted ? safeJson(cur.data) : null), user);
    if (kind === 'meeting' && stampMeetingActs(prevData, data, user, id)) return forbid();
    // 승인 · 승인된 기준선의 수정 · 승인 취소는 관리자 · PM 만
    if (kind === 'baseline' && level !== 'manage' && ((prevData && prevData.status === '승인') || data.status === '승인')) return forbid();
    if (kind === 'project' && !prevData && user.role !== 'admin') {   // 만든 사람은 PM ([사용자 의견 2026-11-26] 공개 프로젝트도)
      const a = data.access && typeof data.access === 'object' && !Array.isArray(data.access) ? data.access : { mode: 'all' };
      a.users = { ...(a.users && typeof a.users === 'object' ? a.users : {}), [String(user.username).toLowerCase()]: 'PM' };
      data.access = a;
    }
    // 접근 프로젝트가 지정된 사용자가 새 프로젝트를 만들면 그 사용자의 목록에 추가 (만들자마자 안 보이지 않게)
    if (kind === 'project' && !prevData && user.role !== 'admin') {
      const scope = scopeSet(user);
      if (scope && !scope.has(id)) {
        scope.add(id);
        db.prepare('UPDATE users SET project_scope = ? WHERE id = ?').run(JSON.stringify([...scope]), user.id);
      }
    }
    if (kind === 'project' && data.access) data.access = normAccess(data.access);   // 잘못된 키 · 값 정리
    if (kind === 'project') {   // 계약정보는 관리자 · PM 만 변경 (모르는 사용자가 보낸 값은 무시하고 기존 값 유지)
      CONTRACT_FIELDS.forEach(k => {
        if (level === 'manage' && data[k] !== undefined) return;   // 관리자 · PM: 보낸 값 반영 ('' 이면 지움)
        if (prevData && k in prevData) data[k] = prevData[k]; else delete data[k];   // 키가 없으면 권한과 관계없이 기존 값 유지
      });
    }
    let projectId = null;
    if (PROJECT_KINDS.includes(kind)) {
      projectId = op.projectId;
      if (typeof projectId !== 'string' || !ID_RE.test(projectId) || !q.projectAlive.get(projectId)) {
        return { ok: false, error: 'no-project', kind, id };
      }
    }
    if (kind === 'comment') {   // 댓글 대상: 수정 시 바꿀 수 없고, 새 댓글은 같은 프로젝트의 살아 있는 항목에만
      if (prevData) { data.ownerKind = prevData.ownerKind; data.ownerId = prevData.ownerId; }
      else {
        const okRef = COMMENTABLE.has(data.ownerKind) && typeof data.ownerId === 'string' && ID_RE.test(data.ownerId);
        const t = okRef ? q.recGet.get(data.ownerKind, data.ownerId) : null;
        if (!okRef || (t && !t.deleted && t.project_id !== projectId)) return { ok: false, error: 'invalid-data', kind, id };
        if (!t || t.deleted) return { ok: false, error: 'no-target', kind, id };   // 대상이 없거나 지워짐 (화면은 댓글을 정리하고 따로 안내)
      }
    }
    const json = JSON.stringify(data);
    if (json.length > MAX_RECORD) return { ok: false, error: 'too-large', kind, id };
    const version = (cur ? cur.version : 0) + 1;
    q.recUpsert.run(kind, id, projectId, json, version, at, who, nextSeq());
    if (syncMemo && (kind === 'project' || kind === 'member')) { syncMemo.proj.clear(); syncMemo.members.clear(); }
    // 지운 레코드를 되살리면 그 삭제 때 함께 숨긴 첨부도 되살림 (같은 삭제 seq · 같은 프로젝트만)
    let nf = 0;
    if (cur && cur.deleted) nf = kind === 'project' ? q.fileRestoreProject.run(id, cur.seq).changes : projectId ? q.fileRestoreOwner.run(projectId, kind, id, cur.seq).changes : 0;
    // [R4-묶음B] R3-U2-11: 화면이 보낸 변경 출처(예: '업로드: 산출물_양식.csv')를 이력 항목 이름 뒤에 [ ] 로 붙임 (형식은 그대로)
    const via = typeof op.via === 'string' && /^업로드: \S/.test(op.via) ? ` [${op.via.trim().replace(/[\x00-\x1F\[\]]/g, ' ').slice(0, 100)}]` : '';
    if (cur && !cur.deleted) {
      let prev = {};
      try { prev = JSON.parse(cur.data || '{}'); } catch (e) { prev = {}; }
      const changes = diffData(prev, data);
      if (changes.length) addHistory(user, at, 'update', kind, id, projectId, data, { changes, labelSuffix: via, ver: version });
    } else {
      addHistory(user, at, cur && cur.deleted && kind === 'project' ? 'restore' : 'create', kind, id, projectId, data, { snapshot: data, labelSuffix: (nf ? ` (첨부 ${nf}건 함께 복원)` : '') + via, ver: version });
    }
    if (projectId) { try { notifyOnPut(user, kind, id, projectId, prevData, data); } catch (e) { console.error(e); } }
    return { ok: true, kind, id, version };
  }

  if (op.op === 'del') {
    if (!cur || cur.deleted) return { ok: true, kind, id, version: cur ? cur.version : 0, deleted: true };
    if (kind === 'project' && user.role !== 'admin') return forbid();   // 충돌 응답보다 먼저 거부 (권한 밖 내용 노출 방지)
    if (curVersion !== base) return conflict();
    if (kind === 'comment' && safeJson(cur.data).author !== user.username && user.role !== 'admin') return forbid();
    if (kind === 'action' && safeJson(cur.data).createdBy !== user.username && user.role !== 'admin') return forbid();   // 조치사항: 작성자 · 관리자만
    if (kind === 'baseline' && safeJson(cur.data).status === '승인' && level !== 'manage') return forbid();
    if (kind === 'wbs' && ((wbsBulkBlockR36 && wbsBulkBlockR36.has(cur.project_id)) || !wbsDelAllowed(user, cur.project_id))) return { ...forbid(), reason: 'wbs-bulk' };   // [사용자 의견 2026-11-27] · [r36] 묶음 전체 차단
    const seq = nextSeq();
    let prev = {};
    try { prev = JSON.parse(cur.data || '{}'); } catch (e) { prev = {}; }
    let suffix = '';
    if (kind === 'project') {
      const n = q.childCount.get(id).c;
      if (n) suffix = ` (하위 데이터 ${n}건 함께 삭제)`;
    }
    q.recDelete.run(at, who, seq, kind, id);
    if (kind === 'project') {
      q.recDeleteChildren.run(at, who, seq, id);
      q.fileDeleteProject.run(user.username, at, seq, id);   // 첨부도 숨김 (파일은 보존, 되살릴 때 seq 로 찾음)
    } else if (kind !== 'comment' && cur.project_id) {   // 딸린 댓글 · 첨부도 함께 숨김 (파일은 보존)
      const nc = q.cmtDeleteOwner.run(at, who, seq, cur.project_id, kind, id).changes;
      const nf = q.fileDeleteOwner.run(user.username, at, seq, cur.project_id, kind, id).changes;
      const parts = [nc ? `댓글 ${nc}건` : '', nf ? `첨부 ${nf}건` : ''].filter(Boolean);
      if (parts.length) suffix = ` (${parts.join(' · ')} 함께 삭제)`;
    }
    if (syncMemo && (kind === 'project' || kind === 'member')) { syncMemo.proj.clear(); syncMemo.members.clear(); }
    addHistory(user, at, 'delete', kind, id, cur.project_id, prev, { snapshot: prev, labelSuffix: suffix, ver: cur.version + 1 });
    return { ok: true, kind, id, version: cur.version + 1, deleted: true };
  }
  return { ok: false, error: 'invalid-op', kind, id };
}

// ------------------------------------------------------------
// 라우팅
// ------------------------------------------------------------
async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  // 상태 변경 요청은 커스텀 헤더 필수 (CSRF 방지)
  if (method !== 'GET' && req.headers['x-pmpia'] !== '1') throw new HttpError(403, '잘못된 요청입니다.');

  if (p === '/api/health' && method === 'GET') return send(res, 200, { ok: true });
  if (p === '/api/config' && method === 'GET') return send(res, 200, { signup: SEC.signup, pwPolicy: SEC.pwPolicy, pwReset: mailReady(), maxFileMB: MAX_FILE / 1048576 });

  // ---------- 첨부 파일 ----------
  if (p === '/api/files' && method === 'POST') {
    const s = requireReady(req);
    const sp = url.searchParams;
    const projectId = sp.get('projectId') || '', ownerKind = sp.get('ownerKind') || '', ownerId = sp.get('ownerId') || '';
    if (!ID_RE.test(projectId) || !q.projectAlive.get(projectId)) throw new HttpError(400, '프로젝트를 찾을 수 없습니다.');
    // [사용자 의견 2026-11-23] ownerKind 'project' (ownerId = projectId): WBS 업로드 원본 엑셀 버전 보관
    const projOwner = ownerKind === 'project' && ownerId === projectId;
    if ((!PROJECT_KINDS.includes(ownerKind) && !projOwner) || !ID_RE.test(ownerId)) throw new HttpError(400, '첨부 대상이 올바르지 않습니다.');
    if (ACCESS_RANK[accessFor(s.user, projectId)] < 2) throw new HttpError(403, '이 프로젝트에 파일을 올릴 권한이 없습니다.');
    const owner = q.recGet.get(ownerKind, ownerId);
    if (!owner || owner.deleted || (!projOwner && owner.project_id !== projectId)) throw new HttpError(400, '첨부 대상 항목을 찾을 수 없습니다. 항목이 저장된 뒤 다시 시도하세요.');
    let name = '';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch (e) { name = ''; }
    name = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 200);
    if (!name) throw new HttpError(400, '파일 이름이 없습니다.');
    const tooBig = () => new HttpError(413, `파일은 ${MAX_FILE / 1048576}MB 까지 올릴 수 있습니다.`);
    const noSpace = () => new HttpError(507, '첨부 파일 저장 공간 한도를 넘었습니다. 관리자에게 문의하세요.');
    if (Number(req.headers['content-length'] || 0) > MAX_FILE) throw tooBig();
    if (q.fileTotal.get().s + Number(req.headers['content-length'] || 0) > MAX_TOTAL) throw noSpace();
    const id = crypto.randomBytes(12).toString('hex');
    const tmp = path.join(FILE_DIR, id + '.part');
    const out = fs.createWriteStream(tmp);
    let size;
    try {
      size = await new Promise((resolve, reject) => {
        let n = 0, done = false;
        // 실패 · 중단 시 쓰기 스트림을 닫음 (파일 핸들 · .part 남지 않게). 응답(413 등)을 보낼 수 있게 req 는 끊지 않음
        const fail = e => { if (done) return; done = true; req.unpipe(out); out.destroy(); reject(e); };
        req.on('data', c => { n += c.length; if (n > MAX_FILE) fail(tooBig()); });
        const aborted = () => fail(new HttpError(400, '업로드가 중단되었습니다.'));   // 접속자가 끊은 것은 서버 오류로 기록하지 않음
        req.on('error', aborted);
        req.on('close', () => { if (!req.complete) aborted(); });
        out.on('error', fail);
        out.on('finish', () => { if (!done) { done = true; resolve(n); } });
        req.pipe(out);
      });
    } catch (e) {
      if (!out.closed) await new Promise(r => out.once('close', r));
      try { fs.unlinkSync(tmp); } catch (_) { /* 무시 */ }
      throw e;
    }
    if (!size) { try { fs.unlinkSync(tmp); } catch (_) {} throw new HttpError(400, '빈 파일입니다.'); }
    if (q.fileTotal.get().s + size > MAX_TOTAL) { try { fs.unlinkSync(tmp); } catch (_) {} throw noSpace(); }
    try { fs.renameSync(tmp, path.join(FILE_DIR, id)); }
    catch (e) { try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
    const mime = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100);
    const at = nowIso();
    q.fileInsert.run(id, projectId, ownerKind, ownerId, name, size, mime, s.user.username, s.user.display_name, at);
    addHistory(s.user, at, 'create', 'file', id, projectId, { name }, { snapshot: { 파일명: name, 크기: fmtSize(size), 첨부대상: `${ownerKind}:${ownerId}` } });
    return send(res, 200, { file: fileOut(q.fileGet.get(id)) });
  }
  if (p === '/api/files' && method === 'GET') {
    const s = requireReady(req);
    const sp = url.searchParams;
    const ownerKind = sp.get('ownerKind'), ownerId = sp.get('ownerId'), projectId = sp.get('projectId');
    let rows;
    if (ownerKind && ownerId) rows = q.fileByOwner.all(ownerKind, ownerId);
    else if (projectId) rows = q.fileByProject.all(projectId);
    else throw new HttpError(400, 'projectId 또는 첨부 대상이 필요합니다.');
    const amap = accessMap(s.user);
    rows = rows.filter(f => ACCESS_RANK[amap.get(f.project_id) || 'none'] >= 1);
    return send(res, 200, { files: rows.map(fileOut) });
  }
  const mFile = p.match(/^\/api\/files\/([a-f0-9]{24})$/);
  if (mFile && method === 'GET') {
    const s = requireReady(req);
    const f = q.fileGet.get(mFile[1]);
    const fp = f ? path.join(FILE_DIR, f.id) : '';
    if (!f || f.deleted || !fs.existsSync(fp)) throw new HttpError(404, '파일이 없습니다.');
    if (ACCESS_RANK[accessFor(s.user, f.project_id)] < 1) throw new HttpError(404, '파일이 없습니다.');
    const ascii = f.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    // 파일 잠금(EPERM/EBUSY) · 삭제 등 읽기 오류가 나도 서버가 죽지 않게 처리, 내려받기 취소 시 파일 닫음
    if (res.destroyed || req.socket.destroyed) return;   // [2026-12-06] 이미 끊긴 요청은 파일을 열지 않음 (핸들 누수 방지)
    const rs = fs.createReadStream(fp);
    rs.once('open', fd => {
      if (rs.destroyed) return;
      let size = f.size;
      try { size = fs.fstatSync(fd).size; } catch (e) { /* DB 값 사용 */ }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/octet-stream',   // 항상 다운로드 (브라우저에서 실행·표시 안 함)
        'Content-Length': size,
        'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        'Cache-Control': 'no-store'
      });
      rs.pipe(res);
    });
    rs.on('error', e => {
      console.error(`첨부 파일 읽기 실패 (${f.id}): ${e.code || e.message}`);
      if (!res.headersSent) send(res, 503, { error: '파일을 읽을 수 없습니다. 잠시 후 다시 시도하세요.' });
      else res.destroy();
    });
    res.on('close', () => rs.destroy());
    return;
  }
  if (mFile && method === 'DELETE') {
    const s = requireReady(req);
    const f = q.fileGet.get(mFile[1]);
    if (!f || f.deleted) throw new HttpError(404, '파일이 없습니다.');
    if (s.user.role !== 'admin' && f.uploaded_by !== s.user.username) throw new HttpError(403, '올린 사람 또는 관리자만 삭제할 수 있습니다.');
    if (ACCESS_RANK[accessFor(s.user, f.project_id)] < 2) throw new HttpError(403, '이 프로젝트를 수정할 권한이 없습니다.');
    const at = nowIso();
    q.fileDelete.run(s.user.username, at, f.id);   // 기록 보존을 위해 파일은 남기고 숨김 처리
    addHistory(s.user, at, 'delete', 'file', f.id, f.project_id, { name: f.name }, { snapshot: { 파일명: f.name, 크기: fmtSize(f.size), 첨부대상: `${f.owner_kind}:${f.owner_id}` } });
    return send(res, 200, { ok: true });
  }

  // ---------- [사용자 의견 2026-11-30] 비밀번호 찾기 (메일 재설정 링크) ----------
  if (p === '/api/password/forgot' && method === 'POST') {
    if (!mailReady()) throw new HttpError(400, '비밀번호 찾기를 쓸 수 없습니다. 관리자에게 문의하세요.');
    const body = (await readJson(req, SMALL_BODY)) || {};
    const username = String(body.username || '').trim(), email = String(body.email || '').trim().toLowerCase();
    const ip = limitIp(clientIp(req));
    if (hitLimit(resetIpHits, ip, 5) || (USERNAME_RE.test(username) && hitLimit(resetUserHits, username.toLowerCase(), 3)))
      throw new HttpError(429, '요청이 너무 많습니다. 1시간 뒤에 다시 시도하세요.');
    const u = USERNAME_RE.test(username) ? q.userByName.get(username) : null;
    const full = u ? q.userById.get(u.id) : null;
    // 아이디 · 이메일이 맞고 사용 중인 계정일 때만 메일을 보냄 (화면에는 늘 같은 답 → 아이디 · 이메일이 맞는지 알 수 없음)
    if (full && !full.pending && full.active && !userExpired(full) && full.email && full.email.toLowerCase() === email) {
      const token = crypto.randomBytes(32).toString('hex');
      db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL').run(full.id);
      db.prepare('INSERT INTO password_resets (token_hash, user_id, created_at, expires_at, ip) VALUES (?, ?, ?, ?, ?)')
        .run(sha256(token), full.id, nowIso(), new Date(Date.now() + RESET_MINUTES * 60000).toISOString(), clientIp(req));
      const link = `${String(MAIL.publicUrl).replace(/\/+$/, '')}/#reset=${token}`;
      audit(full.username, 'password-reset-request', clientIp(req));
      smtpSend(MAIL, { to: full.email, subject: '[PMPia] 비밀번호 재설정 안내',
        text: `${full.display_name || full.username}님, PMPia 비밀번호 재설정 요청을 받았습니다.\n\n아래 링크를 ${RESET_MINUTES}분 안에 열어 새 비밀번호를 정하세요. 링크는 한 번만 쓸 수 있습니다.\n\n${link}\n\n직접 요청하지 않았다면 이 메일을 무시하세요. 비밀번호는 바뀌지 않습니다.\n\n아이디: ${full.username}\n요청 시각: ${new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}\n` })
        .catch(e => { console.error('[mail]', e.message); audit(full.username, 'password-reset-mail-fail', e.message.slice(0, 200)); });
    } else {
      audit(username && USERNAME_RE.test(username) ? username : '-', 'password-reset-miss', clientIp(req));
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/password/reset' && method === 'POST') {
    const body = (await readJson(req, SMALL_BODY)) || {};
    const token = String(body.token || '');
    const bad = () => new HttpError(400, '링크가 만료되었거나 이미 사용되었습니다. 비밀번호 찾기를 다시 해 주세요.');
    if (!/^[a-f0-9]{64}$/.test(token)) throw bad();
    const r = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(sha256(token));
    if (!r || r.used_at || r.expires_at < nowIso()) throw bad();
    const u = q.userById.get(r.user_id);
    if (!u || u.pending || !u.active || userExpired(u)) throw bad();
    if (body.check) return send(res, 200, { ok: true, username: u.username });   // 링크를 열 때 확인만
    checkNewPassword(body.password, u.username);
    tx(() => {
      db.prepare('UPDATE users SET pw_hash = ?, must_change_pw = 0 WHERE id = ?').run(hashPassword(body.password), u.id);
      db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(nowIso(), r.token_hash);
      db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL').run(u.id);
      q.sessDelUser.run(u.id);
    });
    clearLoginLocks(u.username);
    audit(u.username, 'password-reset', clientIp(req));
    return send(res, 200, { ok: true, username: u.username });
  }
  if (p === '/api/me/email' && method === 'PUT') {
    const s = requireReady(req);
    const body = (await readJson(req, SMALL_BODY)) || {};
    const email = normEmail(body.email);
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, s.user.id);
    audit(s.user.username, 'email-change', email ? '이메일 등록 · 변경' : '이메일 삭제');
    return send(res, 200, { user: selfUser(q.userById.get(s.user.id)) });
  }

  // ---------- 가입 신청 (관리자 승인 필요) ----------
  if (p === '/api/signup' && method === 'POST') {
    if (!SEC.signup) throw new HttpError(403, '가입 신청을 받지 않습니다. 관리자에게 문의하세요.');
    checkSignupLimit(req);
    const body = (await readJson(req, SMALL_BODY)) || {};
    const username = String(body.username || '').trim();
    const displayName = String(body.displayName || '').trim();
    const note = String(body.note || '').trim().slice(0, 100);
    if (!USERNAME_RE.test(username)) throw new HttpError(400, '아이디는 영문/숫자/_.- 2~32자입니다.');
    if (!displayName || displayName.length > 40) throw new HttpError(400, '이름을 입력하세요. (40자 이내)');
    checkNewPassword(body.password, username);   // [KISA 2026-11-26]
    purgeOldSignups();
    if (q.pendingCount.get().c >= 50) throw new HttpError(429, '승인 대기 중인 신청이 너무 많습니다. 관리자에게 문의하세요.');
    if (q.userByName.get(username)) { recordSignup(req); throw new HttpError(409, '이미 사용 중인 아이디입니다.'); }   // 아이디 확인 반복도 횟수 제한
    const email = normEmail(body.email);
    q.userInsertPending.run(username, displayName, hashPassword(body.password), nowIso(), note);
    if (email) db.prepare('UPDATE users SET email = ? WHERE username = ?').run(email, username);
    recordSignup(req);
    audit(username, 'signup-request', `${displayName} / ${clientIp(req)}${note ? ' / ' + note : ''}`);
    return send(res, 200, { ok: true });
  }

  // ---------- 인증 ----------
  if (p === '/api/login' && method === 'POST') {
    const body = (await readJson(req, SMALL_BODY)) || {};
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    // 형식이 잘못된 요청은 아이디 원문을 기록(실패 목록 · 감사 로그)에 남기지 않고 거부
    if (typeof body.password !== 'string' || body.password.length > 256 || !USERNAME_RE.test(username)) {
      recordLoginFail(loginFailsUnknown, limitIp(clientIp(req)) + '|*invalid');
      throw new HttpError(401, '아이디 또는 비밀번호가 올바르지 않습니다.');
    }
    const ip = limitIp(clientIp(req));
    const key = loginKey(req, username);
    const u = q.userByName.get(username);
    const lf = u ? loginFails : loginFailsUnknown, uf = u ? userFails : userFailsUnknown;
    const lockOn = SEC.loginLock;   // [사용자 의견 2026-11-30] 로그인 실패 잠금 켜고 끔 (실패 기록 · 감사 로그는 그대로)
    if (lockOn) checkLoginLock(lf, key);
    const n = lockOn ? userFailCount(uf, username) : 0;
    if (n) {
      await new Promise(r => setTimeout(r, Math.min(200 * 2 ** n, 5000)));   // 같은 아이디 실패가 이어지면 응답을 늦춤
      checkLoginLock(lf, key);   // 기다리는 동안 잠겼으면 거부
    }
    // 확인 전에 실패로 먼저 기록 (성공하면 지움): 비밀번호 확인을 기다리는 동안 들어온 동시 요청도 5회 잠금에 걸림
    recordLoginFail(lf, key);
    recordUserFail(uf, username);
    // 없는 아이디: 응답 시간을 맞추려고 가짜 해시를 계산 (실패가 많은 IP 면 진행 중인 계산을 함께 기다림 · CPU 보호)
    //  - 없는 아이디는 반드시 실패 → 기다리기 전에 IP 실패를 기록 (동시에 몰려온 요청도 31번째부터 한도에 걸림)
    const flood = !u && ipOverLimit(ip);
    if (!u) recordIpFail(ip);
    let ok = false;
    if (u) ok = await verifyPasswordAsync(body.password, u.pw_hash);
    else await dummyVerify(body.password, flood);
    if (!ok) {
      if (u) recordIpFail(ip);
      if (flood) auditLoginFlood(ip); else audit(username, 'login-fail', clientIp(req));
      throw new HttpError(401, '아이디 또는 비밀번호가 올바르지 않습니다.');
    }
    loginFails.delete(key);
    userFails.delete(username.toLowerCase());
    // 비밀번호가 맞는 경우에만 계정 상태를 알려줌
    if (u.pending) throw new HttpError(403, '가입 승인 대기 중입니다. 관리자가 승인하면 로그인할 수 있습니다.');
    if (!u.active) throw new HttpError(403, '사용이 중지된 계정입니다. 관리자에게 문의하세요.');
    if (userExpired(u)) { audit(u.username, 'login-expired', `사용 종료일 ${u.expires_on}`); throw new HttpError(403, `사용 기간(${u.expires_on}까지)이 끝난 계정입니다. 관리자에게 문의하세요.`); }
    // [KISA 2026-11-26] 지금 규칙에 맞지 않는 예전 비밀번호는 로그인 후 바로 바꾸게 함
    if (!u.must_change_pw && passwordProblem(body.password, u.username)) {
      db.prepare('UPDATE users SET must_change_pw = 1 WHERE id = ?').run(u.id);
      audit(u.username, 'pw-policy-change-required', '비밀번호 규칙 미충족 → 변경 요구');
    }
    const token = crypto.randomBytes(32).toString('hex');
    const exp = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
    q.sessInsert.run(token, u.id, nowIso(), exp, nowIso());
    db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(nowIso(), u.id);
    audit(u.username, 'login', clientIp(req));
    return send(res, 200, { user: selfUser(q.userById.get(u.id)) },
      { 'Set-Cookie': sessionCookie(token, SESSION_HOURS * 3600, req) });
  }
  if (p === '/api/logout' && method === 'POST') {
    const s = getSession(req);
    if (s) { q.sessDel.run(s.token); audit(s.user.username, 'logout', clientIp(req)); }
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0, req) });
  }
  if (p === '/api/me' && method === 'GET') {
    const s = getSession(req);
    return send(res, 200, { user: s ? selfUser(s.user) : null });
  }
  if (p === '/api/me/password' && method === 'POST') {
    const s = requireUser(req);
    const body = (await readJson(req, SMALL_BODY)) || {};
    // [KISA 2026-11-26] 현재 비밀번호 틀림: 계정마다 15분에 5번까지 (세션을 가로챈 사람이 비밀번호를 맞혀 보지 못하게)
    const pk = s.user.id, cutoff = Date.now() - PWCHG_WINDOW;
    const fails = (pwChangeFails.get(pk) || []).filter(t => t > cutoff);
    if (fails.length >= PWCHG_MAX) throw new HttpError(429, '현재 비밀번호를 여러 번 틀렸습니다. 15분 후 다시 시도하세요.');
    fails.push(Date.now()); pwChangeFails.set(pk, fails); capMap(pwChangeFails, 10000);   // 확인 전에 먼저 기록 (동시 요청도 횟수에 걸림)
    if (typeof body.current !== 'string' || body.current.length > 256 || !(await verifyPasswordAsync(body.current, s.user.pw_hash))) {
      audit(s.user.username, 'password-change-fail', clientIp(req));
      throw new HttpError(400, '현재 비밀번호가 올바르지 않습니다.');
    }
    fails.pop();
    checkNewPassword(body.next, s.user.username);
    if (body.next === body.current) throw new HttpError(400, '새 비밀번호가 현재 비밀번호와 같습니다.');
    pwChangeFails.delete(pk);
    db.prepare('UPDATE users SET pw_hash = ?, must_change_pw = 0 WHERE id = ?').run(hashPassword(body.next), s.user.id);
    q.sessDelUserExcept.run(s.user.id, s.token);
    audit(s.user.username, 'password-change');
    return send(res, 200, { user: selfUser(q.userById.get(s.user.id)) });
  }
  if (p === '/api/me/prefs' && method === 'PUT') {   // [사용자 의견 2026-11-25] 개인 설정 저장 (본인)
    const s = requireUser(req);
    const body = (await readJson(req, SMALL_BODY)) || {};
    const prefs = cleanPrefs(body.prefs);
    db.prepare('UPDATE users SET prefs = ? WHERE id = ?').run(JSON.stringify(prefs), s.user.id);
    return send(res, 200, { prefs });
  }

  // ---------- 내 할 일 (본인만 보는 개인 일정) ----------
  if (p === '/api/me/todos' && method === 'GET') {
    const s = requireReady(req);
    const items = db.prepare('SELECT data FROM todos WHERE username = ?').all(s.user.username).map(r => { try { return JSON.parse(r.data); } catch (e) { return null; } }).filter(Boolean);
    return send(res, 200, { items });
  }
  const mTodo = p.match(/^\/api\/me\/todos\/([A-Za-z0-9_\-]{1,80})$/);
  if (mTodo && (method === 'PUT' || method === 'DELETE')) {
    const s = requireReady(req);
    const own = db.prepare('SELECT username FROM todos WHERE id = ?').get(mTodo[1]);
    if (own && String(own.username).toLowerCase() !== String(s.user.username).toLowerCase()) throw new HttpError(404, '할 일을 찾을 수 없습니다.');
    if (method === 'DELETE') { db.prepare('DELETE FROM todos WHERE id = ? AND username = ?').run(mTodo[1], s.user.username); return send(res, 200, { ok: true }); }
    const b0 = (await readJson(req, SMALL_BODY)) || {};
    // [R2-묶음1] 보낸 칸만 바꿈 (두 탭에서 다른 칸을 고쳐도 서로 덮지 않음). 새 항목이면 보낸 값으로 만듦
    let prev = null;
    if (own) { const row = db.prepare('SELECT data FROM todos WHERE id = ?').get(mTodo[1]); try { prev = JSON.parse(row.data); } catch (e) { prev = null; } }
    const b = { ...(prev || {}), ...b0 };
    // QC1-09: 실재하는 날짜 · 00:00~23:59 시간만 (빈칸 허용)
    //  [R3-묶음A] R2-U1-01: 1990~2100년 밖(키보드 입력 중 생긴 0002년 같은 값)은 거부
    const realDate = v => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v); if (!m || +m[1] < 1990 || +m[1] > 2100) return false; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]; };
    //  (이번에 보낸 칸만 엄격히 검사 · 예전에 저장된 잘못된 값은 빈칸으로 정리)
    const dateIn = (v, label, k) => { if (v == null || v === '') return ''; if (typeof v === 'string' && realDate(v)) return v; if (!(k in b0)) return ''; throw new HttpError(400, `${label} 형식이 올바르지 않습니다. (1990-01-01 ~ 2100-12-31, 예: 2026-11-22)`); };
    let time = b.time == null || b.time === '' ? '' : (typeof b.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time) ? b.time : null);
    if (time === null) { if ('time' in b0) throw new HttpError(400, '시간 형식이 올바르지 않습니다. (00:00 ~ 23:59)'); time = ''; }
    const title = String(b.title || '').trim().slice(0, 200);
    if (!title) throw new HttpError(400, '할 일 내용을 입력하세요.');
    if (!own && db.prepare('SELECT COUNT(*) AS c FROM todos WHERE username = ?').get(s.user.username).c >= 3000) throw new HttpError(400, '할 일이 너무 많습니다. 완료된 항목을 정리하세요.');
    const done = !!b.done;
    const item = { id: mTodo[1], title, date: dateIn(b.date, '날짜', 'date'), time, note: String(b.note || '').slice(0, 2000),
      done, doneDate: done ? (dateIn(b.doneDate, '완료일', 'doneDate') || nowIso().slice(0, 10)) : '', createdAt: String(b.createdAt || nowIso()).slice(0, 30), updatedAt: nowIso() };
    db.prepare('INSERT INTO todos (id, username, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
      .run(item.id, s.user.username, JSON.stringify(item), item.updatedAt);
    return send(res, 200, { item });
  }

  // ---------- 데이터 ----------
  if (p === '/api/data' && method === 'GET') {
    const s = requireReady(req);
    const seq = currentSeq();
    const amap = accessMap(s.user);
    return send(res, 200, { seq, records: q.recAll.all().filter(r => visibleTo(amap, r)).map(r => stripContract(toClient(r), amap.get(r.id))) });
  }
  if (p === '/api/changes' && method === 'GET') {
    const s = requireReady(req);
    const since = Number(url.searchParams.get('since')) || 0;
    const rows = q.recSince.all(since);
    if (!rows.length) return send(res, 200, { seq: currentSeq(), more: false, changes: [] });   // 바뀐 것이 없으면 권한표 계산 생략
    const seq = rows.length ? rows[rows.length - 1].seq : currentSeq();
    const amap = accessMap(s.user);
    const changes = [];
    rows.forEach(r => {
      if (visibleTo(amap, r)) changes.push(stripContract(toClient(r), amap.get(r.id)));
      else if (since > 0 && (r.kind === 'project' || r.deleted)) changes.push({ kind: r.kind, id: r.id, projectId: r.project_id || null, data: null, version: r.version, deleted: true });   // 권한이 없어진 프로젝트 · 삭제된 항목은 화면에서 제거
    });
    return send(res, 200, { seq, more: rows.length >= 5000, changes });
  }
  if (p === '/api/sync' && method === 'POST') {
    const s = requireReady(req);
    const body = await readJson(req);
    const ops = Array.isArray(body.ops) ? body.ops : [];
    if (ops.length > 20000) throw new HttpError(413, '한 번에 처리할 수 있는 변경이 너무 많습니다.');
    const isCmtPut = op => op && op.op === 'put' && op.kind === 'comment';
    syncMemo = { proj: new Map(), members: new Map() };
    notifBatch = new Map();
    wbsBulkBlockR36 = wbsBulkPrecheckR36(s.user, ops);   // [r36 8차 H3]
    let results;
    try {
      results = tx(() => {   // 항목별 변경 이력은 applyOp 에서 기록
        const out = new Array(ops.length);
        // 새 댓글은 같은 묶음의 대상 항목이 먼저 저장되도록 마지막에 처리 (결과 순서는 그대로)
        ops.forEach((op, i) => { if (!isCmtPut(op)) out[i] = applyOp(op, s.user); });
        ops.forEach((op, i) => { if (isCmtPut(op)) out[i] = applyOp(op, s.user); });
        try { flushNotifBatch(); } catch (e) { console.error(e); }
        return out;
      });
    } finally {
      syncMemo = null;
      notifBatch = null;
      wbsBulkBlockR36 = null;
    }
    return send(res, 200, { seq: currentSeq(), results });
  }

  // ---------- 관리자: 사용자 관리 ----------
  if (p === '/api/users/brief' && method === 'GET') {
    requireReady(req);
    return send(res, 200, { users: sq.usersActive.all().map(u => ({ username: u.username, displayName: u.display_name, ...(u.role === 'viewer' ? { readOnly: true } : {}) })) });
  }
  if (p === '/api/notifications' && method === 'GET') {
    const s = requireReady(req);
    const amap = accessMap(s.user);
    const items = sq.notifList.all(s.user.username, 200).filter(n => notifVisible(amap, n.project_id)).slice(0, 50).map(n => ({
      id: n.id, at: n.at, type: n.type, projectId: n.project_id, recKind: n.rec_kind, recId: n.rec_id, text: n.text, by: n.by_name, read: !!n.read
    }));
    return send(res, 200, { unread: unreadCount(s.user, amap), items });
  }
  if (p === '/api/notifications/read' && method === 'POST') {
    const s = requireReady(req);
    const body = await readJson(req);
    if (body.all) sq.notifReadAll.run(s.user.username);
    else (Array.isArray(body.ids) ? body.ids : []).slice(0, 500).forEach(i => sq.notifReadOne.run(Number(i) || 0, s.user.username));
    return send(res, 200, { ok: true, unread: unreadCount(s.user, accessMap(s.user)) });
  }
  if (p === '/api/users' && method === 'GET') {
    requireAdmin(req);
    // [사용자 의견 2026-11-30] 소속이 빈 계정은 투입인력의 소속사를 제안 (로그인 계정 → 이름이 한 사람뿐일 때)
    const byAcc = new Map(), byName = new Map();
    db.prepare("SELECT data FROM records WHERE kind = 'member' AND deleted = 0").all().forEach(r => {
      const m = safeJson(r.data), co = String(m.company || '').trim(); if (!co) return;
      const acc = String(m.account || '').trim().toLowerCase(); if (acc && !byAcc.has(acc)) byAcc.set(acc, co);
      const nm = String(m.name || '').trim(); if (nm) { if (!byName.has(nm)) byName.set(nm, new Set()); byName.get(nm).add(co); }
    });
    const hint = u => { const a = byAcc.get(String(u.username).toLowerCase()); if (a) return a; const s = byName.get(String(u.display_name || '').trim()); return s && s.size === 1 ? [...s][0] : ''; };
    return send(res, 200, { users: q.userList.all().map(u => { const pu = publicUser(u); if (!pu.company) pu.companyHint = hint(u); return pu; }) });
  }
  if (p === '/api/users' && method === 'POST') {
    const s = requireAdmin(req);
    const body = await readJson(req);
    const username = String(body.username || '').trim();
    const displayName = String(body.displayName || '').trim();
    const role = normRole(body.role);
    if (!USERNAME_RE.test(username)) throw new HttpError(400, '아이디는 영문/숫자/_.- 2~32자입니다.');
    if (!displayName || displayName.length > 40) throw new HttpError(400, '이름을 입력하세요. (40자 이내)');
    // [사용자 의견 2026-11-27] 초기 비밀번호를 비우면 기본 비밀번호 (첫 로그인 때 반드시 변경 · must_change_pw=1)
    const usedDefaultPw = !(typeof body.password === 'string' && body.password);
    if (usedDefaultPw) {
      const prob = passwordProblem(RESET_PASSWORD, username);
      if (prob) throw new HttpError(400, '기본 비밀번호를 이 아이디에 쓸 수 없습니다: ' + prob + ' (초기 비밀번호를 직접 입력하세요)');
      body.password = RESET_PASSWORD;
    }
    checkNewPassword(body.password, username);   // [KISA 2026-11-26]
    if (q.userByName.get(username)) throw new HttpError(409, '이미 존재하는 아이디입니다.');
    const scope = role === 'admin' ? null : normScopeInput(body.projectScope);
    const expiresOn = role === 'admin' ? null : normExpiresInput(body.expiresOn);   // [사용자 의견 2026-11-27] 관리자는 종료일 없음
    q.userInsert.run(username, displayName, hashPassword(body.password), role, 1, nowIso());
    if (expiresOn) db.prepare('UPDATE users SET expires_on = ? WHERE username = ?').run(expiresOn, username);
    if (scope) db.prepare('UPDATE users SET project_scope = ? WHERE username = ?').run(JSON.stringify(scope), username);
    const company = normCompany(body.company);
    if (company) db.prepare('UPDATE users SET company = ? WHERE username = ?').run(company, username);
    const email = normEmail(body.email);
    if (email) db.prepare('UPDATE users SET email = ? WHERE username = ?').run(email, username);
    audit(s.user.username, 'user-create', `${username} (${role})${scope ? ` 접근 프로젝트 ${scope.length}개` : ''}${usedDefaultPw ? ' · 기본 비밀번호' : ''}${expiresOn ? ` · 사용 종료일 ${expiresOn}` : ''}`);
    return send(res, 200, { user: publicUser(q.userByName.get(username)), ...(usedDefaultPw ? { password: RESET_PASSWORD } : {}) });
  }
  // ---------- 사용자 그룹 ([사용자 의견 2026-11-26]) ----------
  if (p === '/api/groups' && method === 'GET') {
    requireReady(req);   // 프로젝트 PM 이 접근 권한에서 그룹을 고를 수 있게 (구성원 이름은 사용자 목록과 같은 수준)
    return send(res, 200, { groups: groupList() });
  }
  const mGroup = p.match(/^\/api\/groups\/(\d+)$/);
  if ((p === '/api/groups' && method === 'POST') || (mGroup && method === 'PATCH')) {
    const s = mGroup ? requireReady(req) : requireAdmin(req);   // [사용자 의견 2026-11-27] 수정은 그룹 관리자도
    const isAdm = s.user.role === 'admin';
    const body = (await readJson(req)) || {};
    const cur = mGroup ? gq.byId.get(Number(mGroup[1])) : null;
    if (mGroup && !cur) throw new HttpError(404, '그룹을 찾을 수 없습니다.');
    if (!isAdm) {
      if (s.user.role === 'viewer') throw new HttpError(403, '읽기 전용 계정은 그룹 구성원을 바꿀 수 없습니다.');   // [r44]
      if (!gq.managerOf.get(cur.id, s.user.id)) throw new HttpError(403, '이 그룹의 그룹 관리자만 구성원을 바꿀 수 있습니다.');
      if (body.defaultRole != null || body.memberRoles != null || body.projects != null) throw new HttpError(403, '그룹 권한과 적용 프로젝트는 관리자만 바꿀 수 있습니다.');   // [r45]
      if ((body.name != null && String(body.name).trim() !== cur.name) || (body.note != null && String(body.note).trim() !== (cur.note || '')) || body.managers != null)
        throw new HttpError(403, '그룹 관리자는 구성원만 바꿀 수 있습니다. (이름 · 설명 · 그룹 관리자 지정은 관리자만)');
    }
    const name = body.name != null ? String(body.name).trim() : cur ? cur.name : '';
    const note = body.note != null ? String(body.note).trim() : cur ? cur.note || '' : '';
    if (!name || name.length > 40) throw new HttpError(400, '그룹 이름을 입력하세요. (40자 이내)');
    if (note.length > 200) throw new HttpError(400, '설명은 200자 이내로 입력하세요.');
    const dup = gq.byName.get(name);
    if (dup && (!cur || dup.id !== cur.id)) throw new HttpError(409, '같은 이름의 그룹이 있습니다.');
    let members = null;   // null = 구성원은 그대로
    if (body.members != null) {
      if (!Array.isArray(body.members) || body.members.length > 2000) throw new HttpError(400, '구성원 목록이 올바르지 않습니다.');
      members = [];
      for (const un of new Set(body.members.map(x => String(x).toLowerCase()))) {
        const u = gq.userByName.get(un);
        if (!u || u.pending) throw new HttpError(400, `없는 사용자입니다: ${un}`);
        members.push(u);
      }
    }
    // [r45] 기본 권한 · 사람별 권한 · 적용 프로젝트(바뀐 것만, '' = 빼기) — 관리자만
    const prevDef = cur ? cur.default_role : '고객';
    const defRole = body.defaultRole != null ? String(body.defaultRole) : prevDef;
    if (defRole !== '고객' && defRole !== '참여자') throw new HttpError(400, '그룹 기본 권한이 올바르지 않습니다.');
    const prevRole = new Map(cur ? gq.membersOf.all(cur.id).map(x => [x.user_id, x.role || '']) : []);
    let roleMap = prevRole;
    const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
    if (body.memberRoles != null) {
      if (!isObj(body.memberRoles) || Object.keys(body.memberRoles).length > 2000) throw new HttpError(400, '사람별 권한이 올바르지 않습니다.');
      roleMap = new Map();
      for (const un of Object.keys(body.memberRoles)) {
        const v = body.memberRoles[un], u = gq.userByName.get(un);
        if (!u || u.pending) throw new HttpError(400, `없는 사용자입니다: ${un}`);
        if (!['', '고객', '참여자', 'PM'].includes(v)) throw new HttpError(400, '사람별 권한이 올바르지 않습니다.');
        roleMap.set(u.id, v);
      }
    }
    const projSet = body.projects != null ? body.projects : {};
    if (!isObj(projSet) || Object.keys(projSet).length > 1000 || Object.keys(projSet).some(k => !ID_RE.test(k) || !['', '기본', '고객', '참여자', 'PM'].includes(projSet[k]))) throw new HttpError(400, '적용 프로젝트가 올바르지 않습니다.');
    // 그룹 관리자: 관리자가 보낸 managers(구성원 중) · 안 보내면 그대로 (구성원에서 빠진 사람은 자동 해제)
    const prevMgr = cur ? new Set(gq.managersOf.all(cur.id).map(x => x.user_id)) : new Set();
    let mgr = new Set(prevMgr);
    if (isAdm && body.managers != null) {
      if (!Array.isArray(body.managers) || body.managers.length > 500) throw new HttpError(400, '그룹 관리자 목록이 올바르지 않습니다.');
      mgr = new Set();
      for (const un of new Set(body.managers.map(x => String(x).toLowerCase()))) {
        const u = gq.userByName.get(un);
        if (!u || u.pending) throw new HttpError(400, `없는 사용자입니다: ${un}`);
        mgr.add(u.id);
      }
    }
    if (!isAdm && members && [...prevMgr].some(uid => !members.some(u => u.id === uid))) throw new HttpError(403, '그룹 관리자는 다른 그룹 관리자를 뺄 수 없습니다.');
    if (!isAdm && members && [...prevRole].some(([uid, v]) => v && !members.some(u => u.id === uid))) throw new HttpError(403, '권한이 따로 정해진 구성원은 관리자만 뺄 수 있습니다.');   // [r45]
    if (!isAdm && members && groupGrantsPM(cur.id)) {   // [사용자 의견 2026-11-27] PM 권한 그룹은 그룹 관리자가 추가 못 함 (빼기는 가능)
      const had = new Set(gq.membersOf.all(cur.id).map(x => x.user_id));
      if (members.some(u => !had.has(u.id))) throw new HttpError(403, '이 그룹에는 프로젝트 관리자 권한이 걸려 있어 그룹 관리자가 사람을 추가할 수 없습니다. 관리자에게 요청하세요. (빼기는 됩니다)');
    }
    if (!isAdm && members) {   // [r35 8차 H1] 그룹 관리자가 넣는 사람 제한
      const had = new Set(gq.membersOf.all(cur.id).map(x => x.user_id));
      const adds = members.filter(u => !had.has(u.id));
      if (adds.some(u => u.role === 'admin')) throw new HttpError(403, '관리자 계정은 그룹 관리자가 넣을 수 없습니다.');
      if (adds.length) {
        const gidS = String(cur.id), RANK = { PM: 3, '참여자': 2, '고객': 1 };
        for (const pr of sq.projAll.all()) {
          const acc = normAccess(safeJson(pr.data).access), gr = acc.groups[gidS] === '기본' ? cur.default_role : acc.groups[gidS];
          if (!gr || RANK[gr] < 2) continue;   // 이 그룹이 쓰기 이상을 주는 프로젝트만
          for (const u of adds) {
            const full = gq.userById.get(u.id);
            if (bestProjectRole({ ...full, id: u.id, username: full.username }, acc) === '고객')
              throw new HttpError(403, `${full.display_name || full.username} 님은 '${safeJson(pr.data).name || pr.id}' 프로젝트에서 고객사(읽기 전용)라, 쓰기 권한이 걸린 이 그룹에 그룹 관리자가 넣을 수 없습니다. 관리자에게 요청하세요.`);
          }
        }
      }
    }
    let gid, before = new Set(), added = [], removed = [], mgrChanged = false, roleChanged = [], projChanged = [];
    tx(() => {
      if (cur) { gid = cur.id; gq.update.run(name, note, defRole, gid); }
      else gid = Number(gq.insert.run(name, note, nowIso(), defRole).lastInsertRowid);
      const memIds = members ? members.map(u => u.id) : gq.membersOf.all(gid).map(x => x.user_id);
      if (members || (isAdm && (body.managers != null || body.memberRoles != null))) {
        before = new Set(gq.membersOf.all(gid).map(r => r.user_id));
        const after = new Set(memIds);
        [...mgr].forEach(uid => { if (!after.has(uid)) mgr.delete(uid); });
        mgrChanged = [...mgr].sort().join() !== [...prevMgr].sort().join();
        gq.memDelAll.run(gid);
        after.forEach(uid => gq.memAdd.run(gid, uid, mgr.has(uid) ? 1 : 0, roleMap.get(uid) || ''));
        roleChanged = [...after].filter(x => before.has(x) && (roleMap.get(x) || '') !== (prevRole.get(x) || ''));
        added = [...after].filter(x => !before.has(x));
        removed = [...before].filter(x => !after.has(x));
        // 들어오거나 빠진 사람은 다시 로그인해 새 권한으로 불러오게 (관리자 · 요청한 본인은 그룹과 관계없이 전체 권한이라 제외)
        (isAdm ? [...added, ...removed] : removed).forEach(uid => { const u = gq.userById.get(uid); if (u && u.role !== 'admin' && uid !== s.user.id) q.sessDelUser.run(uid); });   // [r35 8차 H1] 그룹 관리자는 빠진 사람만 끊음
      }
      // [r45] 기본 권한이 바뀌면 구성원 모두, 아니면 권한이 바뀐 사람만 다시 로그인
      (cur && defRole !== prevDef ? gq.membersOf.all(gid).map(x => x.user_id) : roleChanged).forEach(uid => { const u = gq.userById.get(uid); if (u && u.role !== 'admin') q.sessDelUser.run(uid); });
      for (const pid of Object.keys(projSet)) {
        const r = getProj(pid); if (!r || r.deleted) continue;   // 그사이 지워진 프로젝트는 건너뜀
        const d = safeJson(r.data), acc = normAccess(d.access), g = String(gid), v = projSet[pid];
        if ((acc.groups[g] || '') === v) continue;
        if (v) acc.groups[g] = v; else delete acc.groups[g];
        d.access = normAccess(acc);
        q.recUpsert.run('project', r.id, null, JSON.stringify(d), r.version + 1, nowIso(), s.user.username, nextSeq());
        projChanged.push(`${d.name || pid}=${v || '뺌'}`);
      }
    });
    const nm = ids => ids.map(uid => { const u = gq.userById.get(uid); return u ? u.username : uid; }).join(', ');
    const detail = [cur && cur.name !== name ? `이름 ${cur.name}→${name}` : name, added.length ? `+${nm(added)}` : '', removed.length ? `-${nm(removed)}` : '', mgrChanged ? `그룹 관리자: ${nm([...mgr]) || '없음'}` : '', !cur || defRole !== prevDef ? `기본 권한 ${defRole}` : '', [...roleChanged, ...added.filter(x => roleMap.get(x))].map(x => `${nm([x])}=${roleMap.get(x) || '기본'}`).join(', '), projChanged.length ? `프로젝트 ${projChanged.join(', ')}` : '', isAdm ? '' : '(그룹 관리자가 변경)'].filter(Boolean).join(' · ');
    audit(s.user.username, cur ? 'group-update' : 'group-create', detail);
    return send(res, 200, { group: groupList().find(g => g.id === String(gid)) });
  }
  if (mGroup && method === 'DELETE') {
    const s = requireAdmin(req);
    const cur = gq.byId.get(Number(mGroup[1]));
    if (!cur) throw new HttpError(404, '그룹을 찾을 수 없습니다.');
    const gid = String(cur.id);
    let projCount = 0;
    tx(() => {
      gq.membersOf.all(cur.id).forEach(r => { const u = gq.userById.get(r.user_id); if (u && u.role !== 'admin' && r.user_id !== s.user.id) q.sessDelUser.run(r.user_id); });
      gq.memDelAll.run(cur.id);
      gq.del.run(cur.id);
      // 프로젝트 접근 권한에 남은 이 그룹을 지움
      sq.projAll.all().forEach(r => {
        const d = safeJson(r.data);
        if (!d.access || !d.access.groups || !(gid in d.access.groups)) return;
        delete d.access.groups[gid];
        q.recUpsert.run('project', r.id, null, JSON.stringify(d), r.version + 1, nowIso(), s.user.username, nextSeq());
        projCount++;
      });
    });
    audit(s.user.username, 'group-delete', `${cur.name}${projCount ? ` (프로젝트 ${projCount}개 권한에서 제거)` : ''}`);
    return send(res, 200, { ok: true });
  }
  const mUser = p.match(/^\/api\/users\/(\d+)$/);
  if (mUser && method === 'PATCH') {
    const s = requireAdmin(req);
    const target = q.userById.get(Number(mUser[1]));
    if (!target) throw new HttpError(404, '사용자를 찾을 수 없습니다.');
    const body = await readJson(req);
    if (body.approve === true) {
      if (!target.pending) throw new HttpError(400, '승인 대기 중인 사용자가 아닙니다.');
      const role = normRole(body.role);
      db.prepare('UPDATE users SET active = 1, pending = 0, role = ? WHERE id = ?').run(role, target.id);
      audit(s.user.username, 'user-approve', `${target.username} (${role})`);
      return send(res, 200, { user: publicUser(q.userById.get(target.id)) });
    }
    if (target.pending) throw new HttpError(400, '가입 신청은 먼저 승인하거나 거절하세요.');
    const isSelf = target.id === s.user.id;
    const next = {
      display_name: body.displayName != null ? String(body.displayName).trim() : target.display_name,
      role: body.role != null ? normRole(body.role) : target.role,
      active: body.active != null ? (body.active ? 1 : 0) : target.active
    };
    if (!next.display_name || next.display_name.length > 40) throw new HttpError(400, '이름을 입력하세요. (40자 이내)');
    if (isSelf && (next.role !== 'admin' || !next.active)) throw new HttpError(400, '자기 자신의 관리자 권한/사용 상태는 변경할 수 없습니다.');
    // 접근 프로젝트: 보낸 경우만 바꿈 (관리자는 항상 전체)
    const prevScope = target.project_scope || null;
    let nextScope = prevScope;
    if ('projectScope' in body) { const sc = normScopeInput(body.projectScope); nextScope = sc ? JSON.stringify(sc) : null; }
    if (next.role === 'admin') nextScope = null;
    const scopeChanged = nextScope !== prevScope;
    // [사용자 의견 2026-11-27] 사용 종료일: 보낸 경우만 바꿈 · 관리자 · 본인 계정은 없음
    const prevExp = target.expires_on || null;
    let nextExp = 'expiresOn' in body ? normExpiresInput(body.expiresOn) : prevExp;
    if (next.role === 'admin') nextExp = null;
    if (isSelf && nextExp) throw new HttpError(400, '자기 계정에는 사용 종료일을 둘 수 없습니다.');
    const expChanged = nextExp !== prevExp;
    const prevCo = target.company || null, nextCo = 'company' in body ? normCompany(body.company) : prevCo;
    const prevEm = target.email || null, nextEm = 'email' in body ? normEmail(body.email) : prevEm;
    const changes = [];
    tx(() => {
      db.prepare('UPDATE users SET display_name = ?, role = ?, active = ?, project_scope = ?, expires_on = ?, company = ?, email = ? WHERE id = ?')
        .run(next.display_name, next.role, next.active, nextScope, nextExp, nextCo, nextEm, target.id);
      if (q.activeAdmins.get().c === 0) throw new HttpError(400, '활성 관리자가 최소 1명은 있어야 합니다.');
      if (body.password) {
        checkNewPassword(body.password, target.username);   // [KISA 2026-11-26]
        db.prepare('UPDATE users SET pw_hash = ?, must_change_pw = 1 WHERE id = ?').run(hashPassword(body.password), target.id);
        clearLoginLocks(target.username);
        changes.push('비밀번호 초기화');
      }
      // 역할 · 접근 프로젝트가 바뀌면 다시 로그인해 새 권한으로 불러오게
      if (!next.active || body.password || next.role !== target.role || scopeChanged || (nextExp && nextExp < localToday())) q.sessDelUser.run(target.id);
    });
    if (next.role !== target.role) changes.push(`권한 ${target.role}→${next.role}`);
    if (scopeChanged) { const sc = parseScope(nextScope); changes.push(sc ? `접근 프로젝트 ${sc.length}개 지정` : '접근 프로젝트 전체'); }
    if (next.active !== target.active) changes.push(next.active ? '사용' : '사용중지');
    if (expChanged) changes.push(`사용 종료일 ${prevExp || '없음'}→${nextExp || '없음'}`);
    if (nextCo !== prevCo) changes.push(`소속 ${prevCo || '없음'}→${nextCo || '없음'}`);
    if (nextEm !== prevEm) changes.push(nextEm ? '이메일 변경' : '이메일 삭제');
    audit(s.user.username, 'user-update', `${target.username} ${changes.join(', ')}`);
    return send(res, 200, { user: publicUser(q.userById.get(target.id)) });
  }
  // [사용자 의견 2026-11-26] 비밀번호를 기본값으로 초기화 + 로그인 잠금 해제 (다음 로그인 때 변경 창)
  const mReset = p.match(/^\/api\/users\/(\d+)\/reset-password$/);
  if (mReset && method === 'POST') {
    const s = requireAdmin(req);
    const target = q.userById.get(Number(mReset[1]));
    if (!target) throw new HttpError(404, '사용자를 찾을 수 없습니다.');
    if (target.pending) throw new HttpError(400, '가입 신청은 먼저 승인하거나 거절하세요.');
    if (target.id === s.user.id) throw new HttpError(400, '자기 비밀번호는 비밀번호 변경에서 바꾸세요.');
    const prob = passwordProblem(RESET_PASSWORD, target.username);
    if (prob) throw new HttpError(400, '기본 비밀번호를 이 아이디에 쓸 수 없습니다: ' + prob + ' (사용자 수정에서 직접 입력하세요)');
    tx(() => {
      db.prepare('UPDATE users SET pw_hash = ?, must_change_pw = 1 WHERE id = ?').run(hashPassword(RESET_PASSWORD), target.id);
      q.sessDelUser.run(target.id);
    });
    clearLoginLocks(target.username);
    audit(s.user.username, 'user-pw-reset', `${target.username} 기본 비밀번호로 초기화 · 로그인 잠금 해제`);
    return send(res, 200, { ok: true, user: publicUser(q.userById.get(target.id)), password: RESET_PASSWORD });
  }
  if (mUser && method === 'DELETE') {
    const s = requireAdmin(req);
    const target = q.userById.get(Number(mUser[1]));
    if (!target) throw new HttpError(404, '사용자를 찾을 수 없습니다.');
    if (!target.pending) throw new HttpError(400, '승인된 사용자는 삭제할 수 없습니다. 사용중지를 이용하세요.');
    db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
    audit(s.user.username, 'user-reject', `${target.username} (${target.display_name})`);
    return send(res, 200, { ok: true });
  }
  // ---------- 이력 조회 ----------
  // 변경 이력: 항목(kind+id) / 프로젝트 단위는 모든 사용자, 전체 검색은 관리자
  if (p === '/api/history' && method === 'GET') {
    const s = requireReady(req);
    const sp = url.searchParams;
    const f = {};
    ['kind', 'id', 'projectId', 'user', 'action', 'from', 'to', 'q'].forEach(k => { f[k] = (sp.get(k) || '').trim(); });
    if (s.user.role !== 'admin' && !f.projectId && !(f.kind && f.id)) throw new HttpError(403, '관리자만 전체 이력을 볼 수 있습니다.');
    let lv = 3;   // 관리자 · PM 은 예산 · 기성 · 계약정보 이력까지
    if (s.user.role !== 'admin') {
      let pid = f.projectId;
      if (!pid && f.kind && f.id) pid = f.kind === 'project' ? f.id : ((q.recGet.get(f.kind, f.id) || {}).project_id || (q.fileGet.get(f.id) || {}).project_id);
      lv = pid ? ACCESS_RANK[accessFor(s.user, pid)] : 0;
      if (lv < 1) throw new HttpError(403, '이 프로젝트의 이력을 볼 권한이 없습니다.');
      if (FINANCE_KINDS.includes(f.kind) && lv < 3) throw new HttpError(403, '권한이 없습니다.');
    }
    const where = [], args = [];
    // manage 미만: 예산 · 기성 이력, 계약정보만 바뀐 프로젝트 수정 이력은 숨김
    const CONTRACT_SQL = "('contractAmount', 'contractDate')";
    const chgJson = "CASE WHEN json_valid(h.changes) THEN h.changes ELSE '[]' END";
    if (lv < 3) {
      where.push("h.kind NOT IN ('budget', 'billing')");
      where.push(`NOT (h.kind = 'project' AND h.action = 'update' AND NOT EXISTS (SELECT 1 FROM json_each(${chgJson}) WHERE json_extract(value, '$.f') NOT IN ${CONTRACT_SQL}))`);
    }
    if (f.kind) { where.push('h.kind = ?'); args.push(f.kind); }
    if (f.id) { where.push('h.rec_id = ?'); args.push(f.id); }
    if (f.projectId) { where.push('h.project_id = ?'); args.push(f.projectId); }
    if (f.user) { where.push('h.username = ? COLLATE NOCASE'); args.push(f.user); }
    if (f.action) { where.push('h.action = ?'); args.push(f.action); }
    addDateFilter(where, args, 'h.at', f.from, f.to);
    if (f.q) {
      const like = '%' + f.q.replace(/[\\%_]/g, m => '\\' + m) + '%';
      // manage 미만은 계약금액 · 계약일 값으로 찾지 못하게 함
      const chg = lv < 3 ? `CASE WHEN h.kind <> 'project' THEN h.changes ELSE (SELECT group_concat(value) FROM json_each(${chgJson}) WHERE json_extract(value, '$.f') NOT IN ${CONTRACT_SQL}) END` : 'h.changes';
      const snap = lv < 3 ? "CASE WHEN h.kind <> 'project' THEN h.snapshot WHEN json_valid(h.snapshot) THEN json_remove(h.snapshot, '$.contractAmount', '$.contractDate') END" : 'h.snapshot';
      where.push(`(h.label LIKE ? ESCAPE '\\' OR ${chg} LIKE ? ESCAPE '\\' OR ${snap} LIKE ? ESCAPE '\\' OR h.display_name LIKE ? ESCAPE '\\')`);
      args.push(like, like, like, like);
    }
    const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const limit = Math.min(Math.max(Number(sp.get('limit')) || 200, 1), 50000);
    const offset = Math.max(Number(sp.get('offset')) || 0, 0);
    const total = db.prepare(`SELECT COUNT(*) AS c FROM history h ${W}`).get(...args).c;
    const rows = db.prepare(`
      SELECT h.*, (SELECT json_extract(r.data, '$.name') FROM records r WHERE r.kind = 'project' AND r.id = h.project_id) AS project_name
      FROM history h ${W} ORDER BY h.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    const parse = t => { if (!t) return null; try { return JSON.parse(t); } catch (e) { return null; } };
    return send(res, 200, {
      total,
      items: rows.map(h => {
        let changes = parse(h.changes);
        const snapshot = parse(h.snapshot);
        if (lv < 3 && h.kind === 'project') {   // 계약금액 · 계약일은 관리자 · PM 만
          if (Array.isArray(changes)) changes = changes.filter(c => !CONTRACT_FIELDS.includes(c && c.f));
          if (snapshot) CONTRACT_FIELDS.forEach(k => { delete snapshot[k]; });
        }
        return {
          id: h.id, at: h.at, username: h.username, displayName: h.display_name, action: h.action,
          kind: h.kind, recId: h.rec_id, projectId: h.project_id, projectName: h.project_name || '',
          label: h.label || '', changes, snapshot
        };
      })
    });
  }
  // [R5-묶음B] N1: 항목의 예전 버전 값 (⬇ 양식의 'id@vN' → 그 버전 때 값). 지금 값에서 그 뒤 수정 이력을 거꾸로 되돌려 구함
  //  이력이 다 있을 때만 (버전이 기록된 수정 이력만 · 삭제/복원이 끼었거나 이력이 정리됐으면 null → 화면은 행 단위 비교)
  if (p === '/api/recBase' && method === 'POST') {
    const s = requireReady(req);
    const body = await readJson(req);
    const items = Array.isArray(body.items) ? body.items.slice(0, 5000) : [];
    const out = items.map(it => {
      const kind = it && it.kind, id = it && it.id, v = Number(it && it.ver);
      const none = { kind, id, ver: v, data: null };
      if (!PROJECT_KINDS.includes(kind) || typeof id !== 'string' || !ID_RE.test(id) || !Number.isInteger(v) || v < 1) return none;
      const cur = q.recGet.get(kind, id);
      if (!cur || cur.deleted || !canReadRec(s.user, cur) || cur.version < v) return none;
      const obj = safeJson(cur.data);
      const unknown = new Set();
      if (cur.version > v) {
        const rows = q.histSinceVer.all(kind, id, v);
        if (rows.some(r => r.action !== 'update' || r.ver > cur.version)) return none;
        const complete = new Set(rows.map(r => r.ver)).size === cur.version - v;
        if (!complete && !q.histHasVerUpTo.get(kind, id, v)) return none;   // 버전 기록 전 변경이 끼었을 수 있음
        for (const r of rows) {
          let ch = [];
          try { ch = JSON.parse(r.changes || '[]'); } catch (e) { return none; }
          (Array.isArray(ch) ? ch : []).forEach(c => {
            if (!c || typeof c.f !== 'string') return;
            if (/…$/.test(String(c.from || '')) && String(c.from).length > 2000) unknown.add(c.f);   // 이력에 잘려 저장된 긴 값
            obj[c.f] = c.from;
          });
        }
      }
      delete obj.id;
      return { kind, id, ver: v, data: obj, unknown: [...unknown] };
    });
    return send(res, 200, { items: out });
  }
  // 접속·계정 이력 (관리자)
  if (p === '/api/audit' && method === 'GET') {
    requireAdmin(req);
    const sp = url.searchParams;
    const where = ["action <> 'sync'"], args = [];
    const user = (sp.get('user') || '').trim(), action = (sp.get('action') || '').trim();
    if (user) { where.push('username = ? COLLATE NOCASE'); args.push(user); }
    if (action) { where.push('action = ?'); args.push(action); }
    addDateFilter(where, args, 'at', (sp.get('from') || '').trim(), (sp.get('to') || '').trim());
    const W = 'WHERE ' + where.join(' AND ');
    const limit = Math.min(Math.max(Number(sp.get('limit')) || 200, 1), 50000);
    const offset = Math.max(Number(sp.get('offset')) || 0, 0);
    const total = db.prepare(`SELECT COUNT(*) AS c FROM audit_log ${W}`).get(...args).c;
    const logs = db.prepare(`SELECT id, at, username, action, substr(detail, 1, 500) AS detail FROM audit_log ${W} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    return send(res, 200, { total, logs });
  }
  // DB 백업 내려받기 (관리자): 지금 시점의 DB 한 파일 (계정 · 이력 포함, 첨부 파일은 data/files)
  if (p === '/api/backup' && method === 'GET') {
    const s = requireAdmin(req);
    const tmp = path.join(DATA_DIR, `.backup-${crypto.randomBytes(8).toString('hex')}.tmp`);
    const rm = () => { try { fs.unlinkSync(tmp); } catch (e) { /* 이미 지움 */ } };
    try {
      vacuumInto(tmp);
      // 내려받는 사본에서 로그인 세션(토큰 원문) 제거 — secure_delete 로 지운 자리를 0 으로 덮어씀
      const b = new DatabaseSync(tmp);
      try { b.exec('PRAGMA secure_delete = ON; DELETE FROM sessions;'); } finally { b.close(); }
    } catch (e) { rm(); throw e; }
    audit(s.user.username, 'backup-download', clientIp(req));
    const rs = fs.createReadStream(tmp);
    rs.once('open', fd => {
      let size = 0;
      try { size = fs.fstatSync(fd).size; } catch (e) { /* 무시 */ }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/octet-stream',
        ...(size ? { 'Content-Length': size } : {}),
        'Content-Disposition': `attachment; filename="pmpia-${backupStamp(new Date())}.db"`,
        'Cache-Control': 'no-store'
      });
      rs.pipe(res);
    });
    rs.on('error', e => {
      console.error(`백업 파일 읽기 실패: ${e.code || e.message}`);
      if (!res.headersSent) send(res, 503, { error: '백업 파일을 만들 수 없습니다. 잠시 후 다시 시도하세요.' });
      else res.destroy();
    });
    rs.on('close', rm);
    res.on('close', () => rs.destroy());
    return;
  }

  // [사용자 의견 2026-11-26] 보안 적용사항 (관리자): KISA 웹 취약점 기준 적용 내용과 지금 상태
  if (p === '/api/admin/security' && method === 'GET') {
    requireAdmin(req);
    return send(res, 200, securityReport(req));
  }
  // [사용자 의견 2026-11-30] 메일 발송 설정 (관리자) · 시험 메일
  if (p === '/api/admin/mail' && method === 'GET') { requireAdmin(req); return send(res, 200, mailPublic()); }
  if (p === '/api/admin/mail' && method === 'PUT') {
    const s = requireAdmin(req);
    const b = (await readJson(req, SMALL_BODY)) || {};
    const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
    const next = { ...MAIL, host: str(b.host, 120), port: Math.round(Number(b.port)) || 587, user: str(b.user, 120), fromName: str(b.fromName, 60) || 'PMPia',
      fromAddr: str(b.fromAddr, 120), publicUrl: str(b.publicUrl, 200).replace(/\/+$/, '') };
    if (typeof b.pass === 'string' && b.pass) next.pass = b.pass.slice(0, 200);
    if (b.clearPass) next.pass = '';
    if (next.host && !/^[A-Za-z0-9.-]+$/.test(next.host)) throw new HttpError(400, '메일 서버 주소가 올바르지 않습니다.');
    if (next.port < 1 || next.port > 65535) throw new HttpError(400, '포트가 올바르지 않습니다.');
    if (next.fromAddr) normEmail(next.fromAddr);
    if (next.publicUrl && !/^https?:\/\/[A-Za-z0-9.:-]+$/.test(next.publicUrl)) throw new HttpError(400, '접속 주소는 https://pmpia.snet.page 처럼 넣으세요.');
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('mail', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
    Object.assign(MAIL, next);
    audit(s.user.username, 'mail-setting', `${next.host}:${next.port} · 보내는 주소 ${next.fromAddr}${typeof b.pass === 'string' && b.pass ? ' · 비밀번호 변경' : ''}${b.clearPass ? ' · 비밀번호 지움' : ''}`);
    return send(res, 200, mailPublic());
  }
  if (p === '/api/admin/mail/test' && method === 'POST') {
    const s = requireAdmin(req);
    const b = (await readJson(req, SMALL_BODY)) || {};
    const to = normEmail(b.to);
    if (!to) throw new HttpError(400, '받을 이메일을 넣으세요.');
    if (!mailReady()) throw new HttpError(400, '메일 설정을 먼저 저장하세요.');
    try { await smtpSend(MAIL, { to, subject: '[PMPia] 시험 메일', text: `PMPia 메일 발송 시험입니다.\n이 메일이 보이면 비밀번호 찾기 메일도 보낼 수 있습니다.\n\n보낸 사람: ${s.user.display_name || s.user.username}\n` }); }
    catch (e) { audit(s.user.username, 'mail-test-fail', e.message.slice(0, 200)); throw new HttpError(400, e.message); }
    audit(s.user.username, 'mail-test', to);
    return send(res, 200, { ok: true });
  }
  // [사용자 의견 2026-11-30] 보안 운영 설정 켜고 끔 (관리자만 · 바뀐 것은 감사 로그)
  if (p === '/api/admin/security/settings' && method === 'PUT') {
    const s = requireAdmin(req);
    const body = (await readJson(req, SMALL_BODY)) || {};
    const next = normSec(body, SEC);
    const L = { pwPolicy: '비밀번호 조합 규칙', loginLock: '로그인 실패 잠금', signup: '가입 신청', idleMinutes: '미사용 자동 로그아웃' };
    const fmt = (k, v) => (k === 'idleMinutes' ? (v ? `${v}분` : '꺼짐') : v ? '켜짐' : '꺼짐');
    const changes = Object.keys(L).filter(k => next[k] !== SEC[k]).map(k => `${L[k]} ${fmt(k, SEC[k])}→${fmt(k, next[k])}`);
    if (changes.length) {
      db.prepare("INSERT INTO app_settings (key, value) VALUES ('security', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
      Object.assign(SEC, next);
      audit(s.user.username, 'security-setting', changes.join(', '));
    }
    return send(res, 200, securityReport(req));
  }

  throw new HttpError(404, '없는 API 입니다.');
}

// ============ [사용자 의견 2026-11-30] 메일 발송 (비밀번호 찾기) ============
//  설정은 관리자 화면에서 (app_settings 'mail') · 앱 비밀번호는 저장만 하고 화면 · API 로 돌려주지 않음
const MAIL_DEFAULT = { host: '', port: 587, user: '', pass: '', fromName: 'PMPia', fromAddr: '', publicUrl: process.env.PMPIA_PUBLIC_URL || 'https://pmpia.snet.page' };
const MAIL = { ...MAIL_DEFAULT };
try { const r = db.prepare("SELECT value FROM app_settings WHERE key = 'mail'").get(); if (r) Object.assign(MAIL, JSON.parse(r.value)); } catch (e) { /* 기본값 */ }
const mailReady = () => !!(MAIL.host && MAIL.port && MAIL.user && MAIL.pass && MAIL.fromAddr && MAIL.publicUrl);
const mailPublic = () => ({ host: MAIL.host, port: MAIL.port, user: MAIL.user, fromName: MAIL.fromName, fromAddr: MAIL.fromAddr, publicUrl: MAIL.publicUrl, hasPass: !!MAIL.pass, ready: mailReady() });
const b64 = s => Buffer.from(String(s), 'utf8').toString('base64');
const mimeWord = s => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
// 아주 작은 SMTP 보내기: 465 = 바로 TLS, 그 밖(587) = STARTTLS · AUTH LOGIN · 받는 사람 1명 · 본문 text/plain UTF-8
function smtpSend(cfg, msg) {
  const net = require('net'), tls = require('tls');
  return new Promise((resolve, reject) => {
    const port = Number(cfg.port) || 587, implicit = port === 465;
    let sock, buf = '', waiter = null, done = false;
    const finish = (err, v) => { if (done) return; done = true; try { sock.end('QUIT\r\n'); } catch (e) { /* 무시 */ } setTimeout(() => { try { sock.destroy(); } catch (e) { /* 무시 */ } }, 300); err ? reject(err) : resolve(v); };
    const onData = d => { buf += d.toString('utf8'); pump(); };
    const pump = () => {
      if (!waiter) return;
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) if (/^\d{3}( |$)/.test(lines[i])) { const resp = lines.slice(0, i + 1).join('\n'); buf = lines.slice(i + 1).join('\r\n'); const w = waiter; waiter = null; w(resp); return; }
    };
    const attach = s => { s.on('data', onData); s.on('error', e => finish(new Error('메일 서버 연결 오류: ' + e.message))); s.setTimeout(20000, () => finish(new Error('메일 서버 응답 시간 초과'))); };
    const cmd = (line, expect) => new Promise((res, rej) => {
      waiter = r => (expect.test(r) ? res(r) : rej(new Error('메일 서버 거부: ' + r.split('\n').pop().slice(0, 200))));
      if (line != null) sock.write(line + '\r\n');
      pump();
    });
    const host = String(cfg.host);
    sock = implicit ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    attach(sock);
    (async () => {
      await cmd(null, /^220/);
      await cmd('EHLO pmpia.local', /^250/);
      if (!implicit) {
        await cmd('STARTTLS', /^220/);
        sock.removeAllListeners('data'); buf = '';
        sock = tls.connect({ socket: sock, servername: host });
        await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
        attach(sock);
        await cmd('EHLO pmpia.local', /^250/);
      }
      await cmd('AUTH LOGIN', /^334/);
      await cmd(b64(cfg.user), /^334/);
      await cmd(b64(cfg.pass), /^235/);
      await cmd(`MAIL FROM:<${cfg.fromAddr}>`, /^250/);
      await cmd(`RCPT TO:<${msg.to}>`, /^25[01]/);
      await cmd('DATA', /^354/);
      const body = b64(msg.text).replace(/.{1,76}/g, '$&\r\n').trimEnd();
      const data = [
        `From: ${mimeWord(cfg.fromName || 'PMPia')} <${cfg.fromAddr}>`, `To: <${msg.to}>`, `Subject: ${mimeWord(msg.subject)}`,
        `Date: ${new Date().toUTCString()}`, `Message-ID: <${crypto.randomBytes(12).toString('hex')}@pmpia>`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body
      ].join('\r\n');
      await cmd(data + '\r\n.', /^250/);
      finish(null, true);
    })().catch(e => finish(e));
  });
}
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const RESET_MINUTES = 30;
const resetIpHits = new Map(), resetUserHits = new Map();   // 비밀번호 찾기 요청 횟수 (IP 1시간 5번 · 계정 1시간 3번)
function hitLimit(m, key, max) {
  const now = Date.now(), arr = (m.get(key) || []).filter(t => now - t < 3600000);
  if (arr.length >= max) { m.set(key, arr); return true; }
  arr.push(now); m.set(key, arr);
  if (m.size > 5000) for (const k of m.keys()) { m.delete(k); if (m.size < 4000) break; }
  return false;
}

// [사용자 의견 2026-11-26] 보안 적용사항 보고 (상태: ok 적용 · partial 일부 · warn 확인 필요)
const SEC_APPLIED_AT = '2026-11-26';
const SEC_EVENTS = [
  ['login-fail', '로그인 실패'], ['login-fail-flood', '대량 로그인 실패 (IP 단위 요약)'], ['password-change-fail', '비밀번호 변경 시 현재 비밀번호 틀림'],
  ['pw-policy-change-required', '비밀번호 규칙 미충족 → 변경 요구'], ['session-idle-expire', '미사용으로 로그아웃'], ['password-change', '비밀번호 변경'],
  ['login', '로그인 성공'], ['backup-download', 'DB 백업 내려받기'],
  ['password-reset-request', '비밀번호 찾기 메일 발송'], ['password-reset', '메일 링크로 비밀번호 재설정'], ['password-reset-miss', '비밀번호 찾기 (아이디 · 이메일 불일치)']
];
function securityReport(req) {
  // public 폴더에 남은 백업 · 임시 · 숨김 파일 (외부에는 404 로 막지만 정리 대상)
  let leftovers = [];
  try {
    leftovers = fs.readdirSync(PUBLIC_DIR, { recursive: true, withFileTypes: true }).filter(d => d.isFile())
      .map(d => path.relative(PUBLIC_DIR, path.join(d.parentPath || d.path, d.name)))
      .filter(r => !Object.prototype.hasOwnProperty.call(MIME, path.extname(r).toLowerCase()) || r.split(path.sep).some(x => x.startsWith('.') || x.endsWith('~')));
  } catch (e) { /* 무시 */ }
  const https = isHttps(req);
  const localOnly = /^(127\.0\.0\.1|::1|localhost)$/.test(HOST);
  const C = (kisa, title, status, applied, now) => ({ kisa, title, status, applied, now });
  const checks = [
    C('정보 누출', '백업 · 임시 · 숨김 파일 노출 차단', leftovers.length ? 'partial' : 'ok',
      '웹 폴더(public)에서는 화면에 쓰는 확장자(.html .js .css .png .svg .ico .ttf .webmanifest 등)만 내보내고, index.html.bak-… · .new · ~ · 점(.)으로 시작하는 파일은 404',
      leftovers.length ? `외부에서는 막혀 있지만 public 폴더에 정리할 파일 ${leftovers.length}개: ${leftovers.slice(0, 5).join(', ')}${leftovers.length > 5 ? ' …' : ''}` : 'public 폴더에 백업 · 임시 파일 없음'),
    Object.assign(C('약한 비밀번호 정책', '비밀번호 조합 규칙', SEC.pwPolicy ? 'ok' : 'warn',
      '영문 대문자 · 소문자 · 숫자 · 특수문자 중 3종류 이상 8자 이상, 또는 2종류 이상 10자 이상 / 아이디 포함 · 같은 문자 4번 연속 · 연속 문자(1234 · abcd · qwer) 금지 / 가입 · 변경 · 관리자 생성 · 초기화 모두 적용',
      SEC.pwPolicy ? '규칙에 안 맞는 예전 비밀번호는 다음 로그인 때 변경을 요구' : '꺼짐 — 4자 이상이면 어떤 비밀번호든 허용, 예전 비밀번호 변경 요구도 멈춤'), { setting: 'pwPolicy' }),
    Object.assign(C('불충분한 인증', '로그인 실패 제한', SEC.loginLock ? 'ok' : 'warn',
      '같은 IP · 아이디 5번 실패 시 5분 잠금, 같은 아이디 실패가 이어지면 응답을 늦춤, 없는 아이디도 같은 시간이 걸리게 처리(아이디 존재 여부 숨김)',
      SEC.loginLock ? '' : '꺼짐 — 비밀번호를 계속 틀려도 잠그지 않음 (실패는 감사 로그에 계속 기록)'), { setting: 'loginLock' }),
    C('불충분한 인증', '비밀번호 변경 시 현재 비밀번호 확인', 'ok',
      '현재 비밀번호 확인 필수, 15분에 5번까지 틀릴 수 있고 넘으면 잠금, 틀린 시도는 감사 로그에 기록', ''),
    Object.assign(C('불충분한 세션 관리', '세션 만료', SEC.idleMinutes > 0 ? 'ok' : 'warn',
      `키보드 · 마우스 입력 없이 ${SEC.idleMinutes || '-'}분이 지나면 로그아웃 (화면 자동 갱신은 사용으로 세지 않음), 로그인 후 최대 ${SESSION_HOURS}시간, 로그인할 때마다 새 세션 번호, 비밀번호 변경 시 다른 기기 세션 끊음`,
      SEC.idleMinutes > 0 ? `미사용 자동 로그아웃 ${SEC.idleMinutes}분` : `꺼짐 — 미사용 자동 로그아웃 없음 (로그인 후 최대 ${SESSION_HOURS}시간은 그대로)`), { setting: 'idleMinutes' }),
    C('쿠키 변조', '로그인 쿠키 보호', https ? 'ok' : 'partial',
      'HttpOnly(스크립트가 못 읽음) · SameSite=Strict · HTTPS 접속이면 Secure, 세션 번호는 무작위 256비트이고 DB 에서 확인', https ? '지금 접속은 HTTPS → Secure 적용' : '지금 접속이 HTTP 라 Secure 가 빠짐 (외부 HTTPS 주소로 접속하면 적용)'),
    C('데이터 평문 전송', '전송 구간 암호화', localOnly ? 'ok' : 'warn',
      '외부 접속은 Cloudflare 터널 HTTPS, HTTPS 로 들어오면 HSTS(1년)로 다음부터 HTTPS 만 쓰게 함',
      localOnly ? `서버가 이 PC 안(${HOST})에서만 열려 있음` : `서버가 ${HOST}:${PORT} 로 열려 있어 사내망에서 http://(평문)로 접속 가능 → service_run.bat 의 PMPIA_HOST 를 127.0.0.1 로 바꾸면 해결 (사내망 직접 접속은 끊김)`),
    C('크로스사이트 요청 위조(CSRF)', '요청 위조 차단', 'ok', '데이터를 바꾸는 모든 요청에 전용 헤더(X-PMPIA) 필수 + 쿠키 SameSite=Strict', ''),
    C('크로스사이트 스크립팅(XSS)', '화면 출력 · 보안 헤더', 'partial',
      '사용자가 입력한 글은 화면에 넣기 전에 모두 이스케이프, CSP(다른 사이트 스크립트 · 플러그인 · base 태그 차단), X-Content-Type-Options, X-Frame-Options(DENY), Referrer-Policy, Permissions-Policy, COOP',
      'CSP 가 한 파일 화면 구조 때문에 인라인 스크립트(unsafe-inline)를 허용 → 화면 구조를 나눌 때 강화 예정'),
    C('SQL 인젝션', 'DB 조회', 'ok', '모든 DB 조회를 매개변수(?) 방식으로 실행, 검색어의 % _ 도 이스케이프', ''),
    C('파일 업로드', '첨부 파일 저장', 'ok', `웹 폴더 밖(data/files)에 무작위 이름으로 저장 → 서버에서 실행될 수 없음, 1개 최대 ${MAX_FILE / 1048576}MB, 전체 한도 ${Math.round(MAX_TOTAL / 1024 ** 3)}GB, 프로젝트 쓰기 권한 확인`, ''),
    C('파일 다운로드 · 경로 추적', '첨부 내려받기 · 정적 파일 경로', 'ok', '첨부는 id 로만 찾고 프로젝트 읽기 권한 확인, 항상 내려받기(attachment)로 전달, 정적 파일은 ../ 경로 탈출 · 잘못된 URL 인코딩 거부', ''),
    C('디렉터리 인덱싱', '폴더 목록 노출', 'ok', '폴더 목록을 보여 주는 기능 없음 (파일 이름을 정확히 알아도 허용된 확장자만)', ''),
    C('관리자 페이지 노출 · 불충분한 권한 검증', '권한 확인', 'ok', '관리자 기능(사용자 · 이력 · 백업 · 보안)은 서버에서 관리자인지 확인, 프로젝트 데이터는 읽기 · 쓰기 · 관리 권한을 요청마다 확인, 계약 · 예산 정보는 관리자 · PM 만', ''),
    Object.assign(C('자동화 공격', '반복 요청 제한 · 가입 신청', 'ok', `가입 신청 IP 당 1시간 5건 · 승인 대기 최대 50건, 로그인 대량 실패 IP 는 계산 생략 · 요약 기록${SEC.signup ? '' : ' (가입 신청 꺼짐)'}`, SEC.signup ? '가입 신청 받음 (관리자 승인 후 사용)' : '가입 신청 받지 않음 (로그인 화면에 가입 신청 버튼 없음)'), { setting: 'signup' }),
    C('정보 누출', '오류 메시지', 'ok', '서버 오류는 "서버 오류가 발생했습니다." 만 보여 주고 자세한 내용은 서버 로그에만, 서버 종류 · 버전 헤더 없음', ''),
    C('감사 기록', '접속 · 변경 이력', 'ok', '로그인 · 로그아웃 · 실패 · 비밀번호 변경 · 사용자 변경 · 백업은 감사 로그, 데이터 변경은 누가 · 언제 · 무엇을 이력으로 기록',
      LOG_KEEP_DAYS ? `이력 보관 ${LOG_KEEP_DAYS}일` : '이력 보관 기간 제한 없음'),
    C('백업', 'DB 자동 백업', BACKUP_KEEP ? 'ok' : 'warn', '하루 한 번 DB 전체 백업(data/backups), 내려받는 백업에서는 로그인 세션 제거', BACKUP_KEEP ? `최근 ${BACKUP_KEEP}개 보관` : '자동 백업이 꺼져 있음 (PMPIA_BACKUP_KEEP=0)')
  ];
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  const cnt = db.prepare('SELECT COUNT(*) AS c, MAX(at) AS last FROM audit_log WHERE action = ? AND at >= ?');
  const events = SEC_EVENTS.map(([action, label]) => { const r = cnt.get(action, since); return { action, label, count: r.c, last: r.last }; });
  const mustChange = db.prepare('SELECT username, display_name FROM users WHERE must_change_pw = 1 AND active = 1 AND pending = 0 ORDER BY username').all()
    .map(u => ({ username: u.username, displayName: u.display_name }));
  return {
    settings: { ...SEC }, settingDefaults: { pwPolicy: true, loginLock: true, idleMinutes: 30, signup: true },
    appliedAt: SEC_APPLIED_AT, basis: 'KISA 주요정보통신기반시설 기술적 취약점 분석 · 평가 가이드 (웹 애플리케이션)', https, checks, events, mustChange,
    history: [
      { at: SEC_APPLIED_AT, title: 'KISA 웹 취약점 기준 보안 패치', items: [
        'public 폴더 백업 파일(index.html.bak-…) 외부 노출 차단 · 백업 파일을 웹 폴더 밖(backup\\public)으로 이동',
        '비밀번호 조합 규칙 강화 (3종류 8자 / 2종류 10자, 아이디 · 반복 · 연속 문자 금지), 규칙에 안 맞는 예전 비밀번호는 변경 요구',
        '비밀번호 변경 시 현재 비밀번호 틀림 15분 5회 제한 · 감사 기록',
        `미사용 세션 ${IDLE_MINUTES}분 만료`,
        'HSTS · Permissions-Policy · COOP 헤더 추가, CSP 에 base-uri · form-action · object-src 제한 추가',
        '잘못된 URL 인코딩 요청을 서버 오류 대신 400 으로 처리'
      ] },
      { at: '2026-11-26', title: '관리자 비밀번호 초기화 · 잠금 해제', items: [
        '관리자 비밀번호 초기화 → 기본 비밀번호로 바꾸고 다음 로그인 때 변경 강제 (must_change_pw) · 기존 세션 끊음 · 감사 기록 user-pw-reset',
        '초기화하면 그 아이디의 로그인 5회 실패 잠금(5분)을 바로 해제'
      ] }
    ]
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.webp': 'image/webp'
};
function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method Not Allowed' });
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch (e) { return send(res, 400, { error: 'Bad Request' }); }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('\0')) return send(res, 400, { error: 'Bad Request' });
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'Forbidden' });
  // [KISA 2026-11-26] 백업 · 임시 파일(index.html.bak-…, .new, ~) · 숨김 파일은 내보내지 않음: 화면에 쓰는 확장자만
  const parts = path.relative(PUBLIC_DIR, file).split(path.sep);
  if (!Object.prototype.hasOwnProperty.call(MIME, path.extname(file).toLowerCase()) || parts.some(x => x.startsWith('.') || x.endsWith('~'))) {
    return send(res, 404, { error: 'Not Found' });
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { error: 'Not Found' });
    const ext = path.extname(file).toLowerCase();
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.ttf' ? 'public, max-age=2592000' : 'no-cache'   // 글꼴은 바뀌지 않으므로 오래 캐시
    };
    // 바뀌지 않았으면 304 (브라우저 · 서비스워커가 같은 파일을 다시 받지 않게)
    const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
    headers.ETag = etag;
    headers['Last-Modified'] = st.mtime.toUTCString();
    if (String(req.headers['if-none-match'] || '').split(',').some(t => t.trim() === etag)) { res.writeHead(304, headers); return res.end(); }
    if (req.method === 'HEAD') { res.writeHead(200, headers); return res.end(); }
    // 파일을 교체 · 잠금 중일 때(EPERM 등) 읽기 오류가 나도 서버가 죽지 않게 처리
    // [2026-12-06] 요청을 보내자마자 끊는 접속(터널·브라우저 취소)마다 파일 핸들이 하나씩 남아
    // 6일 만에 8천 개를 넘고 EMFILE 로 화면 파일을 못 열었음 → 이미 끊겼으면 열지 않고, 응답이 닫히면 파일도 닫는다
    if (res.destroyed || req.socket.destroyed) return;
    const stream = fs.createReadStream(file);
    res.once('close', () => stream.destroy());
    stream.once('open', () => { res.writeHead(200, headers); stream.pipe(res); });
    stream.on('error', e => {
      console.error(`정적 파일 읽기 실패 (${rel}): ${e.code || e.message}`);
      if (!res.headersSent) send(res, 503, { error: '파일을 읽을 수 없습니다. 잠시 후 다시 시도하세요.' });
      else res.destroy();
    });
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');   // [KISA 2026-11-26] HTTPS 로 들어오면 앞으로도 HTTPS 만
  try { url = new URL(req.url, 'http://localhost'); }
  catch (e) { return send(res, 400, { error: 'Bad Request' }); }
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: '서버 오류가 발생했습니다.' });
  }
});

setInterval(() => { try { q.sessCleanup.run(nowIso()); } catch (e) {} }, 60 * 60 * 1000).unref();
// 로그인 · 가입 제한 기록, 오래된 가입 신청 정리
setInterval(() => { try { purgeLimits(); purgeOldSignups(); } catch (e) { console.error(e); } }, 60 * 60 * 1000).unref();
try { purgeOldSignups(); tx(cleanProjectAccess); } catch (e) { console.error(e); }
// 이력 보관 기간 정리 (PMPIA_LOG_KEEP_DAYS 설정 시)
try { purgeOldLogs(); } catch (e) { console.error(e); }
setInterval(() => { try { purgeOldLogs(); } catch (e) { console.error(e); } }, 6 * 60 * 60 * 1000).unref();
// 자동 백업 (시작 직후 1회 + 매시간 확인)
const runBackup = () => { try { autoBackup(); } catch (e) { console.error(nowIso(), '자동 백업 실패', e.message); } };
runBackup();
setInterval(runBackup, 60 * 60 * 1000).unref();

// 예기치 못한 오류: 시각과 함께 기록하고 종료 (start_cloudflare.bat · 외부 접속 창 · 서비스가 다시 켬)
process.on('uncaughtException', e => { console.error(nowIso(), 'FATAL', e); process.exit(1); });
process.on('unhandledRejection', e => { console.error(nowIso(), 'UNHANDLED', e); process.exit(1); });
server.on('error', e => { console.error(nowIso(), '서버 시작 실패', e.code || e); process.exit(1); });
server.listen(PORT, HOST, () => {
  console.log(`PMPia 서버 실행 중: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}  (DB: ${path.join(DATA_DIR, 'pmpia.db')})`);
});
function shutdown() {
  if (!LITESTREAM) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* 무시 */ } }   // WAL 내용을 pmpia.db 에 반영 (Litestream 이면 Litestream 이 함)
  server.close(() => { try { db.close(); } catch (e) {} process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

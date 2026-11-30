// 부관리자 권한 시험: npm test
// 선생님이 고른 학생(manager)은 공지, 대본 의견, 아침방송·일정 관리를 할 수 있고, 보통 학생은 못 한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canManage } from '../src/auth.js';
import { canEdit, canDelete, createPost } from '../src/board.js';
import { createComment } from '../src/comments.js';
import { deleteEvent } from '../src/calendar.js';
import { updateUser } from '../src/users.js';

const teacher = { name: '선생님', role: 'teacher' };
const manager = { name: '이서', role: 'student', uid: 'u1', manager: true };
const student = { name: '박하늘', role: 'student', uid: 'u2', manager: false };

/** 모든 SELECT에 rows[테이블 이름 일부]를 돌려주는 가짜 DB. 실행한 문장은 env.sqls에 */
function fakeEnv(rows = {}) {
  const sqls = [];
  const find = sql => Object.entries(rows).find(([k]) => sql.includes(k))?.[1] || [];
  const stmt = (sql, args = []) => ({
    sql, args,
    first: async () => { sqls.push({ sql, args }); return find(sql)[0] ?? null; },
    all: async () => { sqls.push({ sql, args }); return { results: find(sql) }; },
    run: async () => { sqls.push({ sql, args }); return {}; }
  });
  return {
    sqls,
    DB: {
      prepare: sql => ({ ...stmt(sql), bind: (...args) => stmt(sql, args) }),
      batch: async list => list.map(s => { sqls.push(s); return { results: find(s.sql) }; })
    }
  };
}

test('canManage: 선생님과 부관리자만', () => {
  assert.equal(canManage(teacher), true);
  assert.equal(canManage(manager), true);
  assert.equal(canManage(student), false);
  assert.equal(canManage(null), false);
});

test('게시판: 부관리자는 공지를 고치고 지우지만 남의 메모는 못 건드린다', () => {
  const notice = { kind: 'notice', created_by_uid: '' };
  const othersMemo = { kind: 'memo', created_by_uid: 'u2' };
  assert.equal(canEdit(notice, manager), true);
  assert.equal(canDelete(notice, manager), true);
  assert.equal(canEdit(othersMemo, manager), false);
  assert.equal(canDelete(othersMemo, manager), false);
  assert.equal(canEdit(notice, student), false);
  // 선생님은 부관리자가 쓴 공지도 고친다
  assert.equal(canEdit({ kind: 'notice', created_by_uid: 'u1' }, teacher), true);
});

test('공지 쓰기: 부관리자는 되고 자기에게는 알림을 보내지 않는다, 보통 학생은 403', async () => {
  const env = fakeEnv({ 'FROM users': [{ id: 'u1', name: '이서' }, { id: 'u2', name: '박하늘' }] });
  await createPost(env, manager, { kind: 'notice', title: '회의 있어요' }).catch(() => {}); // 끝의 다시 읽기는 가짜 DB라 무시
  const notifyArgs = env.sqls.filter(s => s.sql.includes('INSERT INTO notifications')).map(s => s.args.join(','));
  assert.ok(env.sqls.some(s => s.sql.includes('INSERT INTO posts')));
  assert.ok(notifyArgs.every(a => !a.includes('u1')), '쓴 사람에게는 알림이 없어야 해요');
  await assert.rejects(createPost(fakeEnv(), student, { kind: 'notice', title: 'x' }), { status: 403 });
});

test('대본 의견: 부관리자는 남기고 보통 학생은 403', async () => {
  const env = fakeEnv({ 'FROM scripts': [{ id: 's1', broadcast_date: '2026-12-04', created_by: '박하늘', announcers: '' }] });
  await createComment(env, manager, 's1', { section: 'greeting', body: '좋아요' }).catch(() => {}); // 끝의 다시 읽기는 가짜 DB라 무시
  assert.ok(env.sqls.some(s => s.sql.includes('INSERT INTO script_comments')));
  await assert.rejects(createComment(fakeEnv(), student, 's1', { section: 'greeting', body: 'x' }), { status: 403 });
});

test('일정 지우기: 부관리자는 남이 만든 일정도 지운다', async () => {
  const ev = [{ id: 'e1', category: '연습', created_by_uid: 'u9', members: '[]' }];
  assert.deepEqual(await deleteEvent(fakeEnv({ calendar_events: ev }), manager, 'e1'), { ok: true });
  await assert.rejects(deleteEvent(fakeEnv({ calendar_events: ev }), student, 'e1'), { status: 403 });
});

test('학생 계정 고치기: manager 값을 저장한다', async () => {
  const env = fakeEnv({ 'FROM users WHERE id': [{ id: 'u2', name: '박하늘', login_id: '박하늘', active: 1, manager: 0 }] });
  await updateUser(env, 'u2', { manager: true });
  const upd = env.sqls.find(s => s.sql.startsWith('UPDATE users'));
  assert.deepEqual(upd.args, ['박하늘', '박하늘', 1, 1, 'u2']);
});

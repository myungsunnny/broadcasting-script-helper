-- 사이트 설정: 선생님(admin)이 사이트에서 바꾼 비밀번호 해시를 둔다. (없으면 TEACHER_PASSWORD 비밀값으로 확인)
-- 이미 만들어진 데이터베이스에 한 번만 실행한다. (새로 설치할 때는 schema.sql에 이미 들어 있음)
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

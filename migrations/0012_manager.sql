-- 부관리자: 선생님이 고른 학생은 공지 쓰기, 대본 완료·의견, 아침방송·일정 관리를 할 수 있다.
-- 이미 만들어진 데이터베이스에 한 번만 실행한다. (새로 설치할 때는 schema.sql에 이미 들어 있음)
ALTER TABLE users ADD COLUMN manager INTEGER NOT NULL DEFAULT 0;

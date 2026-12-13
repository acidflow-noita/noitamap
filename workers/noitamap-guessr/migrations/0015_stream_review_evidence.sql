-- Session observations can precede result publication. Keep them separate
-- from permanent score documents and public replay pages.
CREATE TABLE stream_review_evidence (
  game_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK(slot BETWEEN 0 AND 4),
  expires_at INTEGER NOT NULL,
  envelope TEXT NOT NULL CHECK(length(envelope) BETWEEN 1 AND 98304),
  PRIMARY KEY(game_id,player_id,slot)
) WITHOUT ROWID;
CREATE INDEX stream_review_expiry ON stream_review_evidence(expires_at);
-- A full review store must not prevent a game from finishing or displace
-- scores. Budget the encrypted bytes plus an allowance for keys and indexes.
CREATE TABLE stream_review_usage (
  id INTEGER PRIMARY KEY CHECK(id=1),
  used_bytes INTEGER NOT NULL CHECK(used_bytes>=0)
);
INSERT INTO stream_review_usage(id,used_bytes) VALUES(1,0);
CREATE TRIGGER stream_review_limit BEFORE INSERT ON stream_review_evidence
WHEN (SELECT used_bytes FROM stream_review_usage WHERE id=1)+length(NEW.envelope)+1024>33554432
BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER stream_review_charge AFTER INSERT ON stream_review_evidence BEGIN
  UPDATE stream_review_usage SET used_bytes=used_bytes+length(NEW.envelope)+1024 WHERE id=1;
END;
CREATE TRIGGER stream_review_unchanged BEFORE UPDATE ON stream_review_evidence BEGIN
  SELECT RAISE(ABORT,'Review records are immutable');
END;
CREATE TRIGGER stream_review_release AFTER DELETE ON stream_review_evidence BEGIN
  UPDATE stream_review_usage SET used_bytes=used_bytes-length(OLD.envelope)-1024 WHERE id=1;
END;
CREATE TRIGGER stream_review_result_removed AFTER DELETE ON stream_results BEGIN
  DELETE FROM stream_review_evidence WHERE game_id=OLD.id;
END;
CREATE TRIGGER stream_review_game_removed AFTER INSERT ON stream_result_removals BEGIN
  DELETE FROM stream_review_evidence WHERE game_id=NEW.id;
END;

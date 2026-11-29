-- One compact row per published game. Deleting a result also removes its contribution.
CREATE TABLE stream_result_stats (
  result_id TEXT PRIMARY KEY REFERENCES stream_results(id) ON DELETE CASCADE,
  rounds INTEGER NOT NULL CHECK(rounds >= 0),
  players TEXT NOT NULL CHECK(json_valid(players) AND json_type(players) = 'array')
) WITHOUT ROWID;
CREATE TRIGGER stream_result_stats_insert AFTER INSERT ON stream_result_stats BEGIN
  UPDATE stream_result_storage SET used_bytes=used_bytes+length(CAST(NEW.players AS BLOB))+4096 WHERE id=1;
END;
CREATE TRIGGER stream_result_stats_delete AFTER DELETE ON stream_result_stats BEGIN
  UPDATE stream_result_storage SET used_bytes=used_bytes-length(CAST(OLD.players AS BLOB))-4096 WHERE id=1;
END;

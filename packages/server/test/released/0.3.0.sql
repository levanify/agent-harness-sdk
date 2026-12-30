-- What version 0.3.0 wrote. It never changes: later versions have to go on reading it.
CREATE TABLE conversations (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
CREATE INDEX by_owner ON conversations (owner, updated_at DESC);
CREATE TABLE events (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, turn_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (conversation_id, seq)
    ) STRICT, WITHOUT ROWID;
CREATE INDEX turns ON events (type, turn_id) WHERE type IN ('turn.started', 'turn.ended');
CREATE TABLE bindings (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      harness TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (conversation_id, harness)
    ) STRICT;
CREATE TABLE images (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      id TEXT NOT NULL, media_type TEXT NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (conversation_id, id)
    ) STRICT;
CREATE TABLE secrets (
      owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, sealed BLOB NOT NULL,
      PRIMARY KEY (owner, kind, name)
    ) STRICT;
INSERT INTO conversations VALUES ('a', 'person:ada', '2026-01-02', '{"id":"a","owner":"person:ada","person":"ada","organization":null,"title":"Plans","createdAt":"2026-01-01","updatedAt":"2026-01-02","allowed":["edit"],"instructions":"Be brief.","tools":"mcp","approval":"ask","connections":null}');
INSERT INTO events VALUES ('a', 1, 't', 'turn.started', '{"time":"2026-12-30T16:17:51.580Z","type":"turn.started","harness":"claude","model":"claude-opus-5-6"}');
INSERT INTO events VALUES ('a', 2, 't', 'item.completed', '{"time":"2026-12-30T16:17:51.826Z","type":"item.completed","item":{"type":"message","id":"i","role":"user","text":"hello","images":[{"id":"p","mediaType":"image/png"}]},"status":"completed"}');
INSERT INTO events VALUES ('a', 3, 't', 'turn.ended', '{"time":"2026-12-30T16:17:51.827Z","type":"turn.ended","result":{"status":"completed"},"usage":null}');
INSERT INTO bindings VALUES ('a', 'claude', '{"sessionId":"s","seenSeq":3,"fingerprint":"f"}');
INSERT INTO images VALUES ('a', 'p', 'image/png', x'89504e470d0a1a0a');
INSERT INTO secrets VALUES ('ada', 'key', 'anthropic', x'27f942b625b3b76c51d2d7a314aca1e8f8c19dd2738d53d95775638ecd2cb5e5df95e806f2bef20baf4800ce9b733126df9cfef2a4658f127205d5a879a3ceccb207ef2e8a128c4b281f20009da90c');
INSERT INTO secrets VALUES ('ada', 'connection', 'office', x'91aa563c3051bc3b77ccf79a8198c29f5163ada989b4f621bc9c5ab084c7f0be62d36b5d4909afcebfb662d64ac83d6807fa00a430c1c5026abae126c6515005a50b78ed2442d620c83a1b340cf50a04');
PRAGMA user_version = 2;

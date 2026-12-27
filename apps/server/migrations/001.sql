BEGIN IMMEDIATE;
CREATE TABLE vaults(id TEXT PRIMARY KEY, join_digest TEXT NOT NULL);
CREATE TABLE devices(vault TEXT NOT NULL REFERENCES vaults, id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, PRIMARY KEY(vault,id));
CREATE TABLE objects(vault TEXT NOT NULL REFERENCES vaults, hash TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(vault, hash));
CREATE TABLE revisions(
 vault TEXT NOT NULL, seq INTEGER NOT NULL, file TEXT NOT NULL, rev TEXT NOT NULL,
 device TEXT NOT NULL, op TEXT NOT NULL, hash TEXT, event TEXT NOT NULL,
 PRIMARY KEY(vault,seq), UNIQUE(vault,op), UNIQUE(vault,rev),
 FOREIGN KEY(vault,hash) REFERENCES objects(vault,hash),
 FOREIGN KEY(vault,device) REFERENCES devices(vault,id)
);
CREATE TABLE heads(vault TEXT NOT NULL, file TEXT NOT NULL, rev TEXT NOT NULL, path TEXT,
 PRIMARY KEY(vault,file), UNIQUE(vault,path), FOREIGN KEY(vault,rev) REFERENCES revisions(vault,rev));
PRAGMA user_version=1;
COMMIT;

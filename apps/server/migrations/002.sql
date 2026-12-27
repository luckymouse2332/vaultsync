BEGIN IMMEDIATE;
CREATE TABLE grouped_vaults(vault TEXT PRIMARY KEY REFERENCES vaults(id));
CREATE INDEX live_paths ON heads(vault,path) WHERE path IS NOT NULL;
PRAGMA user_version=2;
COMMIT;

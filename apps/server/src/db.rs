use crate::{Error, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unicode_normalization::is_nfc;
use uuid::Uuid;

fn required<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<String>, D::Error> {
    Option::deserialize(d)
}
pub fn id() -> String {
    Uuid::new_v4().to_string()
}
pub fn digest(b: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(b))
}
pub fn is_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
pub fn is_id(s: &str) -> bool {
    Uuid::parse_str(s).is_ok_and(|x| x.to_string() == s)
}
fn valid_path(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 1024
        && is_nfc(s)
        && s.split('/').all(|p| {
            let stem = p
                .split('.')
                .next()
                .unwrap_or_default()
                .trim_end_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .to_ascii_uppercase();
            let reserved = matches!(
                stem.as_str(),
                "CON" | "AUX" | "PRN" | "NUL" | "CONIN$" | "CONOUT$"
            ) || ["LPT", "COM"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|n| {
                    matches!(
                        n,
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            });
            !p.is_empty()
                && p.len() <= 255
                && !p.starts_with('.')
                && !p.ends_with([' ', '.'])
                && !reserved
                && !p.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
                && !p.chars().any(char::is_control)
        })
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Op {
    pub v: u8,
    pub op: String,
    pub file: String,
    pub path: String,
    #[serde(deserialize_with = "required")]
    pub base: Option<String>,
    #[serde(deserialize_with = "required")]
    pub hash: Option<String>,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct Event {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<Group>,
    #[serde(flatten)]
    pub change: Op,
    pub device: String,
    pub seq: i64,
    pub rev: String,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct Group {
    pub id: String,
    pub index: usize,
    pub size: usize,
}
pub fn legacy_guard(db: &Connection, v: &str, modern: bool) -> Result<()> {
    if !modern
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM grouped_vaults WHERE vault=?)",
            [v],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(Error::Version);
    }
    Ok(())
}

pub fn open(path: &str) -> Result<Connection> {
    let db = Connection::open(path)?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;")?;
    match db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? {
        0 => {
            db.execute_batch(include_str!("../migrations/001.sql"))?;
            db.execute_batch(include_str!("../migrations/002.sql"))?;
        }
        1 => db.execute_batch(include_str!("../migrations/002.sql"))?,
        2 => (),
        _ => return Err(Error::Internal),
    }
    Ok(db)
}
pub fn cursor(db: &Connection, v: &str) -> Result<i64> {
    Ok(db.query_row(
        "SELECT coalesce(max(seq),0) FROM revisions WHERE vault=?",
        [v],
        |r| r.get(0),
    )?)
}
pub fn changes(db: &Connection, v: &str, after: i64) -> Result<Vec<Event>> {
    if after < 0 || after > cursor(db, v)? {
        return Err(Error::Cursor);
    }
    let mut stmt =
        db.prepare("SELECT event FROM revisions WHERE vault=? AND seq>? ORDER BY seq LIMIT 100")?;
    let mut rows = stmt.query(params![v, after])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(serde_json::from_str(&row.get::<_, String>(0)?)?);
    }
    Ok(out)
}

pub fn commit(
    db: &mut Connection,
    v: &str,
    device: String,
    ops: Vec<Op>,
    modern: bool,
) -> Result<(Vec<Event>, bool)> {
    let size = ops.len();
    if !(1..=64).contains(&size) {
        return Err(Error::Invalid);
    }
    let group_id = ops[0].op.clone();
    let group = |index| {
        (size > 1).then(|| Group {
            id: group_id.clone(),
            index,
            size,
        })
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    legacy_guard(&tx, v, modern)?;
    let mut ids = std::collections::HashSet::new();
    let mut keys = std::collections::HashSet::new();
    let mut out = vec![];
    for (index, c) in ops.iter().enumerate() {
        if !ids.insert(&c.file) || !keys.insert(&c.op) {
            return Err(Error::Invalid);
        }
        if c.v != 1 {
            return Err(Error::Version);
        }
        if !is_id(&c.op)
            || !is_id(&c.file)
            || !valid_path(&c.path)
            || c.hash.as_ref().is_some_and(|s| !is_hash(s))
            || c.base.as_ref().is_some_and(|s| !is_id(s))
        {
            return Err(Error::Invalid);
        }

        let old: Option<String> = tx
            .query_row(
                "SELECT event FROM revisions WHERE vault=? AND op=?",
                params![v, c.op],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(s) = old {
            let prior: Event = serde_json::from_str(&s)?;

            if prior.device != device || prior.change != *c || prior.group != group(index) {
                return Err(Error::Reuse);
            }
            out.push(prior);
        }
    }
    if !out.is_empty() {
        return if out.len() == size {
            Ok((out, false))
        } else {
            Err(Error::Reuse)
        };
    }
    // Only existing, live identities can participate in a move group.
    // Free paths inside the transaction; other connections see only the final graph.
    if size > 1 {
        for c in &ops {
            if c.hash.is_none() || tx.execute("UPDATE heads SET path=NULL WHERE vault=? AND file=? AND rev=? AND path IS NOT NULL",params![v,c.file,c.base])?!=1{return Err(Error::Conflict)}
        }
        tx.execute("INSERT OR IGNORE INTO grouped_vaults VALUES (?)", [v])?;
    }
    let first = cursor(&tx, v)? + 1;
    if first + size as i64 > 9007199254740992 {
        return Err(Error::Invalid);
    }
    for (index, c) in ops.into_iter().enumerate() {
        let head: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT rev,path FROM heads WHERE vault=? AND file=?",
                params![v, c.file],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if head.as_ref().map(|h| &h.0) != c.base.as_ref() {
            return Err(Error::Conflict);
        }
        let key = c.path.to_lowercase();
        let path = if let Some(h) = &c.hash {
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM objects WHERE vault=? AND hash=?)",
                [v, h],
                |r| r.get::<_, bool>(0),
            )? {
                return Err(Error::Missing);
            }
            // Reserve both the path and its directory prefixes.
            let occupied: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM heads WHERE vault=?1 AND file<>?2 AND path IS NOT NULL
             AND (path=?3 OR instr(path,?3||'/')=1 OR instr(?3,path||'/')=1))",
                params![v, c.file, key],
                |r| r.get(0),
            )?;
            if occupied {
                return Err(Error::Conflict);
            }
            Some(key)
        } else {
            if head.and_then(|h| h.1).as_ref() != Some(&key) {
                return Err(Error::Conflict);
            }
            None
        };
        let e = Event {
            device: device.clone(),
            group: group(index),
            change: c,
            seq: first + index as i64,
            rev: id(),
        };
        let c = &e.change;
        tx.execute(
            "INSERT INTO revisions VALUES (?,?,?,?,?,?,?,?)",
            params![
                v,
                e.seq,
                c.file,
                e.rev,
                e.device,
                c.op,
                c.hash,
                serde_json::to_string(&e)?
            ],
        )?;
        tx.execute(
            "INSERT INTO heads VALUES (?,?,?,?) ON CONFLICT(vault,file)
         DO UPDATE SET rev=excluded.rev,path=excluded.path",
            params![v, c.file, e.rev, path],
        )?;

        out.push(e);
    }
    tx.commit()?;
    Ok((out, true))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_vectors() {
        let f: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/v1.json")).unwrap();
        for k in ["valid", "invalid"] {
            for p in f[k].as_array().unwrap() {
                assert_eq!(valid_path(p.as_str().unwrap()), k == "valid", "{p}");
            }
        }
        assert_eq!(digest([]), f["empty"]);
        let e: Event = serde_json::from_value(f["event"].clone()).unwrap();
        assert_eq!(serde_json::to_value(e).unwrap(), f["event"]);
        let g: Group = serde_json::from_value(f["group"].clone()).unwrap();
        assert_eq!(serde_json::to_value(g).unwrap(), f["group"]);
    }
    #[test]
    fn rollback_and_replay() {
        let mut db = open(":memory:").unwrap();
        db.execute_batch(
            "INSERT INTO vaults VALUES ('v','k'); INSERT INTO devices VALUES ('v','d','k');",
        )
        .unwrap();
        let mut op = Op {
            v: 1,
            op: id(),
            file: id(),
            path: "a".into(),
            base: None,
            hash: Some(digest([])),
        };
        assert!(matches!(
            commit(&mut db, "v", "d".into(), vec![op], true),
            Err(Error::Missing)
        ));
        assert_eq!(cursor(&db, "v").unwrap(), 0);
        db.execute("INSERT INTO objects VALUES('v',?,X'')", [digest([])])
            .unwrap();
        op = Op {
            v: 1,
            op: id(),
            file: id(),
            path: "a".into(),
            base: None,
            hash: Some(digest([])),
        };
        let mut es = commit(&mut db, "v", "d".into(), vec![op], true).unwrap();
        let e = es.0.remove(0);
        assert_eq!(
            commit(&mut db, "v", "d".into(), vec![e.change], true)
                .unwrap()
                .0[0]
                .rev,
            e.rev
        );
        assert_eq!(changes(&db, "v", 0).unwrap().len(), 1);
    }
    #[test]
    fn upgrade_preserves_v1_history() {
        let path = std::env::temp_dir().join(format!("vaultsync-{}.sqlite", id()));
        let db = Connection::open(&path).unwrap();
        db.execute_batch(include_str!("../migrations/001.sql"))
            .unwrap();
        let event = serde_json::from_str::<serde_json::Value>(include_str!(
            "../../../tests/fixtures/v1.json"
        ))
        .unwrap()["event"]
            .clone();
        db.execute_batch("INSERT INTO vaults VALUES('v','join');")
            .unwrap();
        db.execute(
            "INSERT INTO devices VALUES('v',?,'credential')",
            [event["device"].as_str().unwrap()],
        )
        .unwrap();
        db.execute("INSERT INTO objects VALUES('v',?,X'')", [digest([])])
            .unwrap();
        let e: Event = serde_json::from_value(event.clone()).unwrap();
        db.execute(
            "INSERT INTO revisions VALUES('v',1,?,?,?,?,?,?)",
            params![
                e.change.file,
                e.rev,
                e.device,
                e.change.op,
                e.change.hash,
                event.to_string()
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO heads VALUES('v',?,?,?)",
            params![e.change.file, e.rev, e.change.path],
        )
        .unwrap();
        drop(db);
        let db = open(path.to_str().unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(&changes(&db, "v", 0).unwrap()[0]).unwrap(),
            event
        );
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
}

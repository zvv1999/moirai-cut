//! Media bytes live in the selected library, never in an editor path from a request.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
const ITEM: &str = "motion_component_v1";
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Record {
    revision: String,
    build: String,
    kind: String,
    title: String,
    sha256: String,
    preview_hash: String,
    created: u64,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Command {
    Commit {
        record: Record,
        design: Value,
        movie: String,
    },
    Import {
        record: Record,
        design: Value,
        movie: String,
        stamp: String,
    },
    List,
    Read {
        revision: String,
    },
}
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn sha(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn save(db: &Connection, record: Record, design: Value, movie: String) -> Result<Value> {
    ensure!(
        sha(&record.revision)
            && sha(&record.sha256)
            && sha(&record.preview_hash)
            && label(&record.build)
            && label(&record.title),
        "组件标识无效"
    );
    ensure!(
        matches!(
            record.kind.as_str(),
            "title" | "caption" | "comment" | "ranking" | "deck" | "reveal"
        ) && design["kind"] == record.kind
            && design["lines"][0] == record.title,
        "组件与参数不一致"
    );
    ensure!(serde_json::to_vec(&design)?.len() <= 21_000_000, "参数过大");
    let bytes = STANDARD.decode(movie)?;
    ensure!(
        bytes.len() <= 20_000_000
            && bytes.get(4..8) == Some(b"ftyp")
            && hash(&bytes) == record.sha256,
        "组件成片校验不通过"
    );
    let stamp = digest(&(&record.revision, &record.build, &design, &record.sha256))?;
    if let Some(prev) = optional::<Value>(db, ITEM, &record.revision)? {
        // Build receipts are machine-specific. Re-importing the exact same
        // design and movie must preserve the first successful build's receipt.
        let prior = read(db, &record.revision)?;
        ensure!(
            prev["sha256"] == record.sha256 && prior["design"] == design,
            "同版本组件不可替换"
        );
        return Ok(json!({"saved":false,"stamp":prev["stamp"]}));
    }
    db.execute(
        "INSERT OR IGNORE INTO studio_movies(sha,media) VALUES(?1,?2)",
        rusqlite::params![&record.sha256, &bytes],
    )?;
    let mut value = serde_json::to_value(&record)?;
    value["stamp"] = json!(stamp);
    store::put(db, ITEM, &record.revision, &value)?;
    store::put(db, "motion_design_v1", &record.revision, &design)?;
    Ok(json!({"saved":true,"stamp":stamp}))
}
fn read(db: &Connection, revision: &str) -> Result<Value> {
    ensure!(sha(revision), "无效组件版本");
    let record: Value = store::get(db, ITEM, revision)?;
    let design: Value = store::get(db, "motion_design_v1", revision)?;
    let sha = record["sha256"].as_str().context("成片记录损坏")?;
    let bytes: Vec<u8> =
        db.query_row("SELECT media FROM studio_movies WHERE sha=?1", [sha], |r| {
            r.get(0)
        })?;
    ensure!(
        record["revision"] == revision
            && record["stamp"] == digest(&(revision, &record["build"], &design, sha))?
            && hash(&bytes) == sha,
        "组件内容已变化"
    );
    Ok(json!({"record":record,"design":design,"movie":STANDARD.encode(bytes)}))
}
fn execute(db: &Connection, cmd: Command) -> Result<Value> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS studio_movies(sha TEXT PRIMARY KEY,media BLOB NOT NULL)",
    )?;
    match cmd {
        Command::Commit {
            record,
            design,
            movie,
        } => save(db, record, design, movie),
        Command::Import {
            record,
            design,
            movie,
            stamp,
        } => {
            ensure!(
                stamp == digest(&(&record.revision, &record.build, &design, &record.sha256))?,
                "组件包参数校验不通过"
            );
            save(db, record, design, movie)
        }
        Command::List => {
            let mut items = store::list::<Value>(db, ITEM)?;
            items.sort_by_key(|i| std::cmp::Reverse(i["created"].as_u64()));
            Ok(json!({"items":items}))
        }
        Command::Read { revision } => read(db, &revision),
    }
}
pub(super) async fn handle(
    State(app): State<Shared>,
    Json(cmd): Json<Command>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| execute(db, cmd).map(Json))).await
}

//! Library-owned creative inputs, immutable snapshots and resumable production runs.
use super::*;
use rusqlite::{Connection, OptionalExtension};
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
mod assets;
mod brief;
mod components;
mod editorial;
mod extensions;
mod jobs;
mod layers;
mod reference;
mod retarget;
mod runs;
pub(super) mod sound;
mod studio;
mod tasks;

pub(super) fn router() -> Router<Shared> {
    Router::new()
        .merge(extensions::router())
        .merge(jobs::router())
        .merge(sound::router())
        .route(
            "/studio-rules",
            post(studio::rules).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/studio-components",
            post(components::handle).layer(DefaultBodyLimit::max(48 * 1024 * 1024)),
        )
        .route("/studio-tasks", post(tasks::handle))
        .route("/briefs", post(brief::handle))
        .route("/retarget", post(retarget::plan))
        .route(
            "/direct",
            post(runs::direct::plan).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/layer-media/{key}",
            get(layers::read)
                .post(layers::upload)
                .layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route("/shot-evidence/{id}", get(sound::shot))
        .route("/usage", get(runs::trace::list))
        .route(
            "/knowledge",
            post(editorial::handle).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route("/asset-directory", get(runs::trace::assets))
        .route("/creative", get(assets::list).post(assets::write))
        .route("/creative/{key}/{version}", get(assets::read))
        .route(
            "/references",
            post(reference::extract).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route("/speech-estimate", post(reference::estimate))
        .route("/productions", get(runs::list).post(runs::plan))
        .route("/productions/{key}/render", post(runs::render))
        .route("/productions/{key}", get(runs::read).post(runs::change))
}
fn digest(v: &impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(v)?)))
}
fn optional<T: DeserializeOwned>(db: &Connection, kind: &str, key: &str) -> Result<Option<T>> {
    let value: Option<String> = db
        .query_row(
            "SELECT body FROM records WHERE kind=?1 AND id=?2",
            [kind, key],
            |r| r.get(0),
        )
        .optional()?;
    value
        .map(|s| serde_json::from_str(&s).map_err(Into::into))
        .transpose()
}
fn valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
fn label(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 2000 && !s.contains('\0')
}
fn local() -> ApiResult<()> {
    ensure_api(!crate::edge::coordinator(), "制作操作请使用本机素材库")
}

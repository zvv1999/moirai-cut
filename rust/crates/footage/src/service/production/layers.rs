use super::*;
use axum::body::Bytes;
const KIND: &str = "layer_wav_v1";
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Layer {
    kind: String,
    start_ticks: i64,
    duration_ticks: i64,
    #[serde(default)]
    trim_start: i64,
    #[serde(default)]
    media_sha256: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    voice_asset_ref: String,
    #[serde(default)]
    job_ref: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    authorization: String,
}
fn hash_ok(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit())
}
fn path(app: &App, key: &str) -> Result<PathBuf> {
    ensure!(hash_ok(key), "无效媒体摘要");
    Ok(app
        .config
        .data_dir
        .join("layer-media")
        .join(format!("{key}.wav")))
}
pub(super) fn validate(db: &Connection, items: &[Layer]) -> Result<()> {
    ensure!((1..=1000).contains(&items.len()), "缺少轨道元素或元素过多");
    for l in items {
        ensure!(
            l.start_ticks >= 0
                && l.start_ticks <= TICKS * 3600 * 8
                && l.duration_ticks > 0
                && l.duration_ticks <= TICKS * 3600
                && l.trim_start >= 0
                && l.trim_start <= TICKS * 3600,
            "无效的轨道时间"
        );
        if l.kind == "caption" {
            ensure!(
                l.media_sha256.is_empty()
                    && l.trim_start == 0
                    && label(&l.text)
                    && l.voice_asset_ref.is_empty()
                    && l.job_ref.is_empty(),
                "字幕内容无效"
            );
        } else {
            ensure!(
                matches!(
                    l.kind.as_str(),
                    "narration" | "sync" | "effect" | "ambience" | "music"
                ) && (l.kind != "music" || label(&l.authorization))
                    && hash_ok(&l.media_sha256)
                    && l.text.is_empty(),
                "仅接收已授权的本地声音，音乐须注明授权来源"
            );
            ensure!(
                (l.voice_asset_ref.is_empty() && l.job_ref.is_empty())
                    || (l.kind == "narration" && valid(&l.voice_asset_ref) && valid(&l.job_ref)),
                "合成配音需同时提供音色资产与平台调用编号"
            );
            let length: i64 = store::get(db, KIND, &l.media_sha256)?;
            ensure!(
                l.duration_ticks + l.trim_start <= length + 2,
                "音轨超出实际文件长度"
            );
        }
    }
    Ok(())
}
pub(super) fn check(pins: &[assets::Asset], end: Option<i64>) -> Result<()> {
    let grant = pins
        .iter()
        .find(|a| a.kind == "voice")
        .and_then(|a| a.content.grant.as_ref());
    let mut used = false;
    for item in pins.iter().flat_map(|a| &a.content.layers) {
        ensure!(
            end.is_none_or(|limit| item.start_ticks + item.duration_ticks <= limit),
            "字幕或声音超出画面时长，请先对齐"
        );
        if !item.voice_asset_ref.is_empty() {
            ensure!(
                grant.is_some_and(|g| g.asset_ref == item.voice_asset_ref),
                "音色授权与配音来源不一致"
            );
            used = true
        }
    }
    ensure!(
        grant.is_none() || used,
        "需要此授权音色的实际配音文件和平台来源"
    );
    Ok(())
}
pub(super) async fn upload(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    data: Bytes,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        let dest = path(&app, &key)?;
        ensure!(
            data.starts_with(b"RIFF")
                && data.get(8..12) == Some(&b"WAVE"[..])
                && format!("{:x}", Sha256::digest(&data)) == key,
            "仅接受摘要相符的 WAV 音频"
        );
        fs::create_dir_all(dest.parent().unwrap())?;
        let tmp = dest.with_extension(format!("{}.tmp", id()));
        fs::write(&tmp, data)?;
        let out = (|| -> Result<_> {
            let args = [
                "-v",
                "error",
                "-f",
                "wav",
                "-show_streams",
                "-show_format",
                "-of",
                "json",
                tmp.to_str().context("文件路径无效")?,
            ]
            .map(str::to_owned);
            let info: Value =
                serde_json::from_str(&app.media.run(&app.media.ffprobe, &args, 25)?)?;
            ensure!(
                info["streams"][0]["codec_name"]
                    .as_str()
                    .is_some_and(|v| v.starts_with("pcm_")),
                "仅支持 PCM WAV"
            );
            let duration = info["format"]["duration"]
                .as_str()
                .context("缺少音频时长")?
                .parse::<f64>()?;
            ensure!(
                duration.is_finite() && duration > 0. && duration <= 3600.,
                "无效音频时长"
            );
            let length = (duration * TICKS as f64).round() as i64;
            if !dest.exists() {
                fs::rename(&tmp, &dest)?
            }
            ensure!(storage::hash(&dest)? == key, "音频缓存已损坏");
            app.db.put(KIND, &key, &length)?;
            Ok(Json(json!({"sha256":key,"durationTicks":length})))
        })();
        let _ = fs::remove_file(tmp);
        out
    })
    .await
}
pub(super) async fn read(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
) -> ApiResult<Response> {
    blocking(move || {
        let dest = path(&app, &key)?;
        let length = app.db.get::<i64>(KIND, &key)?;
        ensure!(storage::hash(&dest)? == key, "音频缓存校验失败");
        Ok(Response::builder()
            .header(header::CONTENT_TYPE, "audio/wav")
            .header("x-moirai-ticks", length)
            .body(Body::from(fs::read(dest)?))?)
    })
    .await
}

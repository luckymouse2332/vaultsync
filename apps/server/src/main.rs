mod db;
use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message, WebSocket},
        DefaultBodyLimit, Path, Query, State, WebSocketUpgrade,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use db::{digest, id};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{broadcast, Semaphore};

type Result<T> = std::result::Result<T, Error>;
#[derive(Debug)]
enum Error {
    Auth,
    Invalid,
    Missing,
    Conflict,
    Reuse,
    Version,
    Cursor,
    Busy,
    Large,
    Timeout,
    Internal,
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        tracing::error!(error=%e,"sqlite");
        Self::Internal
    }
}
impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        Self::Internal
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let code = match self {
            Self::Auth => 401,
            Self::Missing => 404,
            Self::Conflict | Self::Reuse | Self::Cursor => 409,
            Self::Version => 426,
            Self::Invalid => 400,
            Self::Busy => 429,
            Self::Large => 413,
            Self::Timeout => 408,
            Self::Internal => 500,
        };
        (
            StatusCode::from_u16(code).unwrap(),
            Json(json!({"error":format!("{self:?}")})),
        )
            .into_response()
    }
}
#[derive(Clone)]
struct App {
    db: Arc<Mutex<Connection>>,
    admin: String,
    events: broadcast::Sender<(String, String)>,
    uploads: Arc<Semaphore>,
    controls: Arc<Semaphore>,
    downloads: Arc<Semaphore>,
    jobs: Arc<Semaphore>,
    stop: tokio::sync::watch::Receiver<bool>,
    slots: Arc<Semaphore>,
}
impl App {
    async fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let db = self.db.clone();
        let slot = self
            .jobs
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Busy)?;
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            f(&mut *db.lock().map_err(|_| Error::Internal)?)
        })
        .await
        .map_err(|_| Error::Internal)?
    }
    async fn auth(&self, v: &str, h: &HeaderMap) -> Result<String> {
        let token = bearer(h)?;
        let v = v.to_owned();
        self.run(move |db| {
            db.query_row(
                "SELECT id FROM devices WHERE vault=? AND digest=?",
                [v, token],
                |r| r.get(0),
            )
            .optional()?
            .ok_or(Error::Auth)
        })
        .await
    }
}
fn bearer(h: &HeaderMap) -> Result<String> {
    h.get("authorization")
        .and_then(|x| x.to_str().ok())
        .and_then(|x| x.strip_prefix("Bearer "))
        .map(digest)
        .ok_or(Error::Auth)
}
async fn create(State(s): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    if bearer(&h)? != s.admin {
        return Err(Error::Auth);
    }
    s.run(|db| {
        let v = id();
        let join = id();
        db.execute("INSERT INTO vaults VALUES(?,?)", params![v, digest(&join)])?;
        Ok(Json(json!({"vault":v,"join":join})))
    })
    .await
}
async fn register(
    State(s): State<App>,
    Path(v): Path<String>,
    h: HeaderMap,
) -> Result<Json<Value>> {
    let join = bearer(&h)?;
    s.run(move |db| {
        let device = id();
        let token = id();
        if db.execute(
            "INSERT INTO devices SELECT id,?,? FROM vaults WHERE id=? AND join_digest=?",
            params![device, digest(&token), v, join],
        )? != 1
        {
            return Err(Error::Auth);
        }
        Ok(Json(json!({"device":device,"token":token})))
    })
    .await
}
async fn limited(body: Body, max: usize) -> Result<Bytes> {
    let seconds = if max > 131072 { 60 } else { 5 };
    tokio::time::timeout(
        Duration::from_secs(seconds),
        axum::body::to_bytes(body, max),
    )
    .await
    .map_err(|_| Error::Timeout)?
    .map_err(|_| Error::Large)
}
async fn put_blob(
    State(s): State<App>,
    Path((v, hash)): Path<(String, String)>,
    h: HeaderMap,
    body: Body,
) -> Result<StatusCode> {
    s.auth(&v, &h).await?;
    let _slot = s
        .uploads
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Busy)?;
    let b = limited(body, 16 * 1024 * 1024).await?;
    if !db::is_hash(&hash)
        || tokio::task::spawn_blocking({
            let b = b.clone();
            move || digest(b)
        })
        .await
        .map_err(|_| Error::Internal)?
            != hash
    {
        return Err(Error::Invalid);
    }
    s.run(move |db| {
        db.execute(
            "INSERT OR IGNORE INTO objects VALUES (?,?,?)",
            params![v, hash, &b[..]],
        )?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}
struct Download(Vec<u8>, tokio::sync::OwnedSemaphorePermit);
impl AsRef<[u8]> for Download {
    fn as_ref(&self) -> &[u8] {
        let _guard = &self.1;
        &self.0
    }
}
async fn get_blob(
    State(s): State<App>,
    Path((v, hash)): Path<(String, String)>,
    h: HeaderMap,
) -> Result<Bytes> {
    s.auth(&v, &h).await?;
    let permit = s
        .downloads
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Busy)?;
    let data = s
        .run(move |db| {
            db.query_row(
                "SELECT body FROM objects WHERE vault=? AND hash=?",
                [v, hash],
                |r| r.get(0),
            )
            .optional()?
            .ok_or(Error::Missing)
        })
        .await?;
    Ok(Bytes::from_owner(Download(data, permit)))
}
fn modern(h: &HeaderMap) -> bool {
    h.get("x-vaultsync").is_some_and(|x| x == "2")
}
async fn submit_group(
    State(s): State<App>,
    Path(v): Path<String>,
    h: HeaderMap,
    body: Body,
) -> Result<Json<Vec<db::Event>>> {
    let d = s.auth(&v, &h).await?;
    let _slot = s
        .controls
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Busy)?;
    let body = limited(body, 131072).await?;
    let ops: Vec<db::Op> = serde_json::from_slice(&body).map_err(|_| Error::Invalid)?;
    if ops.len() < 2 || !modern(&h) {
        return Err(Error::Invalid);
    }
    let key = v.clone();
    let (events, new) = s.run(move |db| db::commit(db, &key, d, ops, true)).await?;
    if new {
        tracing::info!(vault=%v, group=%events[0].change.op, sequence=events[0].seq, size=events.len(), "committed group");
        let _ = s.events.send((v, events[0].device.clone()));
    }
    Ok(Json(events))
}
async fn submit(
    State(s): State<App>,
    Path(v): Path<String>,
    h: HeaderMap,
    body: Body,
) -> Result<Json<db::Event>> {
    let d = s.auth(&v, &h).await?;
    let _slot = s
        .controls
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Busy)?;
    let body = limited(body, 8192).await?;
    let op = serde_json::from_slice(&body).map_err(|_| Error::Invalid)?;
    let key = v.clone();
    let (mut events, new) = s
        .run(move |db| db::commit(db, &key, d, vec![op], modern(&h)))
        .await?;
    let e = events.remove(0);
    if new {
        tracing::info!(vault=%v,sequence=e.seq,"committed");
        let _ = s.events.send((v, e.device.clone()));
    }
    Ok(Json(e))
}
#[derive(Deserialize)]
struct Page {
    after: i64,
}
async fn log(
    State(s): State<App>,
    Path(v): Path<String>,
    h: HeaderMap,
    Query(q): Query<Page>,
) -> Result<Json<Vec<db::Event>>> {
    s.auth(&v, &h).await?;
    s.run(move |db| {
        db::legacy_guard(db, &v, modern(&h))?;
        Ok(Json(db::changes(db, &v, q.after)?))
    })
    .await
}
async fn ws(
    State(s): State<App>,
    Path(v): Path<String>,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    let slot = s
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Busy)?;
    Ok(upgrade
        .max_message_size(256)
        .max_frame_size(256)
        .on_upgrade(move |socket| async move {
            let _permit = slot;
            let mut stop = s.stop.clone();
            tokio::select! {_=stop.changed()=>{},_=notify(s,v,socket)=>{}}
        }))
}

// Browser WebSocket cannot set Authorization. Never put credentials in a URL.
async fn notify(s: App, v: String, mut socket: WebSocket) {
    let Ok(Some(Ok(Message::Text(token)))) =
        tokio::time::timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return;
    };
    let mut h = HeaderMap::new();
    let Ok(value) = format!("Bearer {token}").parse() else {
        return;
    };
    h.insert("authorization", value);
    let Ok(device) = s.auth(&v, &h).await else {
        return;
    };
    let mut rx = s.events.subscribe();
    loop {
        let send = socket.send(Message::Text("sync".into()));
        if !matches!(
            tokio::time::timeout(Duration::from_secs(10), send).await,
            Ok(Ok(()))
        ) {
            return;
        }
        // A lagged receiver also wakes the client. Only the durable log carries state.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            tokio::select! {
                msg = rx.recv() => match msg {
                    Ok((key,source)) if key != v || source==device => continue,
                    _ => break,
                },
                msg = socket.recv() => match msg {
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => return,
                },
                _ = tokio::time::sleep_until(deadline) => break,
            }
        }
    }
}
#[tokio::main]
async fn main() {
    tracing_subscriber::fmt().json().init();
    let admin = env::var("VAULTSYNC_ADMIN").expect("set VAULTSYNC_ADMIN");
    assert!(admin.len() >= 32, "admin secret too short");
    let db = db::open(&env::var("VAULTSYNC_DB").unwrap_or_else(|_| "vaultsync.sqlite".into()))
        .expect("database");
    let usage = db
        .query_row(
            "SELECT count(*), coalesce(sum(length(body)),0) FROM objects",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )
        .expect("storage usage");
    let (shutdown, stop) = tokio::sync::watch::channel(false);
    let state = App {
        stop: stop.clone(),
        uploads: Arc::new(Semaphore::new(4)),
        controls: Arc::new(Semaphore::new(12)),
        downloads: Arc::new(Semaphore::new(4)),
        jobs: Arc::new(Semaphore::new(32)),
        db: Arc::new(Mutex::new(db)),
        admin: digest(admin),
        events: broadcast::channel(256).0,
        slots: Arc::new(Semaphore::new(128)),
    };
    let business = Arc::new(Semaphore::new(24));
    let app = Router::new()
        .route("/v1/vaults", post(create))
        .route("/v1/{vault}/devices", post(register))
        .route(
            "/v1/{vault}/ops",
            post(submit).layer(DefaultBodyLimit::max(8192)),
        )
        .route(
            "/v2/{vault}/moves",
            post(submit_group).layer(DefaultBodyLimit::max(131072)),
        )
        .route("/v1/{vault}/changes", get(log))
        .route("/v1/{vault}/events", get(ws))
        .route(
            "/v1/{vault}/objects/{hash}",
            get(get_blob)
                .put(put_blob)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .layer(axum::middleware::from_fn(
            move |req: axum::extract::Request, next: axum::middleware::Next| {
                let slot = business.clone().try_acquire_owned();
                async move {
                    let Ok(_slot) = slot else {
                        return Error::Busy.into_response();
                    };
                    next.run(req).await
                }
            },
        ))
        .route(
            "/health",
            get(|| async { Json(json!({"ok":true,"protocol":1})) }),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(
        env::var("VAULTSYNC_ADDR").unwrap_or_else(|_| "127.0.0.1:8787".into()),
    )
    .await
    .unwrap();
    tracing::info!(address=%listener.local_addr().unwrap(),"listening");
    tracing::info!(objects = usage.0, bytes = usage.1, "object storage");
    if usage.1 >= 1024 * 1024 * 1024 {
        tracing::warn!("object storage exceeds 1 GiB; check free space and backups")
    }
    let connections = Arc::new(Semaphore::new(128));
    let mut tasks = tokio::task::JoinSet::new();
    let signal = async {
        #[cfg(unix)]
        {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("signal");
            tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
    };
    tokio::pin!(signal);
    loop {
        let stream = tokio::select! {
        _=&mut signal=>break,
        Some(_)=tasks.join_next(),if !tasks.is_empty()=>continue,
        result=listener.accept()=>match result{Ok((io,_))=>io,Err(_)=>{tokio::time::sleep(Duration::from_millis(50)).await;continue}}
        };
        let Ok(slot) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let router = app.clone();
        let mut done = stop.clone();
        tasks.spawn(async move {
            let _slot = slot;
            serve_http(stream, router, async move {
                tokio::select! {
                    _=done.changed()=>{},
                    _=tokio::time::sleep(Duration::from_secs(120))=>{}
                }
            })
            .await;
        });
    }
    drop(listener);
    let _ = shutdown.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(6), async {
        while tasks.join_next().await.is_some() {}
    })
    .await;
    tracing::info!("shutdown");
}

async fn serve_http(
    stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    router: Router,
    stop: impl std::future::Future<Output = ()>,
) {
    use hyper_util::{
        rt::{TokioIo, TokioTimer},
        service::TowerToHyperService,
    };

    let connection = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(5))
        .max_buf_size(32768)
        .serve_connection(TokioIo::new(stream), TowerToHyperService::new(router))
        .with_upgrades();
    tokio::pin!(connection);
    tokio::select! {
        _=&mut connection=>{},
        _=stop=>{
            connection.as_mut().graceful_shutdown();
            // Bound the lifetime of slow readers while allowing a full upload deadline.
            let _=tokio::time::timeout(Duration::from_secs(65),connection).await;
        }
    }
}

#[tokio::test]
async fn keep_alive_expiry_drains_active_response() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut client, server) = tokio::io::duplex(2048);
    let started = Arc::new(tokio::sync::Notify::new());
    let stop = started.clone();
    let app = Router::new().route(
        "/",
        post(move |body: Body| async move {
            started.notify_one();
            let data = axum::body::to_bytes(body, 16).await.unwrap();
            assert_eq!(data, "data");
            "drained"
        }),
    );
    let (expired, wait) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(serve_http(server, app, async move {
        stop.notified().await;
        expired.send(()).unwrap();
    }));
    tokio::time::timeout(Duration::from_secs(5), async {
        client
            .write_all(b"POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\n\r\nd")
            .await
            .unwrap();
        wait.await.unwrap();
        client.write_all(b"ata").await.unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200"));
        assert!(response.ends_with("drained"));
        task.await.unwrap();
    })
    .await
    .unwrap();
}

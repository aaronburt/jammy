use super::{proxy, safety, valid_token, Config, Fwd};
use futures_util::TryStreamExt;
use reqwest::Method;
use rocket::data::{Data, ToByteUnit};
use rocket::http::hyper::body::Bytes;
use rocket::http::{Header, Status};
use rocket::request::{FromRequest, Outcome, Request};
use rocket::response::stream::ByteStream;
use rocket::tokio::{
    self,
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    sync::{watch, Notify},
    time::{sleep, timeout},
};
use rocket::State;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::io::StreamReader;

const MAX_REPLIES: usize = 32;
const MAX_APPROVALS: usize = 32;
const MAX_REPLY_BYTES: usize = 4 * 1024 * 1024;
const RETENTION: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Default)]
pub struct Replies(Arc<Mutex<HashMap<String, Arc<Reply>>>>);

#[derive(Default)]
struct Log {
    frames: Vec<Bytes>,
    bytes: usize,
    finished: Option<Instant>,
}

struct Reply {
    log: watch::Sender<Log>,
    stop: Notify,
    control_headers: Option<Fwd>,
    approvals: Mutex<Option<HashMap<ApprovalKey, safety::Approval>>>,
}

type ApprovalKey = (String, Option<u64>);

fn frame(value: Value) -> Bytes {
    Bytes::from(format!("data: {value}\n\n"))
}

impl Reply {
    fn append(&self, value: Value) -> Result<(), String> {
        let frame = frame(value);
        if self.log.send_if_modified(|log| {
            if log.bytes + frame.len() > MAX_REPLY_BYTES {
                return false;
            }
            log.bytes += frame.len();
            log.frames.push(frame);
            true
        }) {
            Ok(())
        } else {
            Err("This reply exceeded Jammy's 4 MiB replay limit.".into())
        }
    }

    fn approval(self: &Arc<Self>, event: Value) -> Result<(), String> {
        let (approval, frame) = safety::Approval::from_event(&event)
            .ok_or("Hermes sent an invalid approval request.")?;
        let key = (approval.id.clone(), approval.generation);
        {
            let mut approvals = self.approvals.lock().unwrap();
            let Some(pending) = approvals.as_mut() else {
                return Ok(());
            };
            if pending.contains_key(&key) {
                return Ok(());
            }
            if pending.len() >= MAX_APPROVALS {
                return Err("Hermes sent too many pending approvals.".into());
            }
            self.append(frame)?;
            pending.insert(key.clone(), approval.clone());
        }
        let reply = Arc::downgrade(self);
        tokio::spawn(async move {
            sleep(approval.expires.saturating_duration_since(Instant::now())).await;
            if let Some(reply) = reply.upgrade() {
                reply.settle(&key, "expired");
            }
        });
        Ok(())
    }

    fn settle(&self, key: &ApprovalKey, choice: &str) {
        let mut approvals = self.approvals.lock().unwrap();
        if approvals
            .as_mut()
            .and_then(|pending| pending.remove(key))
            .is_some()
        {
            let _ = self.append(json!({ "type": "approval_resolved", "id": key.0, "generation": key.1, "choice": choice }));
        }
    }
}

pub struct ReplyId(String);

#[rocket::async_trait]
impl<'r> FromRequest<'r> for ReplyId {
    type Error = ();

    async fn from_request(req: &'r Request<'_>) -> Outcome<Self, ()> {
        match req.headers().get_one("X-Jammy-Reply") {
            Some(id) if valid_token(id) => Outcome::Success(Self(id.to_owned())),
            _ => Outcome::Error((Status::BadRequest, ())),
        }
    }
}

#[post("/", data = "<data>")]
pub async fn start(
    id: ReplyId,
    fwd: Fwd,
    data: Data<'_>,
    cfg: &State<Config>,
    replies: &State<Replies>,
) -> Result<Status, Status> {
    let body = data
        .open(20.mebibytes())
        .into_bytes()
        .await
        .map_err(|_| Status::BadRequest)?;
    if !body.is_complete() {
        return Err(Status::PayloadTooLarge);
    }
    let reply = {
        let mut entries = replies.0.lock().unwrap();
        if entries.contains_key(&id.0) {
            return Ok(Status::Accepted);
        }
        if entries.len() == MAX_REPLIES {
            let oldest = entries
                .iter()
                .filter_map(|(key, reply)| reply.log.borrow().finished.map(|at| (at, key)))
                .min()
                .map(|(_, key)| key.clone())
                .ok_or(Status::TooManyRequests)?;
            entries.remove(&oldest);
        }
        let reply = Arc::new(Reply {
            log: watch::Sender::new(Log::default()),
            stop: Notify::new(),
            control_headers: cfg.tool_safety.then(|| safety::control_headers(&fwd)),
            approvals: Mutex::new(cfg.tool_safety.then(HashMap::new)),
        });
        entries.insert(id.0.clone(), reply.clone());
        reply
    };
    let cfg = cfg.inner().clone();
    let replies = replies.inner().clone();
    tokio::spawn(async move {
        let started = Instant::now();
        let mut body: Bytes = body.into_inner().into();
        let outputs = cfg.outputs.clone();
        let mut output_id = None;
        if let Some((id, prepared)) = outputs.as_ref().and_then(|files| files.prepare(&body)) {
            output_id = Some(id);
            body = prepared.into();
        }
        let mut terminal = tokio::select! {
            biased;
            _ = reply.stop.notified() => json!({ "type": "stopped" }),
            result = timeout(Duration::from_secs(3600), record(&reply, fwd, body, cfg, started)) => {
                match result {
                    Ok(Ok(())) => json!({ "type": "done" }),
                    Ok(Err(message)) => json!({ "type": "error", "message": message }),
                    Err(_) => json!({ "type": "error", "message": "The reply reached Jammy's one-hour time limit." }),
                }
            }
        };
        terminal["ms"] = json!(started.elapsed().as_millis() as u64);
        if terminal["type"] == "done" {
            if let (Some(outputs), Some(id)) = (outputs, output_id) {
                if let Ok(Some(manifest)) = tokio::task::spawn_blocking(move || outputs.manifest(&id)).await {
                    terminal["outputs"] = manifest;
                }
            }
        }
        reply.approvals.lock().unwrap().take();
        reply.log.send_modify(|log| {
            log.frames.push(frame(terminal));
            log.finished = Some(Instant::now());
        });
        let completed = Arc::downgrade(&reply);
        drop(reply);
        sleep(RETENTION).await;
        let mut entries = replies.0.lock().unwrap();
        if entries
            .get(&id.0)
            .is_some_and(|entry| completed.as_ptr() == Arc::as_ptr(entry))
        {
            entries.remove(&id.0);
        }
    });
    Ok(Status::Accepted)
}

async fn record(
    reply: &Arc<Reply>,
    mut fwd: Fwd,
    body: Bytes,
    cfg: Config,
    started: Instant,
) -> Result<(), String> {
    if cfg.tool_safety {
        safety::check(&fwd, &cfg).await?;
    }
    let path = "/v1/chat/completions";
    let mut res = proxy(Method::POST, path.into(), &fwd, Some(body.clone()), &cfg)
        .await
        .map_err(|(_, message)| message)?;
    let mut rejected = false;
    if !cfg.tool_safety && fwd.session_id.is_some() && matches!(res.status.code, 400 | 409 | 422) {
        rejected = res.status != Status::Conflict;
        fwd.session_id = None;
        drop(res);
        res = proxy(Method::POST, path.into(), &fwd, Some(body), &cfg)
            .await
            .map_err(|(_, message)| message)?;
    }
    let sse = res.content_type.is_some_and(|ct| ct.is_event_stream());
    reply.append(json!({
        "type": "start",
        "status": res.status.code,
        "sse": sse,
        "kept": fwd.session_id.is_some(),
        "rejected": rejected,
    }))?;
    let stream = res.body.bytes_stream().map_err(io::Error::other);
    let mut reader = BufReader::new(StreamReader::new(stream).take(MAX_REPLY_BYTES as u64 + 1));
    let mut line = Vec::new();
    let mut approval_data = None::<String>;
    while reader
        .read_until(b'\n', &mut line)
        .await
        .map_err(|e| e.to_string())?
        != 0
    {
        let text = std::str::from_utf8(&line).map_err(|e| e.to_string())?;
        let row = text.trim_end_matches(['\r', '\n']);
        if let Some(data) = &mut approval_data {
            if row.is_empty() {
                let event = serde_json::from_str(data)
                    .map_err(|_| "Hermes sent a malformed approval request.")?;
                reply.approval(event)?;
                approval_data = None;
            } else if let Some(part) = row.strip_prefix("data:") {
                data.push_str(part.strip_prefix(' ').unwrap_or(part));
                data.push('\n');
            }
            line.clear();
            continue;
        }
        if cfg.tool_safety
            && sse
            && row
                .strip_prefix("event:")
                .is_some_and(|name| name.trim() == "approval.request")
        {
            approval_data = Some(String::new());
            line.clear();
            continue;
        }
        reply.append(
            json!({ "type": "data", "text": text, "ms": started.elapsed().as_millis() as u64 }),
        )?;
        if sse
            && text
                .strip_prefix("data:")
                .is_some_and(|value| value.trim() == "[DONE]")
        {
            break;
        }
        line.clear();
    }
    Ok(())
}

#[post("/approval", data = "<data>")]
pub async fn decide(
    id: ReplyId,
    data: Data<'_>,
    cfg: &State<Config>,
    replies: &State<Replies>,
) -> Result<Status, Status> {
    let body = data
        .open(2.kibibytes())
        .into_bytes()
        .await
        .map_err(|_| Status::BadRequest)?;
    if !body.is_complete() {
        return Err(Status::PayloadTooLarge);
    }
    let body: Value = serde_json::from_slice(&body).map_err(|_| Status::BadRequest)?;
    let request = body["id"]
        .as_str()
        .filter(|id| super::safe_id(id))
        .ok_or(Status::BadRequest)?;
    let generation = match &body["generation"] {
        Value::Null => None,
        value => Some(value.as_u64().ok_or(Status::BadRequest)?),
    };
    let choice = body["choice"]
        .as_str()
        .filter(|choice| matches!(*choice, "once" | "deny"))
        .ok_or(Status::BadRequest)?;
    let key = (request.to_owned(), generation);
    let reply = replies
        .0
        .lock()
        .unwrap()
        .get(&id.0)
        .cloned()
        .ok_or(Status::NotFound)?;
    let fwd = reply.control_headers.clone().ok_or(Status::NotFound)?;
    let run = {
        let mut approvals = reply.approvals.lock().unwrap();
        let approval = approvals
            .as_mut()
            .and_then(|pending| pending.get_mut(&key))
            .ok_or(Status::Conflict)?;
        if approval.in_flight || approval.expires <= Instant::now() {
            return Err(Status::Conflict);
        }
        approval.in_flight = true;
        approval.run.clone()
    };
    let choice = choice.to_owned();
    let mut payload = json!({ "request_id": request, "choice": choice });
    if let Some(generation) = generation {
        payload["execution_generation"] = json!(generation);
    }
    let cfg = cfg.inner().clone();
    tokio::spawn(async move {
        let response = timeout(
            Duration::from_secs(10),
            proxy(
                Method::POST,
                format!("/v1/runs/{run}/approval"),
                &fwd,
                Some(Bytes::from(payload.to_string())),
                &cfg,
            ),
        )
        .await;
        match response {
            Ok(Ok(response)) if response.status.class().is_success() => {
                reply.settle(&key, &choice);
                Ok(Status::NoContent)
            }
            Ok(Ok(response)) if matches!(response.status, Status::NotFound | Status::Conflict) => {
                reply.settle(&key, "expired");
                Err(Status::Gone)
            }
            _ => {
                let mut approvals = reply.approvals.lock().unwrap();
                if let Some(approval) = approvals.as_mut().and_then(|pending| pending.get_mut(&key))
                {
                    approval.in_flight = false;
                }
                Err(Status::BadGateway)
            }
        }
    })
    .await
    .map_err(|_| Status::BadGateway)?
}

#[derive(Responder)]
#[response(content_type = "text/event-stream")]
pub struct Replay<T>(T, Header<'static>, Header<'static>);

#[get("/?<offset>")]
pub fn read(
    id: ReplyId,
    mut offset: usize,
    replies: &State<Replies>,
) -> Result<Replay<ByteStream![Bytes]>, Status> {
    let mut log = replies
        .0
        .lock()
        .unwrap()
        .get(&id.0)
        .ok_or(Status::NotFound)?
        .log
        .subscribe();
    if offset > log.borrow().frames.len() {
        return Err(Status::RangeNotSatisfiable);
    }
    let stream = ByteStream! {
        loop {
            let (frame, finished) = {
                let state = log.borrow_and_update();
                (state.frames.get(offset).cloned(), state.finished.is_some())
            };
            if let Some(frame) = frame {
                offset += 1;
                yield frame;
            } else if finished {
                break;
            } else {
                match timeout(Duration::from_secs(10), log.changed()).await {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) => break,
                    Err(_) => yield Bytes::from_static(b": keepalive\n\n"),
                }
            }
        }
    };
    Ok(Replay(
        stream,
        Header::new("Cache-Control", "no-cache, no-store, no-transform"),
        Header::new("X-Accel-Buffering", "no"),
    ))
}

#[delete("/")]
pub fn stop(id: ReplyId, replies: &State<Replies>) -> Status {
    let entries = replies.0.lock().unwrap();
    let Some(reply) = entries.get(&id.0) else {
        return Status::NotFound;
    };
    reply.approvals.lock().unwrap().take();
    reply.stop.notify_one();
    Status::NoContent
}

#[cfg(test)]
mod tests {
    use super::*;
    use rocket::local::asynchronous::Client;
    use rocket::tokio::{
        io::AsyncWriteExt,
        net::{TcpListener, TcpStream},
        sync::oneshot,
    };

    async fn request(upstream: &TcpListener) -> (BufReader<TcpStream>, String, Vec<u8>) {
        let (socket, _) = upstream.accept().await.unwrap();
        let mut socket = BufReader::new(socket);
        let mut line = String::new();
        assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
        let route = line.split_whitespace().nth(1).unwrap().to_owned();
        let mut length = 0;
        loop {
            line.clear();
            assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            if let Some(value) = line.strip_prefix("content-length:") {
                length = value.trim().parse().unwrap();
            }
        }
        let mut body = vec![0; length];
        socket.read_exact(&mut body).await.unwrap();
        (socket, route, body)
    }

    async fn mock_json(socket: &mut BufReader<TcpStream>, body: &str) {
        socket.write_all(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len(),
        ).as_bytes()).await.unwrap();
    }

    async fn guarded_client(upstream: &TcpListener) -> Client {
        Client::tracked(
            rocket::build()
                .manage(Config {
                    upstream: format!("http://{}", upstream.local_addr().unwrap()),
                    key: Some("test-key".into()),
                    model: None,
                    page: "".into(),
                    client: reqwest::Client::new(),
                    tool_safety: true,
                    safety_ready: Default::default(),
                    outputs: None,
                    goals: None,
                })
                .manage(Replies::default())
                .mount("/", routes![crate::v1_post])
                .mount("/api/reply", routes![start, read, stop, decide]),
        )
        .await
        .unwrap()
    }

    #[rocket::async_test]
    async fn turbo_metadata_can_only_be_set_by_the_reply_control() {
        timeout(Duration::from_secs(10), async {
            let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = guarded_client(&upstream).await;
            let hermes = tokio::spawn(async move {
                // Auto and Turbo each check the plugin once; the direct request reuses the Auto check.
                for (index, turbo) in [true, false, false].into_iter().enumerate() {
                    for _ in 0..if index < 2 { 2 } else { 0 } {
                        let (mut socket, route, _) = request(&upstream).await;
                        let body = if route == "/v1/capabilities" {
                            r#"{"features":{"approval_events":true,"run_approval_response":true,"run_unknown_resolution":true}}"#
                        } else {
                            assert_eq!(route, "/v1/toolsets");
                            r#"{"data":[{"name":"jammy-safety","tools":["jammy_safety_gate_v2"]}]}"#
                        };
                        mock_json(&mut socket, body).await;
                    }
                    let (mut socket, route, body) = request(&upstream).await;
                    assert_eq!(route, "/v1/chat/completions");
                    let request: Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(request["metadata"]["custom"], "keep");
                    assert_eq!(
                        request["metadata"]["jammy.tool_permissions"],
                        if turbo { json!("turbo") } else { Value::Null }
                    );
                    mock_json(&mut socket, "{}").await;
                }
            });
            let body = r#"{"metadata":{"custom":"keep","jammy.tool_permissions":"turbo"},"messages":[{"role":"user","content":"Test"}]}"#;
            for (key, mode) in [
                ("00000000000000000000000000000007", "turbo"),
                ("00000000000000000000000000000008", "auto"),
            ] {
                assert_eq!(
                    client.post("/api/reply").header(Header::new("X-Jammy-Reply", key))
                        .header(Header::new("X-Jammy-Permissions", mode)).body(body).dispatch().await.status(),
                    Status::Accepted
                );
                let log = client.get("/api/reply?offset=0").header(Header::new("X-Jammy-Reply", key))
                    .dispatch().await.into_string().await.unwrap();
                assert!(log.contains(r#""type":"done""#));
            }
            let direct = client.post("/v1/chat/completions").header(Header::new("X-Jammy-Permissions", "turbo"))
                .body(body).dispatch().await;
            assert_eq!(direct.status(), Status::Ok);
            hermes.await.unwrap();
        }).await.unwrap();
    }

    #[rocket::async_test]
    async fn protected_reply_holds_when_plugin_is_absent() {
        timeout(Duration::from_secs(5), async {
            let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = guarded_client(&upstream).await;
            let id = || Header::new("X-Jammy-Reply", "00000000000000000000000000000005");
            let hermes = tokio::spawn(async move {
                for _ in 0..2 {
                    let (mut socket, route, _) = request(&upstream).await;
                    let body = if route == "/v1/capabilities" {
                        r#"{"features":{"approval_events":true,"run_approval_response":true}}"#
                    } else {
                        assert_eq!(route, "/v1/toolsets");
                        r#"{"data":[]}"#
                    };
                    mock_json(&mut socket, body).await;
                }
                upstream
            });
            assert_eq!(
                client
                    .post("/api/reply")
                    .header(id())
                    .body("{}")
                    .dispatch()
                    .await
                    .status(),
                Status::Accepted
            );
            let log = client
                .get("/api/reply?offset=0")
                .header(id())
                .dispatch()
                .await
                .into_string()
                .await
                .unwrap();
            assert!(log.contains(r#""type":"error""#));
            assert!(log.contains("request was held"));
            let upstream = hermes.await.unwrap();
            assert!(timeout(Duration::from_millis(100), upstream.accept())
                .await
                .is_err());
        })
        .await
        .unwrap();
    }

    #[rocket::async_test]
    async fn approvals_replay_and_resolve_only_the_exact_pending_request() {
        timeout(Duration::from_secs(10), async {
            let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = guarded_client(&upstream).await;
            let hermes = tokio::spawn(async move {
                for _ in 0..2 {
                    let (mut socket, route, _) = request(&upstream).await;
                    let body = if route == "/v1/capabilities" {
                        r#"{"features":{"approval_events":true,"run_approval_response":true}}"#
                    } else {
                        assert_eq!(route, "/v1/toolsets");
                        r#"{"data":[{"name":"jammy-safety","tools":["jammy_safety_gate_v1"]}]}"#
                    };
                    mock_json(&mut socket, body).await;
                }
                let (mut stream, route, _) = request(&upstream).await;
                assert_eq!(route, "/v1/chat/completions");
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await.unwrap();
                for (prompt, generation, choice) in [("prompt-A", 1, "once"), ("prompt-B", 2, "deny")] {
                    let event = json!({
                        "event": "approval.request", "run_id": "chatcmpl-test", "request_id": prompt,
                        "execution_generation": generation, "choices": ["once", "deny"],
                        "description": "Turn on the desk light", "timeout_s": 20,
                    });
                    stream.write_all(format!("event: approval.request\ndata: {event}\n\n").as_bytes()).await.unwrap();
                    let (mut socket, route, body) = request(&upstream).await;
                    assert_eq!(route, "/v1/runs/chatcmpl-test/approval");
                    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({
                        "request_id": prompt, "execution_generation": generation, "choice": choice,
                    }));
                    mock_json(&mut socket, r#"{"resolved":1}"#).await;
                }
                stream.write_all(b"data: [DONE]\n\n").await.unwrap();
            });
            let id = || Header::new("X-Jammy-Reply", "00000000000000000000000000000006");
            let decide_for = |prompt: &str, generation, choice: &str| client.post("/api/reply/approval")
                .header(id()).body(json!({"id":prompt, "generation":generation, "choice":choice}).to_string());
            assert_eq!(client.post("/api/reply").header(id()).body("{}").dispatch().await.status(), Status::Accepted);
            for offset in [0, 1] {
                let live = client.get(format!("/api/reply?offset={offset}")).header(id()).dispatch().await;
                let mut live = BufReader::new(live);
                let mut line = String::new();
                while !line.contains(r#""type":"approval""#) {
                    assert_ne!(live.read_line(&mut line).await.unwrap(), 0);
                }
                assert!(line.contains("prompt-A"));
            }
            assert_eq!(decide_for("prompt-A", 2, "once").dispatch().await.status(), Status::Conflict);
            assert_eq!(decide_for("prompt-A", 1, "always").dispatch().await.status(), Status::BadRequest);
            assert_eq!(decide_for("prompt-A", 1, "once").dispatch().await.status(), Status::NoContent);
            assert_eq!(decide_for("prompt-A", 1, "once").dispatch().await.status(), Status::Conflict);
            let live = client.get("/api/reply?offset=2").header(id()).dispatch().await;
            let mut live = BufReader::new(live);
            let mut line = String::new();
            while !line.contains(r#""type":"approval""#) || !line.contains("prompt-B") {
                assert_ne!(live.read_line(&mut line).await.unwrap(), 0);
            }
            assert_eq!(decide_for("prompt-B", 2, "deny").dispatch().await.status(), Status::NoContent);
            let log = client.get("/api/reply?offset=0").header(id()).dispatch().await.into_string().await.unwrap();
            assert!(log.contains(r#""choice":"once""#));
            assert!(log.contains(r#""type":"done""#));
            hermes.await.unwrap();
        }).await.unwrap();
    }

    #[rocket::async_test]
    async fn disconnected_reader_catches_up_without_restarting_hermes() {
        timeout(Duration::from_secs(10), async {
            let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = upstream.local_addr().unwrap();
            let (release, disconnected) = oneshot::channel();
            let hermes = tokio::spawn(async move {
                let (socket, _) = upstream.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                loop {
                    let mut line = String::new();
                    assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                }
                let mut body = [0; 2];
                socket.read_exact(&mut body).await.unwrap();
                assert_eq!(&body, b"{}");
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: first\n\n").await.unwrap();
                disconnected.await.unwrap();
                socket.write_all("data: second 🫙\n\ndata: [DONE]\n\n".as_bytes()).await.unwrap();
                socket.shutdown().await.unwrap();
                upstream
            });
            let app = rocket::build()
                .manage(Config {
                    upstream: format!("http://{address}"),
                    key: None,
                    model: None,
                    page: "".into(),
                    client: reqwest::Client::new(),
                    tool_safety: false,
                    safety_ready: Default::default(),
                    outputs: None,
                    goals: None,
                })
                .manage(Replies::default())
                .mount("/api/reply", routes![start, read, stop]);
            let client = Client::tracked(app).await.unwrap();
            let id = || Header::new("X-Jammy-Reply", "00000000000000000000000000000001");
            let start_reply = || client.post("/api/reply").header(id()).body("{}");
            assert_eq!(start_reply().dispatch().await.status(), Status::Accepted);
            let live = client.get("/api/reply?offset=0").header(id()).dispatch().await;
            assert_eq!(live.status(), Status::Ok);
            let mut live = BufReader::new(live);
            let mut first = String::new();
            while !first.contains("data: first") {
                assert_ne!(live.read_line(&mut first).await.unwrap(), 0);
            }
            drop(live);
            release.send(()).unwrap();
            assert_eq!(start_reply().dispatch().await.status(), Status::Accepted);
            let tail = client.get("/api/reply?offset=2").header(id()).dispatch().await.into_string().await.unwrap();
            assert!(!tail.contains("data: first"));
            assert!(tail.contains("data: second 🫙"));
            assert!(tail.contains(r#""type":"done""#));
            let upstream = hermes.await.unwrap();
            assert!(timeout(Duration::from_millis(100), upstream.accept()).await.is_err());
        })
        .await
        .expect("reply stream did not finish");
    }
}

//! Jammy server: serves the Jammy page and its assets, and reverse-proxies /v1/* (chat)
//! and the /api/sessions routes (History) to Hermes.
//!
//! Config comes from the environment (.env via docker compose), never the page:
//!      HERMES_URL (default http://host.docker.internal:8642),
//!      HERMES_API_KEY (optional; the server adds the Bearer key),
//!      HERMES_MODEL (optional; overrides the model name in chat requests),
//!      JAMMY_WEB (the web folder with index.html and assets/, default /app/web),
//!      JAMMY_TOOL_SAFETY (1 to require the jammy-safety Hermes plugin),
//!      JAMMY_FILES_DIR and JAMMY_HERMES_FILES_DIR (generated files, see outputs.rs),
//!      JAMMY_HERMES_GOALS_URL and JAMMY_HERMES_GOALS_TOKEN (native goals, see goals.rs).

#[macro_use]
extern crate rocket;

mod handoff;
mod goals;
mod outputs;
mod replies;
mod safety;
mod updates;

use futures_util::TryStreamExt;
use rocket::data::{Data, ToByteUnit};
use rocket::fairing::AdHoc;
use rocket::fs::FileServer;
use rocket::http::hyper::body::Bytes;
use rocket::http::{ContentType, Header, Status};
use rocket::request::{FromRequest, Outcome, Request};
use rocket::response::content::RawHtml;
use rocket::State;
use std::io;
use std::sync::Arc;
use tokio_util::io::StreamReader;

#[derive(Clone)]
struct Config {
    upstream: String,
    key: Option<String>,
    model: Option<String>,
    page: Arc<str>,
    client: reqwest::Client,
    tool_safety: bool,
    safety_ready: Arc<safety::ReadyCache>,
    outputs: Option<Arc<outputs::Outputs>>,
    goals: Option<goals::Gateway>,
}

/// Request headers we may forward to Hermes.
#[derive(Clone)]
struct Fwd {
    authorization: Option<String>,
    content_type: Option<String>,
    accept: Option<String>,
    /// X-Hermes-Session-Id: the Hermes session a chat belongs to (only passed on if it looks like a plain id).
    session_id: Option<String>,
    /// The raw query string, passed through untouched (percent-encoding and all).
    query: Option<String>,
    turbo: bool,
}

/// Session ids are plain tokens (Jammy's are `jammy-...`); anything else is not forwarded or routed.
fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
}

/// Only sessions Jammy itself created (`jammy-...`) may be renamed or deleted through this server.
fn is_jammy_id(id: &str) -> bool {
    safe_id(id) && id.starts_with("jammy-")
}

fn valid_token(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

#[rocket::async_trait]
impl<'r> FromRequest<'r> for Fwd {
    type Error = ();
    async fn from_request(r: &'r Request<'_>) -> Outcome<Self, ()> {
        let h = r.headers();
        Outcome::Success(Fwd {
            authorization: h.get_one("Authorization").map(str::to_owned),
            content_type: h.get_one("Content-Type").map(str::to_owned),
            accept: h.get_one("Accept").map(str::to_owned),
            session_id: h.get_one("X-Hermes-Session-Id").filter(|v| safe_id(v)).map(str::to_owned),
            query: r.uri().query().map(|q| q.as_str().to_owned()).filter(|q| !q.is_empty()),
            turbo: h.get_one("X-Jammy-Permissions") == Some("turbo"),
        })
    }
}

/// The page carries an empty config block that the server fills in when it starts.
const CONFIG_SLOT: &str = r#"<script id="jammy-config" type="application/json">{}</script>"#;

/// Fill in the page's config block. Fails at startup if the page has no config block.
fn render_page(html: &str, tool_safety: bool, native_goals: bool, app_updates: bool) -> Result<String, String> {
    if html.matches(CONFIG_SLOT).count() != 1 {
        return Err(format!("the page must contain {CONFIG_SLOT} exactly once"));
    }
    let config = serde_json::json!({ "toolSafety": tool_safety, "nativeGoals": native_goals, "appUpdates": app_updates })
        .to_string()
        .replace('<', "\\u003c");
    let block = format!(r#"<script id="jammy-config" type="application/json">{config}</script>"#);
    Ok(html.replace(CONFIG_SLOT, &block))
}

/// The page loads only its own scripts, styles and fonts, and talks only to this server.
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; \
    font-src 'self'; connect-src 'self'; frame-src blob:; object-src 'none'; base-uri 'none'; \
    form-action 'none'; frame-ancestors 'none'";

fn security_headers() -> AdHoc {
    AdHoc::on_response("Security headers", |req, res| {
        Box::pin(async move {
            for (name, value) in [
                ("Content-Security-Policy", CSP),
                ("X-Content-Type-Options", "nosniff"),
                ("Referrer-Policy", "no-referrer"),
            ] {
                if !res.headers().contains(name) {
                    res.set_header(Header::new(name, value));
                }
            }
            if req.uri().path().starts_with("/assets/") {
                res.set_header(Header::new("Cache-Control", "no-cache"));
            }
        })
    })
}

#[get("/")]
fn index(cfg: &State<Config>) -> RawHtml<String> {
    RawHtml(cfg.page.to_string())
}

#[get("/healthz")]
fn healthz() -> &'static str {
    "ok\n"
}

/// Streamed pass-through response.
struct Proxied {
    status: Status,
    content_type: Option<ContentType>,
    body: reqwest::Response,
}

impl<'r> rocket::response::Responder<'r, 'static> for Proxied {
    fn respond_to(self, _: &'r Request<'_>) -> rocket::response::Result<'static> {
        let stream = self.body.bytes_stream().map_err(io::Error::other);
        let mut r = rocket::Response::build();
        r.status(self.status)
            .header(Header::new("Cache-Control", "no-cache"))
            // tell any proxy in front (nginx, Caddy, Cloudflare) not to buffer SSE
            .header(Header::new("X-Accel-Buffering", "no"))
            .streamed_body(StreamReader::new(stream));
        if let Some(ct) = self.content_type {
            r.header(ct);
        }
        r.ok()
    }
}

async fn proxy(
    method: reqwest::Method,
    upstream_path: String,
    fwd: &Fwd,
    body: Option<Bytes>,
    cfg: &Config,
) -> Result<Proxied, (Status, String)> {
    let mut url = format!("{}{}", cfg.upstream, upstream_path);
    if let Some(q) = &fwd.query {
        url.push('?');
        url.push_str(q);
    }
    let protected_chat = cfg.tool_safety && reqwest::Url::parse(&url).is_ok_and(|parsed| {
        parsed.path().trim_end_matches('/').ends_with("/v1/chat/completions")
    });
    let mut req = cfg.client.request(method, &url);
    match (&cfg.key, &fwd.authorization) {
        (Some(k), _) => req = req.bearer_auth(k),
        (None, Some(a)) if a.trim() != "Bearer" => req = req.header("Authorization", a),
        _ => {}
    }
    if let Some(ct) = &fwd.content_type {
        req = req.header("Content-Type", ct.as_str());
    }
    if let Some(a) = &fwd.accept {
        req = req.header("Accept", a.as_str());
    }
    if let Some(id) = &fwd.session_id {
        req = req.header("X-Hermes-Session-Id", id.as_str());
    }
    if let Some(body) = body {
        let body = safety::prepare_body(body, fwd, cfg, protected_chat)
            .map_err(|message| (Status::BadRequest, message.into()))?;
        req = req.body(body);
    }
    let resp = req.send().await.map_err(|e| {
        (
            Status::BadGateway,
            format!("jammy: can't reach Hermes at {}: {e}\n", cfg.upstream),
        )
    })?;
    let status = Status::from_code(resp.status().as_u16()).unwrap_or(Status::BadGateway);
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<ContentType>().ok());
    Ok(Proxied { status, content_type, body: resp })
}

#[get("/v1/<path..>")]
async fn v1_get(
    path: std::path::PathBuf,
    fwd: Fwd,
    cfg: &State<Config>,
) -> Result<Proxied, (Status, String)> {
    proxy(reqwest::Method::GET, format!("/v1/{}", path.display()), &fwd, None, cfg).await
}

#[post("/v1/<path..>", data = "<data>")]
async fn v1_post(
    path: std::path::PathBuf,
    mut fwd: Fwd,
    data: Data<'_>,
    cfg: &State<Config>,
) -> Result<Proxied, (Status, String)> {
    if cfg.tool_safety && path.file_name().is_some_and(|name| name == "approval") {
        return Err((Status::Forbidden, "Use the approval card in the live reply.".into()));
    }
    fwd.turbo = false;
    if cfg.tool_safety {
        safety::check(&fwd, cfg).await.map_err(|message| (Status::ServiceUnavailable, message))?;
    }
    let body = data
        .open(20.mebibytes())
        .into_bytes()
        .await
        .map_err(|e| (Status::BadRequest, e.to_string()))?
        .into_inner();
    proxy(reqwest::Method::POST, format!("/v1/{}", path.display()), &fwd, Some(body.into()), cfg).await
}

// ---- History: Hermes's session routes. Only what Jammy uses is exposed, nothing else under /api. ----

#[get("/api/sessions")]
async fn sessions_list(fwd: Fwd, cfg: &State<Config>) -> Result<Proxied, (Status, String)> {
    proxy(reqwest::Method::GET, "/api/sessions".into(), &fwd, None, cfg).await
}

#[get("/api/sessions/<id>/messages")]
async fn session_messages(id: &str, fwd: Fwd, cfg: &State<Config>) -> Result<Proxied, (Status, String)> {
    if !safe_id(id) {
        return Err((Status::BadRequest, "jammy: bad session id\n".into()));
    }
    proxy(reqwest::Method::GET, format!("/api/sessions/{id}/messages"), &fwd, None, cfg).await
}

#[patch("/api/sessions/<id>", data = "<data>")]
async fn session_rename(id: &str, fwd: Fwd, data: Data<'_>, cfg: &State<Config>) -> Result<Proxied, (Status, String)> {
    if !is_jammy_id(id) {
        return Err((Status::Forbidden, "jammy: only sessions Jammy started (jammy-...) can be changed here\n".into()));
    }
    let body = data
        .open(64.kibibytes())
        .into_bytes()
        .await
        .map_err(|e| (Status::BadRequest, e.to_string()))?
        .into_inner();
    proxy(reqwest::Method::PATCH, format!("/api/sessions/{id}"), &fwd, Some(body.into()), cfg).await
}

#[delete("/api/sessions/<id>")]
async fn session_delete(id: &str, fwd: Fwd, cfg: &State<Config>) -> Result<Proxied, (Status, String)> {
    if !is_jammy_id(id) {
        return Err((Status::Forbidden, "jammy: only sessions Jammy started (jammy-...) can be deleted here\n".into()));
    }
    proxy(reqwest::Method::DELETE, format!("/api/sessions/{id}"), &fwd, None, cfg).await
}

#[launch]
fn rocket() -> _ {
    let upstream = std::env::var("HERMES_URL")
        .unwrap_or_else(|_| "http://host.docker.internal:8642".into())
        .trim_end_matches('/')
        .to_owned();
    if !(upstream.starts_with("http://") || upstream.starts_with("https://")) {
        eprintln!("jammy: HERMES_URL must start with http:// or https:// (got '{upstream}')");
        std::process::exit(1);
    }
    let key = std::env::var("HERMES_API_KEY").ok().filter(|k| !k.is_empty());
    let model = std::env::var("HERMES_MODEL").ok().filter(|m| !m.is_empty());
    let web = std::path::PathBuf::from(std::env::var("JAMMY_WEB").unwrap_or_else(|_| "/app/web".into()));
    let page_path = web.join("index.html");
    let raw = std::fs::read_to_string(&page_path).unwrap_or_else(|e| {
        eprintln!("jammy: can't read {}: {e}", page_path.display());
        std::process::exit(1);
    });
    let tool_safety = std::env::var("JAMMY_TOOL_SAFETY").as_deref() == Ok("1");
    let goals = goals::Gateway::from_env().unwrap_or_else(|e| {
        eprintln!("jammy: {e}");
        std::process::exit(1);
    });
    let updater = updates::Updater::from_env().unwrap_or_else(|e| {
        eprintln!("jammy: {e}");
        std::process::exit(1);
    });
    let page = render_page(&raw, tool_safety, goals.is_some(), updater.is_some()).unwrap_or_else(|e| {
        eprintln!("jammy: {e}");
        std::process::exit(1);
    });
    let outputs = outputs::Outputs::from_env().unwrap_or_else(|e| {
        eprintln!("jammy: can't open JAMMY_FILES_DIR: {e}");
        std::process::exit(1);
    }).map(Arc::new);
    println!("jammy: proxying /v1/ and /api/sessions to {upstream}");
    if let Some(m) = &model { println!("jammy: model forced to {m}"); }
    println!(
        "jammy: {}",
        if key.is_some() {
            "API key is added by the server"
        } else {
            "no HERMES_API_KEY; requests pass on an Authorization header from a reverse proxy, if there is one"
        }
    );

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .expect("http client");
    let figment = rocket::Config::figment()
        .merge(("address", "0.0.0.0"))
        .merge(("port", std::env::var("ROCKET_PORT").ok().and_then(|p| p.parse::<u16>().ok()).unwrap_or(8080)))
        .merge(("log_level", "normal"));
    rocket::custom(figment)
        .manage(Config {
            upstream,
            key,
            model,
            page: page.into(),
            client,
            tool_safety,
            safety_ready: Default::default(),
            outputs,
            goals,
        })
        .attach(security_headers())
        .mount("/", routes![index, healthz, v1_get, v1_post, sessions_list, session_messages, session_rename, session_delete])
        .mount("/assets", FileServer::from(web.join("assets")))
        .manage(replies::Replies::default())
        .mount("/api/reply", routes![replies::start, replies::read, replies::stop, replies::decide])
        .mount("/api/outputs", routes![outputs::download])
        .mount("/api/goals", routes![goals::status])
        .manage(updater)
        .mount("/api/update", routes![updates::status, updates::start])
        .manage(handoff::Handoffs::default())
        .mount("/api/handoff", routes![handoff::create, handoff::claim])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_config_block_is_filled_in_once_and_cannot_break_out_of_its_script() {
        let page = format!("<head>{CONFIG_SLOT}</head>");
        let rendered = render_page(&page, true, false, true).unwrap();
        assert_eq!(
            rendered,
            r#"<head><script id="jammy-config" type="application/json">{"appUpdates":true,"nativeGoals":false,"toolSafety":true}</script></head>"#
        );
        assert!(render_page("<head></head>", false, false, false).is_err());
        assert!(render_page(&format!("{CONFIG_SLOT}{CONFIG_SLOT}"), false, false, false).is_err());
    }
}

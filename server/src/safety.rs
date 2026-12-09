use super::{proxy, safe_id, Config, Fwd};
use reqwest::Method;
use rocket::http::hyper::body::Bytes;
use rocket::tokio::time::timeout;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PERMISSIONS_KEY: &str = "jammy.tool_permissions";
/// How long a successful plugin check is trusted before Hermes is asked again.
const READY_FOR: Duration = Duration::from_secs(60);

/// Remembers when Hermes last advertised the safety plugin, for Auto and for Turbo, so that
/// every message doesn't cost two extra requests. Failures are never cached.
#[derive(Default)]
pub struct ReadyCache(Mutex<[Option<Instant>; 2]>);

impl ReadyCache {
    fn fresh(&self, turbo: bool) -> bool {
        self.0.lock().unwrap()[turbo as usize].is_some_and(|at| at.elapsed() < READY_FOR)
    }

    fn mark(&self, turbo: bool) {
        self.0.lock().unwrap()[turbo as usize] = Some(Instant::now());
    }
}

pub fn prepare_body(
    body: Bytes,
    fwd: &Fwd,
    cfg: &Config,
    protected_chat: bool,
) -> Result<Bytes, &'static str> {
    let Ok(mut value) = serde_json::from_slice::<Value>(&body) else {
        return if protected_chat {
            Err("Tool safety requires a valid JSON chat request.")
        } else {
            Ok(body)
        };
    };
    let Some(object) = value.as_object_mut() else {
        return Ok(body);
    };
    let mut changed = false;
    if let Some(model) = cfg.model.as_ref().filter(|_| object.contains_key("model")) {
        object.insert("model".into(), json!(model));
        changed = true;
    }
    if let Some(metadata) = object.get_mut("metadata").and_then(Value::as_object_mut) {
        changed |= metadata.remove(PERMISSIONS_KEY).is_some();
    }
    if fwd.turbo && protected_chat {
        let metadata = object.entry("metadata").or_insert_with(|| json!({}));
        if !metadata.is_object() {
            *metadata = json!({});
        }
        metadata[PERMISSIONS_KEY] = json!("turbo");
        changed = true;
    }
    if changed {
        serde_json::to_vec(&value)
            .map(Bytes::from)
            .map_err(|_| "Jammy could not encode the tool permission mode.")
    } else {
        Ok(body)
    }
}

pub async fn check(fwd: &Fwd, cfg: &Config) -> Result<(), String> {
    if cfg.safety_ready.fresh(fwd.turbo) {
        return Ok(());
    }
    let control = control_headers(fwd);
    let fetch = |path: &'static str| async {
        let mut response = proxy(Method::GET, path.into(), &control, None, cfg)
            .await
            .ok()?;
        if !response.status.class().is_success() {
            return None;
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.body.chunk().await.ok()? {
            if body.len() + chunk.len() > 256 * 1024 {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<Value>(&body).ok()
    };
    let ready = async {
        let (capabilities, toolsets) =
            rocket::tokio::join!(fetch("/v1/capabilities"), fetch("/v1/toolsets"));
        capabilities.is_some_and(|v| {
            v["features"]["approval_events"] == true
                && v["features"]["run_approval_response"] == true
                && (!fwd.turbo || v["features"]["run_unknown_resolution"] == true)
        }) && toolsets.is_some_and(|v| {
            v["data"].as_array().is_some_and(|entries| {
                entries.iter().any(|entry| {
                    entry["name"] == "jammy-safety"
                        && entry["tools"].as_array().is_some_and(|tools| {
                            tools.iter().any(|tool| {
                                tool == "jammy_safety_gate_v2"
                                    || (!fwd.turbo && tool == "jammy_safety_gate_v1")
                            })
                        })
                })
            })
        })
    };
    if timeout(Duration::from_secs(10), ready)
        .await
        .unwrap_or(false)
    {
        cfg.safety_ready.mark(fwd.turbo);
        Ok(())
    } else if fwd.turbo {
        Err("Turbo needs the updated Jammy safety plugin and Hermes session authority. The request was held.".into())
    } else {
        Err("Tool safety is enabled, but Hermes did not advertise the Jammy safety plugin and approval API. The request was held.".into())
    }
}

pub fn control_headers(fwd: &Fwd) -> Fwd {
    Fwd {
        authorization: fwd.authorization.clone(),
        content_type: Some("application/json".into()),
        accept: Some("application/json".into()),
        session_id: None,
        query: None,
        turbo: false,
    }
}

#[derive(Clone)]
pub struct Approval {
    pub run: String,
    pub id: String,
    pub generation: Option<u64>,
    pub expires: Instant,
    pub in_flight: bool,
}

impl Approval {
    pub fn from_event(event: &Value) -> Option<(Self, Value)> {
        let run = event["run_id"].as_str()?;
        let id = event["request_id"].as_str()?;
        let generation = match event.get("execution_generation") {
            Some(value) if !value.is_null() => Some(value.as_u64()?),
            _ => None,
        };
        let choices = event["choices"].as_array()?;
        if event["event"] != "approval.request"
            || !safe_id(run)
            || !run.starts_with("chatcmpl-")
            || !safe_id(id)
            || !choices.iter().any(|value| value == "once")
            || !choices.iter().any(|value| value == "deny")
        {
            return None;
        }
        let seconds = event["timeout_s"]
            .as_u64()
            .filter(|n| *n > 0)
            .unwrap_or(300)
            .min(3600);
        let description = event["description"]
            .as_str()
            .unwrap_or("Hermes is waiting for your decision.");
        let command = event["command"].as_str().unwrap_or("");
        if description.len() > 8192 || command.len() > 8192 {
            return None;
        }
        let approval = Self {
            run: run.into(),
            id: id.into(),
            generation,
            expires: Instant::now() + Duration::from_secs(seconds),
            in_flight: false,
        };
        Some((
            approval,
            json!({
                "type": "approval", "id": id, "generation": generation, "seconds": seconds,
                "description": description, "command": command,
            }),
        ))
    }
}

use super::{proxy, safe_id, Config, Fwd};
use reqwest::Method;
use rocket::tokio::time::timeout;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

pub async fn check(fwd: &Fwd, cfg: &Config) -> Result<(), String> {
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
        }) && toolsets.is_some_and(|v| {
            v["data"].as_array().is_some_and(|entries| {
                entries.iter().any(|entry| {
                    entry["name"] == "jammy-safety"
                        && entry["tools"].as_array().is_some_and(|tools| {
                            tools.iter().any(|tool| tool == "jammy_safety_gate_v1")
                        })
                })
            })
        })
    };
    if timeout(Duration::from_secs(10), ready)
        .await
        .unwrap_or(false)
    {
        Ok(())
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

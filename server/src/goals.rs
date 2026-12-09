use super::{safe_id, Config};
use futures_util::{SinkExt, StreamExt};
use reqwest::Url;
use rocket::http::Status;
use rocket::response::content::RawJson;
use rocket::tokio::{net::TcpStream, time::timeout};
use rocket::State;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message};
use tokio_tungstenite::{connect_async_with_config, MaybeTlsStream, WebSocketStream};

#[derive(Clone)]
pub struct Gateway(Url);

impl Gateway {
    pub fn from_env() -> Result<Option<Self>, &'static str> {
        let Some(url) = std::env::var("JAMMY_HERMES_GOALS_URL")
            .ok()
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let mut url = Url::parse(&url).map_err(|_| "JAMMY_HERMES_GOALS_URL is invalid")?;
        if !matches!(url.scheme(), "ws" | "wss")
            || !url.path().ends_with("/api/ws")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("JAMMY_HERMES_GOALS_URL must be a ws:// or wss:// URL ending in /api/ws");
        }
        let token = std::env::var("JAMMY_HERMES_GOALS_TOKEN")
            .ok()
            .filter(|token| !token.is_empty())
            .ok_or("JAMMY_HERMES_GOALS_TOKEN is required for native goals")?;
        url.query_pairs_mut().append_pair("token", &token);
        Ok(Some(Self(url)))
    }

    async fn goal(&self, session: &str) -> Result<Value, Status> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(8 * 1024 * 1024))
            .max_frame_size(Some(8 * 1024 * 1024));
        let (mut socket, _) = connect_async_with_config(self.0.as_str(), Some(config), false)
            .await
            .map_err(|_| Status::BadGateway)?;
        let params = |id: &str| json!({ "session_id": id, "command": "goal status" });
        let direct = rpc(&mut socket, 1, "slash.exec", params(session)).await;
        if let Ok(result) = direct {
            if let Some(goal) = parse_goal(&result) {
                return Ok(goal);
            }
        }
        let attached = rpc(
            &mut socket,
            2,
            "session.resume",
            json!({ "session_id": session }),
        )
        .await?;
        let id = attached["session_id"]
            .as_str()
            .filter(|id| safe_id(id))
            .ok_or(Status::BadGateway)?;
        let result = rpc(&mut socket, 3, "slash.exec", params(id)).await?;
        parse_goal(&result).ok_or(Status::BadGateway)
    }
}

async fn rpc(
    socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
    id: u32,
    method: &str,
    params: Value,
) -> Result<Value, Status> {
    let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    socket
        .send(Message::text(request.to_string()))
        .await
        .map_err(|_| Status::BadGateway)?;
    while let Some(message) = socket.next().await {
        match message.map_err(|_| Status::BadGateway)? {
            Message::Text(text) => {
                let response: Value =
                    serde_json::from_str(&text).map_err(|_| Status::BadGateway)?;
                if response["id"] == id {
                    return response.get("result").cloned().ok_or(Status::BadGateway);
                }
            }
            Message::Ping(_) => socket.flush().await.map_err(|_| Status::BadGateway)?,
            _ => {}
        }
    }
    Err(Status::BadGateway)
}

fn parse_goal(result: &Value) -> Option<Value> {
    let output = result["output"].as_str()?.trim();
    if output.starts_with("No active goal") || output.starts_with("No goal set") {
        return Some(Value::Null);
    }
    let (detail, objective) = output.split_once("): ")?;
    let status = if detail.starts_with("⊙ Goal (active") {
        "Active"
    } else if detail.starts_with("⏸ Goal (paused") {
        "Paused"
    } else if detail.starts_with("⏳ Goal (parked") {
        "Waiting"
    } else if detail.starts_with("✓ Goal done") {
        "Done"
    } else {
        return None;
    };
    let objective: String = objective.trim().chars().take(4000).collect();
    let detail: String = detail.split_once('(')?.1.chars().take(200).collect();
    Some(json!({ "objective": objective, "status": status, "detail": detail }))
}

#[get("/<session>")]
pub async fn status(session: &str, cfg: &State<Config>) -> Result<RawJson<String>, Status> {
    if !safe_id(session) {
        return Err(Status::NotFound);
    }
    let gateway = cfg.goals.as_ref().ok_or(Status::NotFound)?;
    let goal = timeout(Duration::from_secs(6), gateway.goal(session))
        .await
        .map_err(|_| Status::GatewayTimeout)??;
    Ok(RawJson(goal.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rocket::tokio::net::TcpListener;
    use tokio_tungstenite::accept_hdr_async;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    // The handshake callback's signature, including its large error type, comes from tungstenite.
    #[allow(clippy::result_large_err)]
    #[rocket::async_test]
    async fn reads_the_native_goal_after_attaching_an_existing_session() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!(
            "ws://{}/api/ws?token=test-token",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = rocket::tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_hdr_async(stream, |request: &Request, response: Response| {
                assert_eq!(request.uri().path(), "/api/ws");
                assert_eq!(request.uri().query(), Some("token=test-token"));
                Ok(response)
            })
            .await
            .unwrap();
            let exchanges = [
                (
                    "slash.exec",
                    json!({ "session_id": "saved-chat", "command": "goal status" }),
                    json!({ "error": { "code": -32000, "message": "Session is not attached" } }),
                ),
                (
                    "session.resume",
                    json!({ "session_id": "saved-chat" }),
                    json!({ "result": { "session_id": "live-chat" } }),
                ),
                (
                    "slash.exec",
                    json!({ "session_id": "live-chat", "command": "goal status" }),
                    json!({ "result": { "output": "⏸ Goal (paused, 2/10 turns): Prepare the report\nCheck the totals" } }),
                ),
            ];
            for (method, params, mut reply) in exchanges {
                let message = socket.next().await.unwrap().unwrap().into_text().unwrap();
                let request: Value = serde_json::from_str(&message).unwrap();
                assert_eq!(request["method"], method);
                assert_eq!(request["params"], params);
                reply["jsonrpc"] = json!("2.0");
                reply["id"] = request["id"].clone();
                socket.send(Message::text(reply.to_string())).await.unwrap();
            }
        });
        let result = timeout(Duration::from_secs(3), Gateway(url).goal("saved-chat"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result,
            json!({
                "status": "Paused", "detail": "paused, 2/10 turns",
                "objective": "Prepare the report\nCheck the totals"
            })
        );
        assert_eq!(
            parse_goal(&json!({ "output": "No active goal. Set one with /goal <text>." })),
            Some(Value::Null)
        );
        server.await.unwrap();
    }
}

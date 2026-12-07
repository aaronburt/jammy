use super::valid_token;
use rocket::data::{Data, ToByteUnit};
use rocket::http::{Header, Status};
use rocket::request::{FromRequest, Outcome, Request};
use rocket::tokio::time::sleep;
use rocket::State;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const LIFETIME: Duration = Duration::from_secs(600);
const MAX_HANDOFFS: usize = 8;

#[derive(Clone, Default)]
pub struct Handoffs(Arc<Mutex<HashMap<String, Transfer>>>);

struct Transfer {
    body: Vec<u8>,
    receiver: Option<String>,
}

pub struct HandoffKey {
    token: String,
    receiver: Option<String>,
}

#[rocket::async_trait]
impl<'r> FromRequest<'r> for HandoffKey {
    type Error = ();

    async fn from_request(req: &'r Request<'_>) -> Outcome<Self, ()> {
        let headers = req.headers();
        let Some(token) = headers
            .get_one("X-Jammy-Handoff")
            .filter(|id| valid_token(id))
        else {
            return Outcome::Error((Status::BadRequest, ()));
        };
        let receiver = headers
            .get_one("X-Jammy-Receiver")
            .filter(|id| valid_token(id));
        Outcome::Success(Self {
            token: token.to_owned(),
            receiver: receiver.map(str::to_owned),
        })
    }
}

#[post("/", data = "<data>")]
pub async fn create(
    key: HandoffKey,
    data: Data<'_>,
    handoffs: &State<Handoffs>,
) -> Result<Status, Status> {
    let body = data
        .open(16.mebibytes())
        .into_bytes()
        .await
        .map_err(|_| Status::BadRequest)?;
    if !body.is_complete() {
        return Err(Status::PayloadTooLarge);
    }
    {
        let mut entries = handoffs.0.lock().unwrap();
        if entries.contains_key(&key.token) {
            return Err(Status::Conflict);
        }
        if entries.len() >= MAX_HANDOFFS {
            return Err(Status::TooManyRequests);
        }
        entries.insert(
            key.token.clone(),
            Transfer {
                body: body.into_inner(),
                receiver: None,
            },
        );
    }
    let handoffs = handoffs.inner().clone();
    rocket::tokio::spawn(async move {
        sleep(LIFETIME).await;
        handoffs.0.lock().unwrap().remove(&key.token);
    });
    Ok(Status::Created)
}

#[derive(Responder)]
#[response(content_type = "json")]
pub struct Snapshot(Vec<u8>, Header<'static>);

#[post("/claim")]
pub fn claim(key: HandoffKey, handoffs: &State<Handoffs>) -> Result<Snapshot, Status> {
    let receiver = key.receiver.ok_or(Status::BadRequest)?;
    let mut entries = handoffs.0.lock().unwrap();
    let transfer = entries.get_mut(&key.token).ok_or(Status::NotFound)?;
    if transfer
        .receiver
        .as_ref()
        .is_some_and(|claimed| *claimed != receiver)
    {
        return Err(Status::NotFound);
    }
    transfer.receiver = Some(receiver);
    Ok(Snapshot(
        transfer.body.clone(),
        Header::new("Cache-Control", "no-store"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rocket::local::asynchronous::Client;

    #[rocket::async_test]
    async fn handoff_retries_are_available_only_to_the_first_receiver() {
        let app = rocket::build()
            .manage(Handoffs::default())
            .mount("/api/handoff", routes![create, claim]);
        let client = Client::tracked(app).await.unwrap();
        let token = || Header::new("X-Jammy-Handoff", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        let response = client
            .post("/api/handoff")
            .header(token())
            .body(r#"{"chat":"example"}"#)
            .dispatch()
            .await;
        assert_eq!(response.status(), Status::Created);

        let claim = |id| {
            client
                .post("/api/handoff/claim")
                .header(token())
                .header(Header::new("X-Jammy-Receiver", id))
        };
        let desktop = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let other = "cccccccccccccccccccccccccccccccc";
        assert_eq!(
            claim(desktop)
                .dispatch()
                .await
                .into_string()
                .await
                .as_deref(),
            Some(r#"{"chat":"example"}"#)
        );
        assert_eq!(claim(other).dispatch().await.status(), Status::NotFound);
        assert_eq!(claim(desktop).dispatch().await.status(), Status::Ok);
    }
}

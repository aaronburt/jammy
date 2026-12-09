use reqwest::{Method, Url};
use rocket::http::Status;
use rocket::request::{FromRequest, Outcome, Request};
use rocket::State;
use std::time::Duration;

pub struct Updater {
    endpoint: Url,
    token: String,
    client: reqwest::Client,
}

impl Updater {
    pub fn from_env() -> Result<Option<Self>, &'static str> {
        let endpoint = std::env::var("JAMMY_UPDATER_URL")
            .ok()
            .filter(|s| !s.is_empty());
        let token = std::env::var("JAMMY_UPDATER_TOKEN")
            .ok()
            .filter(|s| !s.is_empty());
        let (endpoint, token) = match (endpoint, token) {
            (None, None) => return Ok(None),
            (Some(endpoint), Some(token)) => (endpoint, token),
            _ => {
                return Err(
                    "set both JAMMY_UPDATER_URL and JAMMY_UPDATER_TOKEN to enable app updates",
                )
            }
        };
        let endpoint = Url::parse(&endpoint)
            .ok()
            .filter(|url| matches!(url.scheme(), "http" | "https") && url.host().is_some())
            .ok_or("JAMMY_UPDATER_URL must be an HTTP or HTTPS URL")?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| "could not initialize the app updater HTTP client")?;
        Ok(Some(Self {
            endpoint,
            token,
            client,
        }))
    }

    async fn request(&self, method: Method) -> Result<&'static str, Status> {
        let response = self
            .client
            .request(method, self.endpoint.clone())
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|_| Status::BadGateway)?;
        if !response.status().is_success() || !matches!(response.content_length(), Some(1..=16)) {
            return Err(Status::BadGateway);
        }
        match response
            .text()
            .await
            .map_err(|_| Status::BadGateway)?
            .as_str()
        {
            "idle" => Ok("idle"),
            "pulling" => Ok("pulling"),
            "restarting" => Ok("restarting"),
            "current" => Ok("current"),
            "updated" => Ok("updated"),
            "restored" => Ok("restored"),
            "failed" => Ok("failed"),
            _ => Err(Status::BadGateway),
        }
    }
}

pub struct UpdateAction;

#[rocket::async_trait]
impl<'r> FromRequest<'r> for UpdateAction {
    type Error = ();

    async fn from_request(request: &'r Request<'_>) -> Outcome<Self, ()> {
        let headers = request.headers();
        let same_origin = headers
            .get_one("Sec-Fetch-Site")
            .is_none_or(|site| site == "same-origin");
        if same_origin && headers.get_one("X-Jammy-Update") == Some("1") {
            Outcome::Success(Self)
        } else {
            Outcome::Error((Status::Forbidden, ()))
        }
    }
}

#[get("/")]
pub async fn status(updater: &State<Option<Updater>>) -> Result<&'static str, Status> {
    updater
        .inner()
        .as_ref()
        .ok_or(Status::NotFound)?
        .request(Method::GET)
        .await
}

#[post("/")]
pub async fn start(
    _action: UpdateAction,
    updater: &State<Option<Updater>>,
) -> Result<&'static str, Status> {
    updater
        .inner()
        .as_ref()
        .ok_or(Status::NotFound)?
        .request(Method::POST)
        .await
}

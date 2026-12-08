use super::{valid_token, Config};
#[cfg(unix)]
use cap_fs_ext::OpenOptionsSyncExt;
use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use rocket::http::{ContentType, Header, Status};
use rocket::response::{self, Responder, Response};
use rocket::tokio::{self, io::AsyncReadExt};
use rocket::{Request, State};
use serde_json::{json, Value};
use std::io;

const MAX_FILE_SIZE: u64 = 50 * 1024 * 1024;
const MAX_FILES: usize = 20;

pub struct Outputs {
    root: Dir,
    hermes_root: String,
}

impl Outputs {
    pub fn from_env() -> io::Result<Option<Self>> {
        let Some(path) = std::env::var("JAMMY_FILES_DIR")
            .ok()
            .filter(|p| !p.is_empty())
        else {
            return Ok(None);
        };
        let root = Dir::open_ambient_dir(&path, cap_std::ambient_authority())?;
        let hermes_root = std::env::var("JAMMY_HERMES_FILES_DIR")
            .ok()
            .filter(|p| !p.is_empty())
            .unwrap_or(path);
        Ok(Some(Self { root, hermes_root }))
    }

    pub fn prepare(&self, body: &[u8]) -> Option<(String, Vec<u8>)> {
        let mut request: Value = serde_json::from_slice(body).ok()?;
        let message = request["messages"]
            .as_array_mut()?
            .iter_mut()
            .rev()
            .find(|m| m["role"] == "user")?;
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).ok()?;
        let id: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let dir = format!("{}/{id}", self.hermes_root.trim_end_matches(['/', '\\']));
        let note = format!(
            "[Jammy file delivery: If the user requested files, create the directory {} on the Hermes tool host and put only the finished files intended for this reply directly inside it. Use ordinary filenames and keep each file under 50 MiB. Jammy will add the files to the reply automatically. Refer to them by filename.]\n\n",
            json!(dir)
        );
        let content = message.get_mut("content")?;
        match content {
            Value::String(text) => text.insert_str(0, &note),
            Value::Array(parts) => parts.insert(0, json!({ "type": "text", "text": note })),
            _ => return None,
        }
        Some((id, serde_json::to_vec(&request).ok()?))
    }

    pub fn manifest(&self, id: &str) -> Option<Value> {
        let dir = self.root.open_dir_nofollow(id).ok()?;
        let mut files: Vec<_> = dir
            .entries()
            .ok()?
            .take(256)
            .filter_map(|entry| {
                let name = entry.ok()?.file_name().into_string().ok()?;
                let (_, size) = open_file(&dir, &name).ok()?;
                Some((name, size))
            })
            .collect();
        files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        if files.is_empty() {
            return None;
        }
        let files: Vec<_> = files
            .into_iter()
            .take(MAX_FILES)
            .map(|(name, size)| json!({ "name": name, "size": size }))
            .collect();
        Some(json!({ "id": id, "files": files }))
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name.ends_with([' ', '.'])
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*')
        })
}

fn open_file(dir: &Dir, name: &str) -> Result<(std::fs::File, u64), Status> {
    if !valid_name(name) || !dir.symlink_metadata(name).is_ok_and(|meta| meta.is_file()) {
        return Err(Status::NotFound);
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    options.nonblock(true);
    let file = dir
        .open_with(name, &options)
        .map_err(|_| Status::NotFound)?;
    let metadata = file.metadata().map_err(|_| Status::NotFound)?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(Status::NotFound);
    }
    if metadata.len() > MAX_FILE_SIZE {
        return Err(Status::PayloadTooLarge);
    }
    Ok((file.into_std(), metadata.len()))
}

pub struct OutputFile(std::fs::File, u64);

impl<'r> Responder<'r, 'static> for OutputFile {
    fn respond_to(self, _request: &'r Request<'_>) -> response::Result<'static> {
        let Self(file, size) = self;
        Response::build()
            .header(ContentType::Binary)
            .header(Header::new("Content-Disposition", "attachment"))
            .header(Header::new("Content-Length", size.to_string()))
            .header(Header::new("Cache-Control", "private, no-store"))
            .header(Header::new("X-Content-Type-Options", "nosniff"))
            .streamed_body(tokio::fs::File::from_std(file).take(size))
            .ok()
    }
}

#[get("/<id>/<name>")]
pub async fn download(id: &str, name: &str, cfg: &State<Config>) -> Result<OutputFile, Status> {
    if !valid_token(id) || !valid_name(name) {
        return Err(Status::NotFound);
    }
    let outputs = cfg.outputs.clone().ok_or(Status::NotFound)?;
    let id = id.to_owned();
    let name = name.to_owned();
    let (file, size) = tokio::task::spawn_blocking(move || {
        let dir = outputs
            .root
            .open_dir_nofollow(id)
            .map_err(|_| Status::NotFound)?;
        open_file(&dir, &name)
    })
    .await
    .map_err(|_| Status::InternalServerError)??;

    Ok(OutputFile(file, size))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn exports_use_independent_directories_and_keep_the_user_message() {
        let temp = tempfile::tempdir().unwrap();
        let outputs = Outputs {
            root: Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap(),
            hermes_root: "/exports".into(),
        };
        let initial = br#"{"messages":[{"role":"system","content":"Original system prompt"},{"role":"user","content":[{"type":"text","text":"Create a report"}]}]}"#;
        let (id, body) = outputs.prepare(initial).unwrap();
        assert!(valid_token(&id));
        assert_ne!(id, outputs.prepare(initial).unwrap().0);
        let request: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(request["messages"][0]["content"], "Original system prompt");
        assert!(request["messages"][1]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains(&format!("/exports/{id}")));
        assert_eq!(
            request["messages"][1]["content"][1]["text"],
            "Create a report"
        );
    }

    #[test]
    fn only_regular_unlinked_files_inside_the_reply_are_available() {
        let temp = tempfile::tempdir().unwrap();
        let outputs = Outputs {
            root: Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap(),
            hermes_root: "/exports".into(),
        };
        let id = "01234567890123456789012345678901";
        let folder = temp.path().join(id);
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("report one.txt"), b"report").unwrap();
        fs::write(temp.path().join("outside.txt"), b"private").unwrap();
        fs::create_dir(folder.join("subfolder")).unwrap();
        fs::hard_link(temp.path().join("outside.txt"), folder.join("hardlink.txt")).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path().join("outside.txt"), folder.join("symlink.txt"))
                .unwrap();
            std::os::unix::fs::symlink(&folder, temp.path().join("linked-directory")).unwrap();
            assert!(outputs.manifest("linked-directory").is_none());
        }
        let oversized = fs::File::create(folder.join("large.txt")).unwrap();
        oversized.set_len(MAX_FILE_SIZE + 1).unwrap();

        assert_eq!(
            outputs.manifest(id),
            Some(json!({ "id": id, "files": [{ "name": "report one.txt", "size": 6 }] }))
        );
        let dir = outputs.root.open_dir_nofollow(id).unwrap();
        for name in [
            "../outside.txt",
            "..\\outside.txt",
            "hardlink.txt",
            "symlink.txt",
            "subfolder",
        ] {
            assert_eq!(open_file(&dir, name).unwrap_err(), Status::NotFound);
        }
        assert_eq!(
            open_file(&dir, "large.txt").unwrap_err(),
            Status::PayloadTooLarge
        );
    }
}

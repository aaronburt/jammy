import argparse
import hmac
import json
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer


IMAGE = "ghcr.io/aaronburt/jammy:latest"
RUN = ("compose", "up", "-d", "--no-deps", "--no-build", "--pull", "never",
       "--wait", "--wait-timeout", "60", "jammy")
UPDATE_ERRORS = (OSError, ValueError, subprocess.SubprocessError)


def docker(*args, capture=False, timeout=15):
    return subprocess.run(
        ["docker", *args], check=True, timeout=timeout, text=True, encoding="utf-8",
        stdout=subprocess.PIPE if capture else None,
    ).stdout


def jammy_config():
    config = json.loads(docker("compose", "config", "--format", "json", "jammy", capture=True))
    service = config.get("services", {}).get("jammy", {})
    if service.get("image") != IMAGE or "build" in service:
        raise ValueError(f"The jammy service must use {IMAGE}")
    return service.get("environment", {})


class Update:
    def __init__(self):
        self.lock = threading.Lock()
        self.state = "idle"

    def status(self):
        with self.lock:
            return self.state

    def start(self):
        with self.lock:
            if self.state not in ("pulling", "restarting"):
                self.state = "pulling"
                threading.Thread(target=self.run, daemon=True).start()
            return self.state

    def set_state(self, state):
        with self.lock:
            self.state = state

    def run(self):
        try:
            self.set_state(self.install())
        except UPDATE_ERRORS as error:
            print(f"Jammy update failed: {error}", file=sys.stderr)
            self.set_state("failed")

    def install(self):
        jammy_config()
        containers = docker("compose", "ps", "--status", "running", "-q", "jammy", capture=True).split()
        if len(containers) != 1:
            raise ValueError("Expected one running jammy service in this Compose project")
        previous = docker("inspect", "--format", "{{.Image}}", containers[0], capture=True).strip()
        docker("compose", "pull", "--policy", "always", "jammy", timeout=300)
        latest = docker("image", "inspect", "--format", "{{.Id}}", IMAGE, capture=True).strip()
        if latest == previous:
            return "current"

        self.set_state("restarting")
        try:
            docker(*RUN, timeout=90)
        except UPDATE_ERRORS as error:
            print(f"Jammy did not start on the new image, restoring the previous image: {error}", file=sys.stderr)
            docker("image", "tag", previous, IMAGE)
            docker(*RUN, timeout=90)
            return "restored"
        return "updated"


def main():
    parser = argparse.ArgumentParser(description="Run Jammy's updater on its Docker host.")
    parser.add_argument("--bind", required=True, help="Host address reachable from the Jammy container")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    try:
        token = jammy_config().get("JAMMY_UPDATER_TOKEN") or ""
        if len(token) < 32 or not token.isascii() or not token.isalnum():
            raise ValueError("Set JAMMY_UPDATER_TOKEN to a random alphanumeric token of at least 32 characters")
    except UPDATE_ERRORS as error:
        parser.exit(1, f"{error}\n")

    update = Update()
    authorization = f"Bearer {token}".encode()

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(5)
            super().setup()

        def do_GET(self):
            self.reply(update.status)

        def do_POST(self):
            self.reply(update.start)

        def reply(self, action):
            if self.path != "/update":
                self.send_error(404)
                return
            supplied = self.headers.get("Authorization", "").encode()
            if not hmac.compare_digest(supplied, authorization):
                self.send_error(401)
                return
            state = action().encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(state)))
            self.end_headers()
            self.wfile.write(state)

        def log_request(self, code="-", size="-"):
            pass

    with HTTPServer((args.bind, args.port), Handler) as server:
        print(f"Jammy updater listening on {args.bind}:{args.port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()

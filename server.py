import json
import mimetypes
import os
import re
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

HOST = os.getenv("HOST", "0.0.0.0")
PORT = int(os.getenv("PORT", "3000"))
ROOT_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = ROOT_DIR / "public"
DEFAULT_DATA_FILE = ROOT_DIR / "data" / "store.json"
DATA_FILE = Path(os.getenv("DATA_FILE", str(DEFAULT_DATA_FILE))).expanduser().resolve()
MAX_BODY_SIZE = 1_000_000
MAX_ACTIVITY = 1_000

store_lock = threading.Lock()
clients_lock = threading.Lock()

store = {
    "nextActivityId": 1,
    "nextItemId": 1,
    "items": [],
    "activity": [],
}

sse_clients = {}


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def clean_text(value, fallback="", max_len=200):
    if not isinstance(value, str):
        return fallback

    trimmed = " ".join(value.strip().split())
    if not trimmed:
        return fallback

    return trimmed[:max_len]


def clean_number(value, fallback=0):
    try:
        parsed = float(value)
        if parsed != parsed:
            return fallback
        return parsed
    except (TypeError, ValueError):
        return fallback


def stable_positive(value, fallback=0):
    return max(0, int(round(clean_number(value, fallback))))


def ensure_store_shape(raw):
    incoming = raw if isinstance(raw, dict) else {}

    items = incoming.get("items") if isinstance(incoming.get("items"), list) else []
    activity = incoming.get("activity") if isinstance(incoming.get("activity"), list) else []

    next_item = incoming.get("nextItemId")
    next_activity = incoming.get("nextActivityId")

    if not isinstance(next_item, int):
        next_item = max([int(item.get("id", 0)) for item in items] + [0]) + 1

    if not isinstance(next_activity, int):
        next_activity = max([int(entry.get("id", 0)) for entry in activity] + [0]) + 1

    return {
        "nextActivityId": next_activity,
        "nextItemId": next_item,
        "items": items,
        "activity": activity,
    }


def ensure_store_file():
    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)

    if not DATA_FILE.exists() or DATA_FILE.read_text(encoding="utf-8").strip() == "":
        DATA_FILE.write_text(json.dumps(store, indent=2), encoding="utf-8")
        return

    loaded = json.loads(DATA_FILE.read_text(encoding="utf-8"))
    shaped = ensure_store_shape(loaded)

    with store_lock:
        store.update(shaped)


def save_store_locked():
    temp_path = DATA_FILE.with_suffix(DATA_FILE.suffix + ".tmp")
    temp_path.write_text(json.dumps(store, indent=2), encoding="utf-8")
    temp_path.replace(DATA_FILE)


def add_activity_locked(type_name, item_id, item_name, quantity_after, delta=0, user="", note=""):
    entry = {
        "id": store["nextActivityId"],
        "type": type_name,
        "itemId": item_id,
        "itemName": item_name,
        "delta": int(delta),
        "note": clean_text(note, "", 240),
        "quantityAfter": int(quantity_after),
        "timestamp": now_iso(),
        "user": clean_text(user, "Office", 80),
    }

    store["nextActivityId"] += 1
    store["activity"].append(entry)

    if len(store["activity"]) > MAX_ACTIVITY:
        store["activity"] = store["activity"][-MAX_ACTIVITY:]


def write_sse(client, payload):
    try:
        with client["lock"]:
            client["handler"].wfile.write(payload)
            client["handler"].wfile.flush()
        return True
    except (BrokenPipeError, ConnectionResetError, ValueError, OSError):
        return False


def broadcast_refresh():
    with clients_lock:
        snapshot = list(sse_clients.items())

    if not snapshot:
        return

    payload = f"event: refresh\ndata: {json.dumps({'changedAt': now_iso()})}\n\n".encode("utf-8")

    stale_ids = []
    for client_id, client in snapshot:
        if not write_sse(client, payload):
            stale_ids.append(client_id)

    if stale_ids:
        with clients_lock:
            for client_id in stale_ids:
                sse_clients.pop(client_id, None)


def parse_json_body(handler):
    length_header = handler.headers.get("Content-Length", "0")
    try:
        content_len = int(length_header)
    except ValueError:
        raise ValueError("Invalid Content-Length header")

    if content_len > MAX_BODY_SIZE:
        raise OverflowError("Request body too large")

    if content_len <= 0:
        return {}

    raw = handler.rfile.read(content_len)
    if len(raw) > MAX_BODY_SIZE:
        raise OverflowError("Request body too large")

    text = raw.decode("utf-8").strip()
    if not text:
        return {}

    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError("Invalid JSON body") from exc


def deep_copy(data):
    return json.loads(json.dumps(data))


class SupplyHandler(BaseHTTPRequestHandler):
    server_version = "SchoolSupplyHTTP/1.0"

    def log_message(self, fmt, *args):
        return

    def send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status, message):
        self.send_json(status, {"error": message})

    def do_HEAD(self):
        self.handle_request(body_allowed=False)

    def do_GET(self):
        self.handle_request(body_allowed=True)

    def do_POST(self):
        self.handle_request(body_allowed=True)

    def do_PATCH(self):
        self.handle_request(body_allowed=True)

    def do_DELETE(self):
        self.handle_request(body_allowed=True)

    def handle_request(self, body_allowed=True):
        parsed = urlparse(self.path)
        path = parsed.path

        try:
            if self.command == "GET" and path == "/api/health":
                return self.send_json(200, {"ok": True, "time": now_iso()})

            if self.command == "GET" and path == "/api/items":
                return self.handle_get_items()

            if self.command == "POST" and path == "/api/items":
                return self.handle_create_item()

            if self.command == "GET" and path == "/api/activity":
                return self.handle_get_activity(parsed)

            if self.command == "GET" and path == "/api/stream":
                return self.handle_stream()

            item_match = re.fullmatch(r"/api/items/(\d+)(?:/(consume|restock))?", path)
            if item_match:
                item_id = int(item_match.group(1))
                mode = item_match.group(2)

                if mode and self.command == "POST":
                    return self.handle_item_movement(item_id, mode)

                if not mode and self.command == "PATCH":
                    return self.handle_patch_item(item_id)

                if not mode and self.command == "DELETE":
                    return self.handle_delete_item(item_id)

            if self.command in {"GET", "HEAD"}:
                return self.serve_static(parsed.path)

            return self.send_error_json(404, "Not found")

        except OverflowError as exc:
            return self.send_error_json(413, str(exc))
        except ValueError as exc:
            return self.send_error_json(400, str(exc))
        except Exception as exc:
            print(f"[server] {exc}")
            return self.send_error_json(500, "Server error")

    def handle_get_items(self):
        with store_lock:
            items = sorted(store["items"], key=lambda item: item.get("name", "").lower())
            payload = {"items": deep_copy(items)}

        self.send_json(200, payload)

    def handle_get_activity(self, parsed):
        query = parse_qs(parsed.query)
        raw_limit = query.get("limit", ["200"])[0]

        try:
            limit = int(raw_limit)
        except ValueError:
            limit = 200

        limit = min(max(limit, 1), 500)

        with store_lock:
            activity = sorted(
                store["activity"],
                key=lambda entry: entry.get("timestamp", ""),
                reverse=True,
            )[:limit]
            payload = {"activity": deep_copy(activity)}

        self.send_json(200, payload)

    def handle_create_item(self):
        body = parse_json_body(self)
        name = clean_text(body.get("name"), "", 120)
        if not name:
            return self.send_error_json(400, "Item name is required.")

        created_at = now_iso()

        with store_lock:
            item = {
                "createdAt": created_at,
                "id": store["nextItemId"],
                "location": clean_text(body.get("location"), "Main Office", 120),
                "name": name,
                "notes": clean_text(body.get("notes"), "", 280),
                "quantity": stable_positive(body.get("quantity"), 0),
                "reorderLevel": stable_positive(body.get("reorderLevel"), 0),
                "unit": clean_text(body.get("unit"), "units", 30),
                "updatedAt": created_at,
            }

            store["nextItemId"] += 1
            store["items"].append(item)

            add_activity_locked(
                type_name="create",
                item_id=item["id"],
                item_name=item["name"],
                quantity_after=item["quantity"],
                delta=item["quantity"],
                user=body.get("user", ""),
                note=body.get("note") or body.get("notes") or "",
            )

            save_store_locked()
            result = deep_copy(item)

        broadcast_refresh()
        self.send_json(201, {"item": result})

    def handle_patch_item(self, item_id):
        body = parse_json_body(self)

        with store_lock:
            item = next((entry for entry in store["items"] if entry.get("id") == item_id), None)
            if not item:
                return self.send_error_json(404, "Item not found.")

            prev_qty = item["quantity"]

            if "name" in body:
                updated_name = clean_text(body.get("name"), "", 120)
                if not updated_name:
                    return self.send_error_json(400, "Item name cannot be empty.")
                item["name"] = updated_name

            if "location" in body:
                item["location"] = clean_text(body.get("location"), "Main Office", 120)

            if "notes" in body:
                item["notes"] = clean_text(body.get("notes"), "", 280)

            if "unit" in body:
                item["unit"] = clean_text(body.get("unit"), "units", 30)

            if "quantity" in body:
                item["quantity"] = stable_positive(body.get("quantity"), item["quantity"])

            if "reorderLevel" in body:
                item["reorderLevel"] = stable_positive(body.get("reorderLevel"), item["reorderLevel"])

            item["updatedAt"] = now_iso()
            delta = item["quantity"] - prev_qty

            add_activity_locked(
                type_name="update" if delta == 0 else "adjust",
                item_id=item["id"],
                item_name=item["name"],
                quantity_after=item["quantity"],
                delta=delta,
                user=body.get("user", ""),
                note=body.get("note") or body.get("notes") or "",
            )

            save_store_locked()
            result = deep_copy(item)

        broadcast_refresh()
        self.send_json(200, {"item": result})

    def handle_item_movement(self, item_id, mode):
        body = parse_json_body(self)
        amount = stable_positive(body.get("amount"), 0)

        if amount <= 0:
            return self.send_error_json(400, "Amount must be greater than 0.")

        with store_lock:
            item = next((entry for entry in store["items"] if entry.get("id") == item_id), None)
            if not item:
                return self.send_error_json(404, "Item not found.")

            if mode == "consume" and amount > item["quantity"]:
                return self.send_error_json(400, f"Only {item['quantity']} {item['unit']} available.")

            delta = -amount if mode == "consume" else amount
            item["quantity"] += delta
            item["updatedAt"] = now_iso()

            add_activity_locked(
                type_name=mode,
                item_id=item["id"],
                item_name=item["name"],
                quantity_after=item["quantity"],
                delta=delta,
                user=body.get("user", ""),
                note=body.get("note", ""),
            )

            save_store_locked()
            result = deep_copy(item)

        broadcast_refresh()
        self.send_json(200, {"item": result})

    def handle_delete_item(self, item_id):
        body = parse_json_body(self)

        with store_lock:
            index = next(
                (idx for idx, entry in enumerate(store["items"]) if entry.get("id") == item_id),
                None,
            )

            if index is None:
                return self.send_error_json(404, "Item not found.")

            removed = store["items"].pop(index)

            add_activity_locked(
                type_name="delete",
                item_id=removed["id"],
                item_name=removed["name"],
                quantity_after=0,
                delta=-removed["quantity"],
                user=body.get("user", ""),
                note=body.get("note", ""),
            )

            save_store_locked()

        broadcast_refresh()
        self.send_response(204)
        self.end_headers()

    def handle_stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        client_id = f"{id(self)}-{time.time()}"
        client = {"handler": self, "lock": threading.Lock()}

        with clients_lock:
            sse_clients[client_id] = client

        write_sse(client, b"retry: 2000\n\n")
        ready_payload = f"event: ready\ndata: {json.dumps({'at': now_iso()})}\n\n".encode("utf-8")
        write_sse(client, ready_payload)

        try:
            while True:
                time.sleep(25)
                if not write_sse(client, b": heartbeat\n\n"):
                    break
        finally:
            with clients_lock:
                sse_clients.pop(client_id, None)

    def serve_static(self, raw_path):
        if raw_path == "/":
            rel_path = Path("index.html")
        else:
            rel = unquote(raw_path).lstrip("/")
            rel_path = Path(os.path.normpath(rel))

        file_path = (PUBLIC_DIR / rel_path).resolve()

        public_root = PUBLIC_DIR.resolve()
        if public_root not in file_path.parents and file_path != public_root:
            return self.send_error_json(403, "Forbidden")

        if not file_path.exists() or not file_path.is_file():
            return self.send_error_json(404, "Not found")

        content_type, _ = mimetypes.guess_type(str(file_path))
        data = file_path.read_bytes()

        self.send_response(200)
        self.send_header("Content-Type", (content_type or "application/octet-stream") + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))

        if file_path.suffix == ".html":
            self.send_header("Cache-Control", "no-cache")
        else:
            self.send_header("Cache-Control", "public, max-age=604800")

        self.end_headers()

        if self.command != "HEAD":
            self.wfile.write(data)


def main():
    ensure_store_file()
    server = ThreadingHTTPServer((HOST, PORT), SupplyHandler)

    print(f"School Supply Tracker running on http://{HOST}:{PORT}")
    print(f"Using data file: {DATA_FILE}")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

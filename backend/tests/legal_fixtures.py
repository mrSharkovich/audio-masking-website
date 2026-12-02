"""Issue genuine confirmations for existing audio regression scenarios."""
from fastapi.testclient import TestClient

from app.legal import AUDIO_PATHS


REQUEST = {"X-AudioMask-Request": "1"}
LEGAL = "/api/account/legal/"


def choices(client, **documents):
    catalog = {item["document_id"]: item for item in client.get(LEGAL + "documents").json()}
    return {field: {"confirmed": True, "version": catalog[key]["version"], "sha256": catalog[key]["sha256"]}
            for field, key in documents.items()}


def audio_choice(client, operation, approval=None):
    return client.request("POST", LEGAL + "audio", headers=REQUEST, json={
        **choices(client, consent="audio-consent", materials="audio-policy"), "operation": operation,
        "approval": approval,
    })


def audio_headers(client, path):
    operation = next(key for key, value in AUDIO_PATHS.items() if value == path)
    approval = audio_choice(client, "approval")
    assert approval.status_code == 201, approval.text
    response = audio_choice(client, operation, approval.json()["token"])
    assert response.status_code == 201, response.text
    return {**REQUEST, "X-AudioMask-Audio-Confirmation": response.json()["token"]}


def scope_headers(app, path):
    with TestClient(app) as client:
        headers = audio_headers(client, path)
        request = client.build_request("POST", path, headers=headers)
        return [(name.lower(), value) for name, value in request.headers.raw
                if name.lower() in {b"cookie", b"x-audiomask-request", b"x-audiomask-audio-confirmation"}]


class ConfirmedAudioClient(TestClient):
    def post(self, url, *, headers=None, **kwargs):
        if url in AUDIO_PATHS.values():
            headers = {**audio_headers(self, url), **(headers or {})}
        return super().post(url, headers=headers, **kwargs)

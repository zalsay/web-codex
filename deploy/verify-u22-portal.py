import http.cookiejar
import json
import os
import re
import secrets
import urllib.error
import urllib.parse
import urllib.request

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
import django
django.setup()
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from portal.models import SSOSession, UserAccess

origin = "https://i.meetlife.com.cn:3000"
cookies = http.cookiejar.CookieJar()
client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookies))


def fetch(path, body=None, form=False):
    headers = {"Referer": origin + "/portal/login/", "Origin": origin}
    if body is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded" if form else "application/json"
        body = (urllib.parse.urlencode(body) if form else json.dumps(body)).encode()
    try:
        with client.open(urllib.request.Request(origin + path, data=body, headers=headers), timeout=10) as res:
            assert res.status == 200, (path, res.status)
            return res.read(2 * 1024 * 1024)
    except urllib.error.HTTPError as err:
        raise RuntimeError(f"{path}: HTTP {err.code}") from None


password = secrets.token_urlsafe(32)
user = get_user_model().objects.create_user("u22_verify_" + secrets.token_hex(6), password=password)
try:
    UserAccess.objects.update_or_create(user=user, defaults={"approved": True})
    login_path = "/portal/login/"
    csrf = re.search(rb'name="csrfmiddlewaretoken" value="([^"]+)"', fetch(login_path))[1].decode()
    fetch(login_path, {"csrfmiddlewaretoken": csrf, "username": user.username, "password": password}, form=True)
    home = fetch("/portal/")
    assert b"/u22-codex/" in home and b"/codex/" in home, "portal directory links missing"
    page = fetch("/u22-codex/")
    asset = re.search(rb'src="\./(assets/[^"]+\.js)"', page)[1].decode()
    assert b"mac-chat-side-thread-ids" in fetch("/u22-codex/" + asset), "wrong U22 web bundle"
    session = json.loads(fetch("/u22-codex/api/session"))
    assert session["authenticated"] is True, "U22 SSO did not establish an app session"
    status = json.loads(fetch("/u22-codex/api/status"))
    assert status["connected"] is True, "U22 Codex is disconnected"
    assert isinstance(json.loads(fetch("/u22-codex/api/threads"))["threads"], list)
    assert json.loads(fetch("/codex/api/session"))["authenticated"] is True, "Mac SSO regression"
    print("PORTAL_SMOKE_OK: directory, U22 page and asset, U22 SSO and Codex history, Mac SSO")
finally:
    keys = SSOSession.objects.filter(user=user).values_list("django_session_key", flat=True)
    Session.objects.filter(session_key__in=list(keys)).delete()
    user.delete()
    print("PORTAL_FIXTURE_REMOVED")

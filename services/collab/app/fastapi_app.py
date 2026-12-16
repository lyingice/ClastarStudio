"""FastAPI ASGI entrypoint wrapping CollabRouter for production uvicorn deployment."""

from fastapi import FastAPI, Request, Response
from fastapi.responses import StreamingResponse

from .http_app import CollabRouter, build_service_from_env

service = build_service_from_env()
router = CollabRouter(service)

app = FastAPI(title="ClastarStudio Collaboration API", version="1.0.0")


@app.api_route("/{full_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
async def dispatch_all(full_path: str, request: Request):
    raw_path = "/" + full_path
    if request.url.query:
        raw_path += "?" + request.url.query
    body = await request.body()
    headers = dict(request.headers.items())
    res = router.dispatch(request.method, raw_path, headers, body)
    if res.stream is not None:
        resp = StreamingResponse(res.stream, status_code=res.status, headers=res.headers)
    else:
        resp = Response(content=res.body or b"", status_code=res.status, headers=res.headers)
    for cookie in res.set_cookies:
        resp.headers.append("set-cookie", cookie)
    return resp

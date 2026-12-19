from fastapi import FastAPI
from prometheus_fastapi_instrumentator import Instrumentator, metrics

_HTTP_METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"})
_record_http = metrics.default()


def _observe_request(info: metrics.Info) -> None:
    # Method tokens are client-controlled, even on unmatched routes.
    if info.method not in _HTTP_METHODS:
        info.method = "OTHER"
    if _record_http is not None:
        _record_http(info)


def setup_metrics(app: FastAPI) -> None:
    Instrumentator(
        should_group_untemplated=True,
        should_group_status_codes=True,
        excluded_handlers=[r"^/metrics$"],
        should_instrument_requests_inprogress=True,
        inprogress_name="viewport_http_requests_in_progress",
        inprogress_labels=False,
    ).add(_observe_request).instrument(app).expose(app, endpoint="/metrics")

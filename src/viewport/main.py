import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.sessions import SessionMiddleware
from starlette.responses import RedirectResponse

from viewport.admin import AdminAuth, ViewportAdmin
from viewport.api.appearance import router as appearance_router
from viewport.api.auth import router as auth_router
from viewport.api.gallery import router as gallery_router
from viewport.api.photo import router as photo_router
from viewport.api.project import router as project_router
from viewport.api.public import router as public_router
from viewport.api.selection import router as selection_router
from viewport.api.sharelink import router as sharelink_router
from viewport.api.user import router as user_router
from viewport.auth_utils import authsettings
from viewport.dependencies import get_s3_client_instance, set_s3_client_instance
from viewport.logging_config import configure_logging  # Configure logging early: uvicorn imports this module when starting the app
from viewport.metrics import setup_metrics
from viewport.models.db import get_engine
from viewport.s3_service import AsyncS3Client
from viewport.services.presigned_cache import PresignedUrlCacheService, set_presigned_cache_service
from viewport.services.redis_service import RedisService, set_redis_service
from viewport.services.zip_admission import ZipAdmission
from viewport.zip_storage import zip_s3_lifespan

# Configure logging for the whole process (uvicorn imports this module when
# starting the app, so configure_logging runs early and affects uvicorn loggers)
configure_logging(level="INFO")

# Configure external libraries logging levels to reduce noise
logging.getLogger("botocore").setLevel(logging.WARNING)
logging.getLogger("boto3").setLevel(logging.WARNING)
logging.getLogger("urllib3").setLevel(logging.WARNING)
logging.getLogger("botocore.auth").setLevel(logging.WARNING)
logging.getLogger("botocore.endpoint").setLevel(logging.WARNING)
logging.getLogger("botocore.retryhandler").setLevel(logging.DEBUG)

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Manage application lifecycle: startup and shutdown.

    This context manager initializes services on startup and cleans up
    resources on shutdown.
    """
    # Startup
    logger.info("Starting up application...")

    # Initialize S3 client
    try:
        s3_client = AsyncS3Client()
        set_s3_client_instance(s3_client)
        logger.info("S3 client initialized successfully")
    except Exception as e:
        logger.error("Failed to initialize S3 client: %s", e)
        raise

    # Expose ETag header via bucket CORS so browsers can read it from multipart PUT responses
    await s3_client.configure_bucket_cors()

    # Initialize Redis service (graceful degradation if unavailable)
    redis_service = await RedisService.create()
    set_redis_service(redis_service)

    # Initialize presigned URL cache service
    presigned_cache = PresignedUrlCacheService(redis_service, signing_namespace=s3_client.presigned_cache_namespace)
    set_presigned_cache_service(presigned_cache)
    logger.info("Cache services initialized (Redis available: %s)", redis_service.is_available)

    app.state.zip_admission = ZipAdmission(redis_service)
    try:
        async with zip_s3_lifespan(app):
            yield
    finally:
        del app.state.zip_admission

        # A ZIP client close can fail or time out; ordinary services still need cleanup.
        logger.info("Shutting down application...")

        try:
            s3_client = get_s3_client_instance()
            await s3_client.close()
            logger.info("S3 client closed successfully")
        except Exception as e:
            logger.error("Error during S3 client shutdown: %s", e)

        try:
            if redis_service is not None:
                await redis_service.close()
                set_redis_service(None)
                set_presigned_cache_service(None)
        except Exception as e:
            logger.error("Error during Redis service shutdown: %s", e)


# Create FastAPI app with lifespan
app = FastAPI(redoc_url=None, redirect_slashes=False, lifespan=lifespan)

# Add session middleware (required for SQLAdmin authentication)


app.add_middleware(
    SessionMiddleware,
    secret_key=authsettings.admin_jwt_secret_key,
    max_age=1800,  # 30 minutes
)

# Add CORS middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://192.168.1.50:5173",
        "http://192.168.1.50:4173",
        "http://192.168.1.15:3000",
        "http://192.168.1.50:3000",
        "https://samuraj.su",
        "https://backend.samuraj.su",
        "https://backend.samuraj.su:4443",
        "https://viewport.samuraj.su:4443",
    ],
    allow_origin_regex=r"https://.*\.samuraj\.su(:\d+)?",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition", "Retry-After", "X-Zip-Queue"],
)

app.include_router(auth_router)
app.include_router(appearance_router)
app.include_router(gallery_router)
app.include_router(photo_router)
app.include_router(project_router)
app.include_router(sharelink_router)
app.include_router(public_router)
app.include_router(selection_router)
app.include_router(user_router)

setup_metrics(app)

# Initialize SQLAdmin


authentication_backend = AdminAuth(secret_key=authsettings.admin_jwt_secret_key)
admin = ViewportAdmin(
    app,
    get_engine(),
    base_url="/admin",
    authentication_backend=authentication_backend,
    title="Viewport Admin",
)


@app.get("/")
async def read_root():
    return {"message": "Hello from viewport!"}


@app.get("/admin")
async def redirect_to_admin():
    """Redirect /admin to /admin/ for SQLAdmin compatibility."""
    return RedirectResponse(url="/admin/")

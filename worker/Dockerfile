# DILLINGHER AI Video Studio — External Free CPU Worker Container
# Compatible with Hugging Face Spaces (Docker, CPU Basic 2 vCPU / 16 GB RAM, USD 0)
# or any local Docker host. Build from the REPOSITORY ROOT:
#   docker build -f worker/Dockerfile -t dillingher-studio-worker .

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    SYSTEM_VERSION_COMPAT=0 \
    STUDIO_WORKER_HOST=0.0.0.0 \
    STUDIO_WORKER_PORT=7860 \
    STUDIO_FILE_TTL_MINUTES=30

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ffmpeg \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY facefusion.py install.py facefusion.ini requirements.txt LICENSE.md ./
COPY facefusion ./facefusion
COPY worker ./worker

RUN python install.py default --skip-conda && rm -rf /root/.cache/pip

RUN useradd -m -u 1000 studio && mkdir -p /app/.assets /tmp/dillingher-studio && \
    chown -R studio:studio /app /tmp/dillingher-studio && chmod 700 /tmp/dillingher-studio

USER studio
ENV STUDIO_TMP_DIR=/tmp/dillingher-studio

EXPOSE 7860

CMD ["python", "worker/studio_server.py", "--host", "0.0.0.0", "--port", "7860"]

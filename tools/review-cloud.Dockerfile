FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/review
COPY review-media-agent-store.mjs review-media-protocol.mjs ./
COPY tools/review-media-agent.mjs tools/review-preview.mjs tools/review-drive.mjs tools/review-cloud-job.mjs ./tools/
COPY tools/review-cloud-service.mjs ./tools/
ENV APP_ENV=UAT
USER node
ENTRYPOINT ["node","tools/review-cloud-job.mjs"]

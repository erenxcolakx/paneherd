# A clean Linux with tmux for the CLI's end-to-end check (run.sh). Build from packages/cli:
#   docker build -t paneherd-cli-e2e -f test/e2e/Dockerfile .
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends tmux procps && rm -rf /var/lib/apt/lists/*
COPY dist/ /opt/paneherd/
RUN printf '#!/bin/sh\nexec node /opt/paneherd/cli.cjs "$@"\n' > /usr/local/bin/paneherd && chmod +x /usr/local/bin/paneherd
COPY test/e2e/run.sh /run.sh
CMD ["sh", "/run.sh"]

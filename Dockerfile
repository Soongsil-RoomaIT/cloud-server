FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv \
    && rm -rf /var/lib/apt/lists/*
COPY model/window-requirements.txt ./model/
RUN python3 -m venv /opt/window-model \
    && /opt/window-model/bin/pip install --no-cache-dir -r model/window-requirements.txt
ENV WINDOW_PYTHON=/opt/window-model/bin/python

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
COPY database ./database
COPY public ./public
COPY model/window_recommendation.py ./model/

USER node
EXPOSE 3000
CMD ["node", "src/server.js"]

FROM node:24-alpine
WORKDIR /app
COPY . .
RUN mkdir -p .data && chown node:node .data
USER node
ENV BIND=0.0.0.0 PORT=8316
EXPOSE 8316
VOLUME /app/.data
HEALTHCHECK CMD wget -q -O /dev/null http://127.0.0.1:8316/healthz || exit 1
CMD ["node", "server.js"]

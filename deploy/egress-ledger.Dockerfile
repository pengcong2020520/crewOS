FROM node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
WORKDIR /app
RUN install -d -m 700 -o node -g node /home/node/data
COPY dist/apps/server/src/gateway/ /app/gateway/
USER node
EXPOSE 8081
CMD ["node", "/app/gateway/egress-ledger-proxy.js"]

FROM node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
WORKDIR /app
COPY scripts/gateway-loopback-proxy.mjs /app/gateway-loopback-proxy.mjs
USER node
EXPOSE 8080
CMD ["node", "/app/gateway-loopback-proxy.mjs"]

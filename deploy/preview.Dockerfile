FROM docker@sha256:9ba8e32bfc35a2c7ae2feb1e3241b2778ae21dee80f4dcd31d04e1cfdea86ea2 AS docker_cli

FROM node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build
WORKDIR /opt/crewos
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY scripts ./scripts
COPY crews ./crews
COPY docs/reference/project-document-standard.md ./docs/reference/project-document-standard.md
RUN npm run build

FROM node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
WORKDIR /opt/crewos
COPY --from=docker_cli /usr/local/bin/docker /usr/local/bin/docker
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /opt/crewos/dist ./dist
COPY --from=build /opt/crewos/crews ./crews
ENV NODE_ENV=production
ENTRYPOINT ["node", "/opt/crewos/dist/apps/server/src/preview/cli.js"]
CMD ["serve"]
